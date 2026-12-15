// In-place updates: find the latest release, download what this computer needs, refuse unless every check passes, then
// replace it so the old version can come back.
//
// The trust roots are the ones the installers already use and nothing new (docs/updates.md):
//   1. SHA256SUMS carries the release signature (SHA256SUMS.sig, ECDSA P-256 / SHA-256, DER) of the release key, the
//      same key as packaging/glassgames-release.pub and the one embedded in install.sh and install.ps1;
//   2. the downloaded file's SHA-256 equals its line in that signed list;
//   3. the platform's own signature: macOS, codesign with Drycraf's Developer ID team (VL2TD4J8XF) and notarization
//      (an app or disk image is also assessed by Gatekeeper); Windows, Authenticode by Drycraf Inc.; Linux has the
//      first two.
// A release also publishes release.json (its version and notes), listed in SHA256SUMS, so the version this reads is
// signed too, and nothing but https GitHub downloads and no API token are involved. A lower version is never installed
// except by an explicit rollback.
//
// Nothing here reads a key, a team or a signer from the environment or a flag: `PRODUCTION` is a frozen constant, and
// only the library's callers (the tests) can pass another Trust.
import { execFile, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { powershellExe } from "./winsys.ts";

// ---------- what is trusted ----------

export interface Trust {
  /** The release key, as PEM (a P-256 SubjectPublicKeyInfo). */
  readonly keyPem: string;
  /** The Apple Developer ID team a macOS build must be signed by. */
  readonly appleTeam: string;
  /** The Authenticode signer's name a Windows build must carry (the certificate subject's O). */
  readonly winSigner: string;
  /** When given, the certificate's issuer must have one of these as its O (the owner pins the signing service's CA here). */
  readonly winIssuers?: readonly string[];
  /** When given, the signing certificate's SHA-1 thumbprint must be one of these (uppercase hex). */
  readonly winThumbprints?: readonly string[];
}

/** The same bytes as packaging/glassgames-release.pub (test/update.test.ts checks). */
export const RELEASE_KEY_PEM = `-----BEGIN PUBLIC KEY-----
MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEvUTsbm4pNMfY5vecZroVGX1IBTHv
UAmtkFt4xHPe+FbCkjarCulCI08wnhBTszfozG3WN4k4abmYqjOSBk0eSw==
-----END PUBLIC KEY-----
`;
export const APPLE_TEAM = "VL2TD4J8XF";
export const WIN_SIGNER = "Drycraf Inc.";
export const RELEASES = "https://github.com/ozx4/glassgames/releases";

export const PRODUCTION: Trust = Object.freeze({ keyPem: RELEASE_KEY_PEM, appleTeam: APPLE_TEAM, winSigner: WIN_SIGNER });

/** Why an update was refused: the message says what was wrong and that nothing was changed. */
export class Refused extends Error {}

/** The latest release can't be read as an update (an older release with no release.json): not an attack, just nothing to offer yet. */
export class NoUpdateInfo extends Error {}

// ---------- versions ----------

export interface Semver {
  major: number;
  minor: number;
  patch: number;
  pre: string[];
}

const SEMVER = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?$/;

export function parseSemver(v: string): Semver | undefined {
  const m = SEMVER.exec(v.trim());
  if (!m) return undefined;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre: m[4] ? m[4].split(".") : [] };
}

/** -1, 0 or 1 by semver precedence (a pre-release is lower than its release); undefined when either isn't a version. */
export function compareVersions(a: string, b: string): -1 | 0 | 1 | undefined {
  const x = parseSemver(a);
  const y = parseSemver(b);
  if (!x || !y) return undefined;
  for (const k of ["major", "minor", "patch"] as const) if (x[k] !== y[k]) return x[k] < y[k] ? -1 : 1;
  if (!x.pre.length || !y.pre.length) return x.pre.length === y.pre.length ? 0 : x.pre.length ? -1 : 1;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i];
    const q = y.pre[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    if (p === q) continue;
    const pn = /^\d+$/.test(p);
    const qn = /^\d+$/.test(q);
    if (pn && qn) return Number(p) < Number(q) ? -1 : 1;
    if (pn !== qn) return pn ? -1 : 1;
    return p < q ? -1 : 1;
  }
  return 0;
}

// ---------- the platform ----------

export type Arch = "arm64" | "x64";

export interface Target {
  platform: NodeJS.Platform;
  arch: Arch;
}

export const hostTarget = (): Target => ({ platform: process.platform, arch: process.arch === "arm64" ? "arm64" : "x64" });

/** The release asset names for this platform, or undefined where there is no build. */
export function assetNames(t: Target): { ggd: string; app?: string } | undefined {
  if (t.platform === "darwin") return { ggd: `ggd-darwin-${t.arch}`, app: `ggd-darwin-${t.arch}.dmg` };
  if (t.platform === "linux") return { ggd: `ggd-linux-${t.arch}` };
  if (t.platform === "win32" && t.arch === "x64") return { ggd: "ggd-win-x64.exe", app: "ggd-win-x64.msi" };
  return undefined;
}

// ---------- the network ----------

export interface Net {
  /** Download a file to `dest` (made, mode 0600), counting its SHA-256. Throws on any failure, leaving no file. */
  download(url: string, dest: string, o: { maxBytes: number; timeoutMs?: number; onProgress?: (done: number, total: number | undefined) => void }): Promise<{ sha256: string; bytes: number }>;
}

const LOOPBACK = /^(127\.0\.0\.1|localhost|\[::1\])$/;

/**
 * Real downloads. https only, every redirect hop too; `allowLoopbackHttp` (tests only: nothing outside the test files
 * sets it) also allows http on this computer's own loopback, so a local fake release server can stand in.
 */
export function realNet(o: { allowLoopbackHttp?: boolean; timeoutMs?: number } = {}): Net {
  const okUrl = (u: URL): boolean => u.protocol === "https:" || (o.allowLoopbackHttp === true && u.protocol === "http:" && LOOPBACK.test(u.hostname));
  return {
    async download(url, dest, lim) {
      let current = new URL(url);
      let res: Response | undefined;
      const signal = AbortSignal.timeout(lim.timeoutMs ?? o.timeoutMs ?? 30 * 60_000);
      for (let hop = 0; hop < 6; hop++) {
        if (!okUrl(current)) throw new Error(`${current.protocol}//${current.host} isn't https: refused`);
        res = await fetch(current, { redirect: "manual", signal, headers: { "user-agent": "ggd-update" } });
        if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
          current = new URL(res.headers.get("location")!, current);
          await res.body?.cancel();
          res = undefined;
          continue;
        }
        break;
      }
      if (!res) throw new Error("too many redirects");
      if (!res.ok || !res.body) throw new Error(`${current.host} answered ${res.status}`);
      const len = Number(res.headers.get("content-length") ?? NaN);
      const total = Number.isFinite(len) ? len : undefined;
      if (total !== undefined && total > lim.maxBytes) throw new Error(`the download is ${total} bytes, more than the ${lim.maxBytes} allowed`);
      const hash = crypto.createHash("sha256");
      let bytes = 0;
      // "wx": never into a file that is already there (a planted one, or a link).
      const out = fs.createWriteStream(dest, { mode: 0o600, flags: "wx" });
      try {
        await pipeline(
          Readable.fromWeb(res.body as never),
          async function* (src: AsyncIterable<Buffer>) {
            for await (const chunk of src) {
              bytes += chunk.length;
              if (bytes > lim.maxBytes) throw new Error(`the download is larger than the ${lim.maxBytes} bytes allowed`);
              hash.update(chunk);
              lim.onProgress?.(bytes, total);
              yield chunk;
            }
            if (total !== undefined && bytes !== total) throw new Error(`the download stopped at ${bytes} of ${total} bytes`);
          },
          out,
        );
      } catch (e) {
        if ((e as { code?: string }).code !== "EEXIST") fs.rmSync(dest, { force: true });
        throw e;
      }
      return { sha256: hash.digest("hex"), bytes };
    },
  };
}

// ---------- the signed list ----------

export interface ReleaseInfo {
  version: string;
  tag: string;
  notes: string;
  notesUrl: string;
  /** When the release was made (ISO 8601), signed with the rest of release.json; a list older than one already seen is a replay. */
  published?: string;
}

export interface Release extends ReleaseInfo {
  /** file name to SHA-256 hex, from the verified SHA256SUMS. */
  sums: Map<string, string>;
  /** The signed list and its signature, as downloaded (kept as the proof of what this release's files are). */
  sumsRaw: Buffer;
  sigRaw: Buffer;
}

/** The release signature: DER ECDSA over SHA256SUMS, P-256 and SHA-256, by the trusted key. */
export function verifySignature(sums: Buffer, sig: Buffer, keyPem: string): boolean {
  try {
    return crypto.verify("sha256", sums, { key: keyPem, dsaEncoding: "der" }, sig);
  } catch {
    return false;
  }
}

export function parseSums(text: string): Map<string, string> {
  const m = new Map<string, string>();
  for (const line of text.split("\n")) {
    const x = /^([0-9a-f]{64}) [ *](\S+)$/.exec(line.trim());
    if (!x) continue;
    // Two lines for one name is a list that can't be trusted to say which is meant.
    if (m.has(x[2])) throw new Refused(`SHA256SUMS lists ${x[2]} twice`);
    m.set(x[2], x[1]);
  }
  return m;
}

export function validRelease(j: unknown): ReleaseInfo {
  const r = j as Record<string, unknown> | null;
  if (!r || typeof r !== "object") throw new Refused("release.json isn't an object");
  const { version, tag, notes, notesUrl } = r;
  if (typeof version !== "string" || !parseSemver(version) || /^v/.test(version)) throw new Refused("release.json has no valid version");
  if (typeof tag !== "string" || !/^v\d+\.\d+\.\d+[0-9A-Za-z.-]*$/.test(tag) || tag.slice(1) !== version) throw new Refused("release.json's tag doesn't match its version");
  const n = typeof notes === "string" ? notes : "";
  if (n.length > 50_000) throw new Refused("release.json's notes are too long");
  const url = typeof notesUrl === "string" && /^https:\/\/github\.com\/ozx4\/glassgames\//.test(notesUrl) ? notesUrl : `${RELEASES}/tag/${tag}`;
  const published = typeof r.published === "string" && !Number.isNaN(Date.parse(r.published)) ? new Date(r.published).toISOString() : undefined;
  return { version, tag, notes: n, notesUrl: url, ...(published ? { published } : {}) };
}

export interface Env {
  trust: Trust;
  /** The releases location (https://github.com/ozx4/glassgames/releases); tests name a local server. */
  base: string;
  net: Net;
  /** Where downloads are made: a private folder this run makes and removes. */
  tmpRoot: string;
}

const small = 1 << 20;
const big = 1 << 30;

async function fetchSmall(env: Env, url: string, dir: string, name: string): Promise<Buffer> {
  const f = path.join(dir, name);
  await env.net.download(url, f, { maxBytes: small, timeoutMs: 15_000 });
  try {
    return fs.readFileSync(f);
  } finally {
    fs.rmSync(f, { force: true });
  }
}

/** The latest release, with its list's signature checked. Throws Refused on a bad signature or list. */
export async function fetchLatest(env: Env): Promise<Release> {
  const dir = fs.mkdtempSync(path.join(env.tmpRoot, "check-"));
  try {
    const at = `${env.base}/latest/download`;
    const sums = await fetchSmall(env, `${at}/SHA256SUMS`, dir, "SHA256SUMS");
    const sig = await fetchSmall(env, `${at}/SHA256SUMS.sig`, dir, "SHA256SUMS.sig");
    if (!verifySignature(sums, sig, env.trust.keyPem)) throw new Refused("REFUSED: the signature of SHA256SUMS doesn't verify against the release key. Nothing was changed.");
    const list = parseSums(sums.toString("utf8"));
    const want = list.get("release.json");
    if (!want) throw new NoUpdateInfo("the latest release has no release.json yet (it was published before in-place updates), so there is nothing to offer");
    const raw = await fetchSmall(env, `${at}/release.json`, dir, "release.json");
    if (crypto.createHash("sha256").update(raw).digest("hex") !== want) throw new Refused("REFUSED: release.json doesn't match its checksum in the signed list. Nothing was changed.");
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.toString("utf8"));
    } catch {
      throw new Refused("REFUSED: release.json isn't JSON. Nothing was changed.");
    }
    return { ...validRelease(parsed), sums: list, sumsRaw: sums, sigRaw: sig };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Download one asset of a release to `file` (made new, never over something there) and check its hash against the signed list. */
export async function fetchAsset(env: Env, release: Release, name: string, file: string, onProgress?: (done: number, total: number | undefined) => void): Promise<string> {
  const want = release.sums.get(name);
  if (!want) throw new Refused(`REFUSED: the signed list has no ${name}. Nothing was changed.`);
  const got = await env.net.download(`${env.base}/download/${release.tag}/${name}`, file, { maxBytes: big, ...(onProgress ? { onProgress } : {}) });
  if (got.sha256 !== want) {
    fs.rmSync(file, { force: true });
    throw new Refused(`REFUSED: ${name} doesn't match its checksum in the signed list (got ${got.sha256}, the list says ${want}). Nothing was changed.`);
  }
  return file;
}

// ---------- the platform's signature ----------

export interface Exec {
  (cmd: string, args: string[], o?: { env?: NodeJS.ProcessEnv; timeoutMs?: number }): Promise<{ code: number; out: string; err: string }>;
}

export const realExec: Exec = (cmd, args, o = {}) =>
  new Promise((resolve) =>
    execFile(cmd, args, { encoding: "utf8", timeout: o.timeoutMs ?? 120_000, maxBuffer: 8 << 20, env: o.env ?? process.env, windowsHide: true }, (err, out, errText) => {
      const code = err ? (typeof (err as { code?: unknown }).code === "number" ? (err as { code: number }).code : 1) : 0;
      resolve({ code, out: String(out ?? ""), err: String(errText ?? "") });
    }),
  );

export type FileKind = "binary" | "dmg" | "app" | "msi";

/** Throws Refused unless the platform's signature on `file` is Drycraf's. */
export type PlatformCheck = (file: string, kind: FileKind) => Promise<void>;

/** The macOS requirement install.sh uses: Apple's anchor, Drycraf's team as the leaf's OU, and notarized. */
export const macRequirement = (team: string): string => `=anchor apple generic and certificate leaf[subject.OU] = "${team}" and notarized`;

export function macCheck(trust: Trust, exec: Exec = realExec): PlatformCheck {
  return async (file, kind) => {
    const fail = (what: string, r: { err: string; out: string }): never => {
      throw new Refused(`REFUSED: ${what} for ${path.basename(file)}${(r.err || r.out).trim() ? ` (${firstLine(r.err || r.out)})` : ""}. Nothing was changed.`);
    };
    const deep = kind === "app" ? ["--deep"] : [];
    const a = await exec("/usr/bin/codesign", ["--verify", ...deep, "--strict", file]);
    if (a.code !== 0) fail("codesign --verify fails", a);
    const b = await exec("/usr/bin/codesign", ["--verify", ...deep, "--strict", `--test-requirement=${macRequirement(trust.appleTeam)}`, file]);
    if (b.code !== 0) fail(`it isn't signed by Drycraf's Developer ID (${trust.appleTeam}) and notarized`, b);
    // Gatekeeper's own verdict, for what Gatekeeper judges (a command-line tool it can only call "not an app").
    if (kind === "app") {
      const c = await exec("/usr/sbin/spctl", ["--assess", "--type", "execute", "--verbose=2", file]);
      if (c.code !== 0) fail("Gatekeeper doesn't accept it", c);
    } else if (kind === "dmg") {
      const c = await exec("/usr/sbin/spctl", ["--assess", "--type", "open", "--context", "context:primary-signature", "--verbose=2", file]);
      if (c.code !== 0) fail("Gatekeeper doesn't accept it", c);
    }
  };
}

/**
 * The attributes of a certificate name (`CN=Name, O="Drycraf, Inc.", C=US`): values may be quoted ("" for a quote) or have
 * their commas, quotes and equals signs escaped with a backslash, as RFC 4514 and Windows write them, so one attribute's
 * value can never be read as another attribute.
 */
export function subjectAttributes(subject: string): [string, string][] {
  const out: [string, string][] = [];
  let i = 0;
  const n = subject.length;
  while (i < n) {
    while (i < n && /[\s,]/.test(subject[i])) i++;
    let key = "";
    while (i < n && subject[i] !== "=" && subject[i] !== ",") key += subject[i++];
    if (i >= n || subject[i] !== "=") break;
    i++;
    let val = "";
    if (subject[i] === '"') {
      i++;
      while (i < n) {
        if (subject[i] === '"' && subject[i + 1] === '"') (val += '"'), (i += 2);
        else if (subject[i] === '"') {
          i++;
          break;
        } else if (subject[i] === "\\" && i + 1 < n) (val += subject[i + 1]), (i += 2);
        else val += subject[i++];
      }
      while (i < n && subject[i] !== ",") i++;
    } else {
      while (i < n && subject[i] !== ",") {
        if (subject[i] === "\\" && i + 1 < n) (val += subject[i + 1]), (i += 2);
        else val += subject[i++];
      }
    }
    out.push([key.trim().toUpperCase(), val.trim()]);
  }
  return out;
}

const normName = (s: string): string => s.toLowerCase().replace(/[,.]/g, "").replace(/\s+/g, " ").trim();

/**
 * Whether a certificate name's organization is the trusted one ("Drycraf Inc." and "Drycraf, Inc." alike): exactly one O
 * attribute, and it is that. A common name is never enough, and an organization smuggled into another value (an escaped
 * comma in a CN) is only part of that value.
 */
export function signerMatches(subject: string, signer: string): boolean {
  const orgs = subjectAttributes(subject).filter(([k]) => k === "O");
  return orgs.length === 1 && normName(orgs[0][1]) === normName(signer);
}

/** The one fixed script: the file comes in an environment variable, never in the script text. */
export const AUTHENTICODE_SCRIPT =
  "$s = Get-AuthenticodeSignature -LiteralPath $env:GGD_VERIFY_FILE; $c = $s.SignerCertificate; [pscustomobject]@{ status = $s.Status.ToString(); subject = $(if ($c) { $c.Subject } else { '' }); issuer = $(if ($c) { $c.Issuer } else { '' }); thumbprint = $(if ($c) { $c.Thumbprint } else { '' }) } | ConvertTo-Json -Compress";

export function winCheck(trust: Trust, exec: Exec = realExec, env: NodeJS.ProcessEnv = process.env): PlatformCheck {
  return async (file) => {
    if (!path.win32.isAbsolute(file) && !path.isAbsolute(file)) throw new Refused("REFUSED: the file to check isn't an absolute path. Nothing was changed.");
    const r = await exec(powershellExe(env), ["-NoProfile", "-NonInteractive", "-Command", AUTHENTICODE_SCRIPT], { env: { ...env, GGD_VERIFY_FILE: file } });
    let j: { status?: unknown; subject?: unknown; issuer?: unknown; thumbprint?: unknown } = {};
    try {
      j = JSON.parse(r.out.trim().split(/\r?\n/).at(-1) ?? "");
    } catch {
      // handled below
    }
    const name = path.basename(file);
    if (r.code !== 0 || typeof j.status !== "string") throw new Refused(`REFUSED: couldn't read the Authenticode signature of ${name}. Nothing was changed.`);
    if (j.status !== "Valid") throw new Refused(`REFUSED: the Authenticode signature of ${name} is ${j.status}. Nothing was changed.`);
    if (typeof j.subject !== "string" || !signerMatches(j.subject, trust.winSigner)) throw new Refused(`REFUSED: ${name} is signed by ${typeof j.subject === "string" ? j.subject : "nobody"}, not ${trust.winSigner}. Nothing was changed.`);
    if (trust.winIssuers?.length) {
      const issuer = typeof j.issuer === "string" ? subjectAttributes(j.issuer).filter(([k]) => k === "O").map(([, v]) => normName(v)) : [];
      if (issuer.length !== 1 || !trust.winIssuers.some((o) => normName(o) === issuer[0])) throw new Refused(`REFUSED: ${name}'s signing certificate was issued by ${typeof j.issuer === "string" ? j.issuer : "nobody"}, not a trusted issuer. Nothing was changed.`);
    }
    if (trust.winThumbprints?.length && !(typeof j.thumbprint === "string" && trust.winThumbprints.includes(j.thumbprint.toUpperCase()))) throw new Refused(`REFUSED: ${name}'s signing certificate isn't one of the trusted ones. Nothing was changed.`);
  };
}

/** Linux has no platform signature: the release signature and the hash are the checks. */
export const linuxCheck: PlatformCheck = async () => undefined;

export function platformCheck(trust: Trust, platform: NodeJS.Platform, exec: Exec = realExec, env: NodeJS.ProcessEnv = process.env): PlatformCheck {
  return platform === "darwin" ? macCheck(trust, exec) : platform === "win32" ? winCheck(trust, exec, env) : linuxCheck;
}

const firstLine = (s: string): string => (s.trim().split(/\r?\n/)[0] ?? "").slice(0, 200);

// ---------- where things live ----------

export interface Dirs {
  /** Update state: the previous ggd, the check cache, staged app updates. */
  state: string;
  /** The settings file's folder. */
  config: string;
}

export function dirsFor(platform: NodeJS.Platform, home: string, env: NodeJS.ProcessEnv): Dirs {
  if (platform === "win32") {
    const local = env.LOCALAPPDATA && path.win32.isAbsolute(env.LOCALAPPDATA) ? env.LOCALAPPDATA : path.win32.join(home, "AppData", "Local");
    return { state: path.win32.join(local, "glassgames", "update"), config: path.win32.join(home, ".config", "glassgames") };
  }
  const data = env.XDG_DATA_HOME && path.isAbsolute(env.XDG_DATA_HOME) ? env.XDG_DATA_HOME : path.join(home, ".local", "share");
  const cfg = env.XDG_CONFIG_HOME && path.isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : path.join(home, ".config");
  return { state: path.join(data, "glassgames", "update"), config: path.join(cfg, "glassgames") };
}

export function privateDir(dir: string): string {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

// ---------- settings and the daily check ----------

export interface Settings {
  /** Look for a new version once a day (on by default). */
  autoCheck: boolean;
  /** Install one when nobody is connected (off by default). */
  autoInstall: boolean;
}

export const DEFAULT_SETTINGS: Settings = { autoCheck: true, autoInstall: false };

/** GGD_NO_UPDATE_CHECK=1 turns the automatic check off whatever the settings say. */
export const envOptOut = (env: NodeJS.ProcessEnv): boolean => !!env.GGD_NO_UPDATE_CHECK && env.GGD_NO_UPDATE_CHECK !== "0";

export function readSettings(dirs: Dirs): Settings {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(dirs.config, "update.json"), "utf8")) as Partial<Settings>;
    return { autoCheck: j.autoCheck !== false, autoInstall: j.autoInstall === true };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function writeSettings(dirs: Dirs, s: Settings): void {
  fs.mkdirSync(dirs.config, { recursive: true });
  const file = path.join(dirs.config, "update.json");
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(s, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** What the settings amount to now: the environment's opt-out wins; auto-install needs the check. */
export function effectiveSettings(s: Settings, env: NodeJS.ProcessEnv): Settings & { envOptOut: boolean } {
  const off = envOptOut(env);
  return { autoCheck: s.autoCheck && !off, autoInstall: s.autoInstall && s.autoCheck && !off, envOptOut: off };
}

export interface CheckCache {
  checkedAt: number;
  /** The highest release this computer has seen a signed list for: a later list naming a lower one is a replay. */
  highest?: { version: string; published?: string };
  /** The newest release the last successful check saw. */
  latest?: ReleaseInfo;
  /** A failed attempt (offline, say): remembered so it isn't tried again on every command. */
  error?: string;
}

const DAY = 24 * 60 * 60 * 1000;

export function readCache(dirs: Dirs): CheckCache | undefined {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(dirs.state, "check.json"), "utf8")) as CheckCache;
    if (typeof j.checkedAt !== "number") return undefined;
    return { checkedAt: j.checkedAt, ...(j.highest && typeof j.highest.version === "string" ? { highest: j.highest } : {}), ...(j.latest ? { latest: validRelease(j.latest) } : {}), ...(j.error ? { error: String(j.error) } : {}) };
  } catch {
    return undefined;
  }
}

export function writeCache(dirs: Dirs, c: CheckCache): void {
  privateDir(dirs.state);
  const file = path.join(dirs.state, "check.json");
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(c), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** What the cache alone says (no network, nothing written): for status lines on commands that must stay offline. */
export function cachedAvailability(o: { dirs: Dirs; current: string }): Availability {
  const c = readCache(o.dirs);
  return { current: o.current, ...(c?.latest ? { latest: c.latest } : {}), available: judge(o.current, c?.latest, readSkip(o.dirs)), source: "cache", ...(c ? { checkedAt: c.checkedAt } : {}) };
}

/**
 * A signed list older than one already seen is a replay (or a freeze): the newest version this computer has seen is kept, and a
 * list naming a lower one, or the same version with an earlier `published`, is refused. Returns the new high-water mark.
 */
export function noteSeen(seen: CheckCache["highest"], r: ReleaseInfo): { version: string; published?: string } {
  if (seen) {
    const c = compareVersions(r.version, seen.version);
    if (c === -1 || (c === 0 && seen.published && r.published && Date.parse(r.published) < Date.parse(seen.published))) {
      throw new Refused(`REFUSED: the release list names ${r.version}, older than ${seen.version}, which this computer has already seen: a replayed old list, or a frozen one. Nothing was changed.`);
    }
    if (c === 1 || c === undefined) return { version: r.version, ...(r.published ? { published: r.published } : {}) };
    return seen.published || !r.published ? seen : { version: seen.version, published: r.published };
  }
  return { version: r.version, ...(r.published ? { published: r.published } : {}) };
}

/** A list just fetched for an install: the replay check, and the high-water mark kept (the cache's other fields stay). */
export function noteRelease(dirs: Dirs, r: ReleaseInfo): void {
  const c = readCache(dirs) ?? { checkedAt: 0 };
  writeCache(dirs, { ...c, highest: noteSeen(c.highest, r) });
}

export interface Availability {
  current: string;
  latest?: ReleaseInfo;
  /** A newer version than this one exists. */
  available: boolean;
  /** Where this answer came from. */
  source: "network" | "cache" | "disabled" | "failed";
  checkedAt?: number;
  error?: string;
  /** The look worked but the latest release has no release.json (an older release): not a network failure. */
  noInfo?: boolean;
}

const judge = (current: string, latest: ReleaseInfo | undefined, skip?: string): boolean => latest !== undefined && compareVersions(latest.version, current) === 1 && latest.version !== skip;

/**
 * Whether a newer version exists, at most one network look a day (`due`): the cache answers in between, and a failed
 * look is remembered too. `force` is a person asking (`ggd update --check`): always the network, whatever the settings.
 */
export async function availability(o: { env: Env; dirs: Dirs; current: string; settings: Settings; process: NodeJS.ProcessEnv; now: number; force?: boolean }): Promise<Availability> {
  const eff = effectiveSettings(o.settings, o.process);
  const skip = readSkip(o.dirs);
  const cached = readCache(o.dirs);
  if (!o.force) {
    if (!eff.autoCheck) return { current: o.current, available: false, source: "disabled" };
    if (cached && o.now - cached.checkedAt < DAY && o.now >= cached.checkedAt) {
      return { current: o.current, ...(cached.latest ? { latest: cached.latest } : {}), available: judge(o.current, cached.latest, skip), source: "cache", checkedAt: cached.checkedAt, ...(cached.error ? { error: cached.error } : {}) };
    }
  }
  try {
    const r = await fetchLatest(o.env);
    const latest: ReleaseInfo = { version: r.version, tag: r.tag, notes: r.notes, notesUrl: r.notesUrl, ...(r.published ? { published: r.published } : {}) };
    const highest = noteSeen(cached?.highest, r);
    writeCache(o.dirs, { checkedAt: o.now, latest, highest });
    return { current: o.current, latest, available: judge(o.current, latest, o.force ? undefined : skip), source: "network", checkedAt: o.now };
  } catch (e) {
    const msg = (e as Error).message;
    try {
      writeCache(o.dirs, { checkedAt: o.now, ...(cached?.latest ? { latest: cached.latest } : {}), ...(cached?.highest ? { highest: cached.highest } : {}), error: msg });
    } catch {
      // A cache that can't be written costs only another try.
    }
    if (e instanceof Refused) throw e;
    return { current: o.current, ...(cached?.latest ? { latest: cached.latest } : {}), available: judge(o.current, cached?.latest, skip), source: "failed", error: msg, ...(e instanceof NoUpdateInfo ? { noInfo: true } : {}) };
  }
}

/** After an explicit rollback, the version rolled back from isn't offered again by the automatic check. */
export const readSkip = (dirs: Dirs): string | undefined => {
  try {
    const v = (JSON.parse(fs.readFileSync(path.join(dirs.state, "skip.json"), "utf8")) as { version?: unknown }).version;
    return typeof v === "string" && parseSemver(v) ? v : undefined;
  } catch {
    return undefined;
  }
};
export const writeSkip = (dirs: Dirs, version: string | undefined): void => {
  privateDir(dirs.state);
  if (version === undefined) fs.rmSync(path.join(dirs.state, "skip.json"), { force: true });
  else fs.writeFileSync(path.join(dirs.state, "skip.json"), JSON.stringify({ version }), { mode: 0o600 });
};

// ---------- what ggd is, and who updates it ----------

export type InstallKind = "standalone" | "app" | "source";

/** Where this ggd lives: a file ggd may replace, one inside a signed app's bundle (the app updates it), or a source checkout. */
export function installKind(o: { packaged: boolean; platform: NodeJS.Platform; exePath: string; exists?: (p: string) => boolean }): InstallKind {
  if (!o.packaged) return "source";
  const exists = o.exists ?? fs.existsSync;
  if (o.platform === "darwin" && /\.app\/Contents\//.test(o.exePath)) return "app";
  if (o.platform === "win32" && exists(path.win32.join(path.win32.dirname(o.exePath), "GlassGames.exe"))) return "app";
  return "standalone";
}

// ---------- replacing the executable ----------

/** The file operations the swap needs, so the Windows ordering can be proven on a fake file system. */
export interface Fsx {
  exists(p: string): boolean;
  rename(from: string, to: string): void;
  copyFile(from: string, to: string): void;
  rm(p: string): void;
  chmod(p: string, mode: number): void;
  list(dir: string): string[];
}

export const realFsx: Fsx = {
  exists: (p) => fs.existsSync(p),
  rename: (a, b) => fs.renameSync(a, b),
  copyFile: (a, b) => fs.copyFileSync(a, b),
  rm: (p) => fs.rmSync(p, { force: true }),
  chmod: (p, m) => fs.chmodSync(p, m),
  list: (d) => fs.readdirSync(d),
};

/** The suffix a replaced Windows exe is renamed to; it is removed on a later run, when nothing runs from it. */
export const ASIDE = ".old-";

/**
 * Put `staged` (a finished file beside `target`, on the same volume) in place of `target`.
 *   Mac and Linux: one rename over it, which is atomic and fine while the old one runs.
 *   Windows: a running exe can't be overwritten or deleted but can be renamed, so it is renamed aside first; if placing
 *   the new one then fails, the old one is renamed back.
 * Returns the name the old file was moved to (Windows).
 */
export function replaceExecutable(fsx: Fsx, o: { target: string; staged: string; windows: boolean; stamp: string }): { aside?: string } {
  if (!o.windows) {
    fsx.rename(o.staged, o.target);
    return {};
  }
  const aside = `${o.target}${ASIDE}${o.stamp}`;
  fsx.rename(o.target, aside);
  try {
    fsx.rename(o.staged, o.target);
  } catch (e) {
    try {
      fsx.rename(aside, o.target);
    } catch {
      // The old one stays where it was moved to: the message below says so.
      throw new Error(`couldn't place the new ggd, and couldn't move the old one back from ${aside}: rename it to ${path.win32.basename(o.target)} by hand (${(e as Error).message})`);
    }
    throw e;
  }
  return { aside };
}

/** Remove the old exes earlier updates renamed aside (a still-running one can't be removed: it is tried again next time). */
export function cleanAside(fsx: Fsx, target: string): number {
  const dir = path.win32.dirname(target);
  const base = path.win32.basename(target);
  let removed = 0;
  let names: string[] = [];
  try {
    names = fsx.list(dir);
  } catch {
    return 0;
  }
  for (const n of names) {
    if (!n.startsWith(`${base}${ASIDE}`)) continue;
    try {
      fsx.rm(path.win32.join(dir, n));
      if (!fsx.exists(path.win32.join(dir, n))) removed++;
    } catch {
      // Still running.
    }
  }
  return removed;
}

// ---------- keeping the previous version ----------

export interface Previous {
  version: string;
  sha256: string;
  savedAt: number;
}

export const previousFile = (dirs: Dirs, windows: boolean): string => path.join(dirs.state, "previous", windows ? "ggd.exe" : "ggd");

export function readPrevious(dirs: Dirs): Previous | undefined {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(dirs.state, "previous", "previous.json"), "utf8")) as Previous;
    return typeof j.version === "string" && typeof j.sha256 === "string" ? j : undefined;
  } catch {
    return undefined;
  }
}

export const sha256File = (f: string): string => crypto.createHash("sha256").update(fs.readFileSync(f)).digest("hex");

/** Copy the running ggd to the previous slot (a copy, so it works across volumes and while the exe runs). */
export function savePrevious(dirs: Dirs, o: { exe: string; version: string; windows: boolean; now: number }): void {
  const dir = privateDir(path.join(dirs.state, "previous"));
  const dest = previousFile(dirs, o.windows);
  const tmp = `${dest}.${process.pid}.tmp`;
  fs.copyFileSync(o.exe, tmp);
  if (!o.windows) fs.chmodSync(tmp, 0o755);
  fs.renameSync(tmp, dest);
  fs.writeFileSync(path.join(dir, "previous.json"), JSON.stringify({ version: o.version, sha256: sha256File(dest), savedAt: o.now } satisfies Previous), { mode: 0o600 });
}

/** The version a ggd file reports (`--version`), or undefined if it doesn't run. */
export type VersionOf = (file: string) => Promise<string | undefined>;

export const realVersionOf: VersionOf = (file) =>
  new Promise((resolve) => {
    const c = spawn(file, ["--version"], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    let out = "";
    const t = setTimeout(() => c.kill("SIGKILL"), 20_000);
    c.stdout.on("data", (d: Buffer) => (out += d));
    c.on("error", () => (clearTimeout(t), resolve(undefined)));
    c.on("close", (code) => (clearTimeout(t), resolve(code === 0 ? out.trim().split(/\r?\n/)[0] : undefined)));
  });

// ---------- the update itself ----------

export interface InstallResult {
  from: string;
  to: string;
  /** What was done to the old file (Windows: moved aside). */
  aside?: string;
}

export interface InstallEnv {
  env: Env;
  dirs: Dirs;
  platform: NodeJS.Platform;
  arch: Arch;
  /** The running ggd file, the one to replace. */
  exePath: string;
  current: string;
  check: PlatformCheck;
  versionOf: VersionOf;
  fsx?: Fsx;
  now: () => number;
  onProgress?: (done: number, total: number | undefined) => void;
}

// ---------- the signed list kept for each version ----------

/** Where the signed SHA256SUMS and its signature of a version live, so a kept ggd can be proven later. */
export const proofDir = (dirs: Dirs, version: string): string => path.join(dirs.state, "proofs", version);

export function saveProof(dirs: Dirs, version: string, sums: Buffer, sig: Buffer): void {
  const d = privateDir(proofDir(dirs, version));
  fs.writeFileSync(path.join(d, "SHA256SUMS"), sums, { mode: 0o600 });
  fs.writeFileSync(path.join(d, "SHA256SUMS.sig"), sig, { mode: 0o600 });
}

/** Whether `file` is what the signed list kept for `version` says `asset` is: the release key's signature, then the hash. */
export function proofHolds(dirs: Dirs, trust: Trust, version: string, asset: string, file: string): boolean {
  try {
    const d = proofDir(dirs, version);
    const sums = fs.readFileSync(path.join(d, "SHA256SUMS"));
    if (!verifySignature(sums, fs.readFileSync(path.join(d, "SHA256SUMS.sig")), trust.keyPem)) return false;
    return parseSums(sums.toString("utf8")).get(asset) === sha256File(file);
  } catch {
    return false;
  }
}

/** Before the running ggd is replaced: make sure its own release's signed list is kept, fetching it if need be (best effort). */
async function keepProofOfCurrent(e: InstallEnv, asset: string): Promise<void> {
  if (proofHolds(e.dirs, e.env.trust, e.current, asset, e.exePath)) return;
  const dir = fs.mkdtempSync(path.join(e.env.tmpRoot, "proof-"));
  try {
    const at = `${e.env.base}/download/v${e.current}`;
    const sums = await fetchSmall(e.env, `${at}/SHA256SUMS`, dir, "SHA256SUMS");
    const sig = await fetchSmall(e.env, `${at}/SHA256SUMS.sig`, dir, "SHA256SUMS.sig");
    saveProof(e.dirs, e.current, sums, sig);
    if (!proofHolds(e.dirs, e.env.trust, e.current, asset, e.exePath)) fs.rmSync(proofDir(e.dirs, e.current), { recursive: true, force: true });
  } catch {
    // Offline, or an old release: the kept ggd then can't be proven on Linux, and a rollback there says so.
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Download this platform's ggd straight to the file that will be renamed into place (beside the old one, made new), check
 * that very file (signature, hash, platform signature, and that it runs and says the version the signed release.json
 * does), keep the running one for rollback, and replace it. Any failure before the swap leaves everything as it was.
 */
export async function installRelease(e: InstallEnv, release: Release, o: { rollbackOk?: boolean } = {}): Promise<InstallResult> {
  const names = assetNames({ platform: e.platform, arch: e.arch });
  if (!names) throw new Refused(`there is no GlassGames build for ${e.platform}/${e.arch}`);
  const order = compareVersions(release.version, e.current);
  if (order === undefined) throw new Refused(`can't compare ${release.version} with ${e.current}`);
  if (order < 0 && !o.rollbackOk) throw new Refused(`REFUSED: ${release.version} is older than the ${e.current} you run; updates never go backwards (ggd update --rollback returns to the version before the last update). Nothing was changed.`);
  if (order === 0) throw new Refused(`ggd ${e.current} is already the latest.`);
  const fsx = e.fsx ?? realFsx;
  const windows = e.platform === "win32";
  const p = windows ? path.win32 : path;
  const stagedNext = p.join(p.dirname(e.exePath), `.ggd.new.${process.pid}${windows ? ".exe" : ""}`);
  try {
    await fetchAsset(e.env, release, names.ggd, stagedNext, e.onProgress);
    if (!windows) fs.chmodSync(stagedNext, 0o755);
    await e.check(stagedNext, "binary");
    // It must run, and be the version the signed list says it is, before it replaces anything.
    const says = await e.versionOf(stagedNext);
    if (says !== release.version) throw new Refused(`REFUSED: the downloaded ggd says ${says ?? "nothing (it doesn't run)"}, not ${release.version}. Nothing was changed.`);
    await keepProofOfCurrent(e, names.ggd);
    savePrevious(e.dirs, { exe: e.exePath, version: e.current, windows, now: e.now() });
    const r = replaceExecutable(fsx, { target: e.exePath, staged: stagedNext, windows, stamp: String(e.now()) });
    saveProof(e.dirs, release.version, release.sumsRaw, release.sigRaw);
    fs.rmSync(path.join(e.dirs.state, "rollback.json"), { force: true });
    return { from: e.current, to: release.version, ...(r.aside ? { aside: r.aside } : {}) };
  } finally {
    fs.rmSync(stagedNext, { force: true });
  }
}

/** Written by --rollback: the apps read it so they don't quietly put their newer bundled ggd back over the rollback. */
export interface RollbackMarker {
  from: string;
  to: string;
  at: number;
}

export const readRollbackMarker = (dirs: Dirs): RollbackMarker | undefined => {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(dirs.state, "rollback.json"), "utf8")) as RollbackMarker;
    return typeof j.from === "string" && typeof j.to === "string" ? j : undefined;
  } catch {
    return undefined;
  }
};

/**
 * Put the previous version back, and keep the one it replaces, so rolling back twice goes forward again. The kept file is
 * copied beside ggd first and that copy is what is checked and run: the platform signature (Developer ID on a Mac,
 * Authenticode on Windows) and, everywhere, the signed list kept for that version when there is one (on Linux it must
 * exist). A hash stored beside the file proves nothing about who wrote it, so it is only a first look.
 */
export async function rollback(e: Omit<InstallEnv, "env">, trust: Trust): Promise<InstallResult> {
  const windows = e.platform === "win32";
  const prev = readPrevious(e.dirs);
  const file = previousFile(e.dirs, windows);
  if (!prev || !fs.existsSync(file)) throw new Refused("there is no earlier version kept: nothing to roll back to");
  if (sha256File(file) !== prev.sha256) throw new Refused("REFUSED: the kept earlier ggd has changed since it was saved. Nothing was changed.");
  const fsx = e.fsx ?? realFsx;
  const p = windows ? path.win32 : path;
  const stagedNext = p.join(p.dirname(e.exePath), `.ggd.new.${process.pid}${windows ? ".exe" : ""}`);
  const names = assetNames({ platform: e.platform, arch: e.arch });
  try {
    // Created new ("wx"): the file that is checked and run is the file that is renamed into place.
    fs.copyFileSync(file, stagedNext, fs.constants.COPYFILE_EXCL);
    if (!windows) fs.chmodSync(stagedNext, 0o755);
    await e.check(stagedNext, "binary");
    const proven = names !== undefined && proofHolds(e.dirs, trust, prev.version, names.ggd, stagedNext);
    if (!proven && e.platform === "linux") throw new Refused("REFUSED: there is no signed record of the kept earlier ggd, so it can't be proven to be GlassGames' release. Nothing was changed. Install the version you want with install.sh.");
    if (!proven && fs.existsSync(proofDir(e.dirs, prev.version))) throw new Refused("REFUSED: the kept earlier ggd doesn't match the signed list kept for it. Nothing was changed.");
    const says = await e.versionOf(stagedNext);
    if (says !== prev.version) throw new Refused(`REFUSED: the kept earlier ggd says ${says ?? "nothing (it doesn't run)"}, not ${prev.version}. Nothing was changed.`);
    // Saved first from a copy: the slot we read from is replaced by the version we are leaving.
    const keep = path.join(privateDir(e.dirs.state), `leaving-${process.pid}${windows ? ".exe" : ""}`);
    fs.rmSync(keep, { force: true });
    fs.copyFileSync(e.exePath, keep, fs.constants.COPYFILE_EXCL);
    const r = replaceExecutable(fsx, { target: e.exePath, staged: stagedNext, windows, stamp: String(e.now()) });
    savePrevious(e.dirs, { exe: keep, version: e.current, windows, now: e.now() });
    fs.rmSync(keep, { force: true });
    fs.writeFileSync(path.join(e.dirs.state, "rollback.json"), JSON.stringify({ from: e.current, to: prev.version, at: e.now() } satisfies RollbackMarker), { mode: 0o600 });
    return { from: e.current, to: prev.version, ...(r.aside ? { aside: r.aside } : {}) };
  } finally {
    fs.rmSync(stagedNext, { force: true });
  }
}

// ---------- the apps' updates (the app does its own replacing) ----------

export interface StagedApp {
  kind: "mac-app" | "win-msi";
  version: string;
  /** The verified GlassGames.app folder (macOS) or the verified MSI file (Windows). */
  path: string;
}

export interface AppEnv {
  env: Env;
  dirs: Dirs;
  platform: NodeJS.Platform;
  arch: Arch;
  check: PlatformCheck;
  exec: Exec;
  now: () => number;
  onProgress?: (done: number, total: number | undefined) => void;
}

/**
 * Download and verify the app's update and leave it ready in a private staging folder: on a Mac the app taken out of the
 * disk image (the image, then the app, signed by Drycraf's team and accepted by Gatekeeper); on Windows the MSI
 * (Authenticode by Drycraf Inc.). The app itself swaps it in: a signed bundle is never edited in place.
 */
export async function stageApp(a: AppEnv, release: Release, current: string): Promise<StagedApp> {
  const names = assetNames({ platform: a.platform, arch: a.arch });
  if (!names?.app) throw new Refused(`there is no GlassGames app for ${a.platform}/${a.arch}`);
  if (compareVersions(release.version, current) !== 1) throw new Refused(`REFUSED: ${release.version} isn't newer than the ${current} you run. Nothing was changed.`);
  const stage = path.join(privateDir(a.dirs.state), "staged");
  fs.rmSync(stage, { recursive: true, force: true });
  privateDir(stage);
  const work = fs.mkdtempSync(path.join(privateDir(a.dirs.state), "dl-"));
  try {
    const file = await fetchAsset(a.env, release, names.app, path.join(work, names.app), a.onProgress);
    if (a.platform === "win32") {
      await a.check(file, "msi");
      const dest = path.join(stage, names.app);
      fs.renameSync(file, dest);
      // Checked again where it will be run from, so a swap between the two is caught by the second look.
      await a.check(dest, "msi");
      return { kind: "win-msi", version: release.version, path: dest };
    }
    await a.check(file, "dmg");
    const mnt = path.join(work, "mnt");
    fs.mkdirSync(mnt);
    const att = await a.exec("/usr/bin/hdiutil", ["attach", "-nobrowse", "-readonly", "-noautoopen", "-mountpoint", mnt, file]);
    if (att.code !== 0) throw new Refused(`REFUSED: couldn't open ${names.app} (${firstLine(att.err || att.out)}). Nothing was changed.`);
    try {
      const apps = fs.readdirSync(mnt).filter((n) => n.endsWith(".app"));
      if (apps.length !== 1 || apps[0] !== "GlassGames.app") throw new Refused("REFUSED: the disk image doesn't hold exactly GlassGames.app. Nothing was changed.");
      const inImage = path.join(mnt, apps[0]);
      await a.check(inImage, "app");
      const dest = path.join(stage, "GlassGames.app");
      const cp = await a.exec("/usr/bin/ditto", [inImage, dest]);
      if (cp.code !== 0) throw new Refused(`REFUSED: couldn't copy the app out of the image (${firstLine(cp.err || cp.out)}). Nothing was changed.`);
      // The copy is what will be installed: checked itself, and it must be the version the signed list names.
      await a.check(dest, "app");
      const v = await a.exec("/usr/libexec/PlistBuddy", ["-c", "Print :CFBundleShortVersionString", path.join(dest, "Contents", "Info.plist")]);
      if (v.code !== 0 || v.out.trim() !== release.version) throw new Refused(`REFUSED: the app in the image is version ${v.out.trim() || "unknown"}, not ${release.version}. Nothing was changed.`);
      return { kind: "mac-app", version: release.version, path: dest };
    } finally {
      const d = await a.exec("/usr/bin/hdiutil", ["detach", mnt]);
      if (d.code !== 0) await a.exec("/usr/bin/hdiutil", ["detach", "-force", mnt]);
    }
  } catch (e) {
    fs.rmSync(stage, { recursive: true, force: true });
    throw e;
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

export const tmpRoot = (): string => fs.mkdtempSync(path.join(os.tmpdir(), "ggd-update-"));
