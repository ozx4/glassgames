// `ggd engine install|status|update|remove|register`: license-checked delivery of the GlassGames Engine.
//
// ggd carries no engine code. It shows a store the person's license, and installs what the store's signed manifest says that
// license may have, into a folder GlassGames owns (<tools root>/../engine). The trust chain, in order:
//   1. the license: sent as `Authorization: License <key>`, never on a command line or in a URL; the store decides what it entitles;
//   2. the manifest: ECDSA P-256 / SHA-256 signature (DER, base64) over its exact bytes, by the GlassGames release key, the same
//      one as packaging/glassgames-release.pub and install.sh. PRODUCTION pins it; nothing in the environment or a flag changes it
//      except TEST MODE (a loopback store plus --test-pubkey, announced loudly, as install.sh does);
//   3. the bundle: its size and SHA-256 equal the signed manifest's entry, checked while streaming and before anything is unpacked;
//   4. the unpacked files: plain files and folders only, and the executable's own platform signature (Developer ID on a Mac,
//      Authenticode on Windows) when the manifest says it carries one; production refuses a Mac or Windows build that does not;
//   5. the executable runs `help` and reports the manifest's version.
// Nothing downloads without a consent (a terminal's yes, or --yes), and the agent's MCP server is registered only on its own
// yes (--mcp, or a terminal's answer): see src/deps.ts, whose consent rules this reuses.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { find as findDep } from "./deps.ts";
import { withLock } from "./lock.ts";
import { realSetupRun, type SetupRun } from "./setup_run.ts";
import { tarProgram, toolsRoot } from "./tools.ts";
import { powershellExe } from "./winsys.ts";

// ---------- what is trusted ----------

export interface Trust {
  /** The release key, PEM (a P-256 SubjectPublicKeyInfo). */
  readonly keyPem: string;
  readonly appleTeam: string;
  readonly winSigner: string;
  /** Production: a Mac or Windows build must carry its platform signature. Test mode relaxes it. */
  readonly requirePlatformSignature: boolean;
}

export const RELEASE_KEY_PEM = `-----BEGIN PUBLIC KEY-----
MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEvUTsbm4pNMfY5vecZroVGX1IBTHv
UAmtkFt4xHPe+FbCkjarCulCI08wnhBTszfozG3WN4k4abmYqjOSBk0eSw==
-----END PUBLIC KEY-----
`;
export const PRODUCTION: Trust = Object.freeze({ keyPem: RELEASE_KEY_PEM, appleTeam: "VL2TD4J8XF", winSigner: "Drycraf Inc.", requirePlatformSignature: true });
export const PRODUCTION_STORE = "https://glassgames.dev";
const LOOPBACK = /^(127\.0\.0\.1|localhost|\[::1\])$/;

/** Why something was refused: the message says what was wrong and that nothing was changed. */
export class Refused extends Error {}

// ---------- the manifest ----------

export type PlatformId = "osx-arm64" | "osx-x64" | "win-x64" | "linux-x64" | "linux-arm64";
export interface BundleEntry {
  file: string;
  size: number;
  sha256: string;
  exe: string;
  platformSignature: "none" | "developer-id" | "authenticode";
}
export interface Manifest {
  v: 1;
  product: "glassgames-engine";
  version: string;
  platforms: Partial<Record<PlatformId, BundleEntry>>;
}

export function platformId(platform: NodeJS.Platform, arch: string): PlatformId {
  const a = arch === "arm64" ? "arm64" : arch === "x64" ? "x64" : undefined;
  const id = platform === "darwin" ? `osx-${a}` : platform === "win32" ? `win-${a}` : platform === "linux" ? `linux-${a}` : undefined;
  if (!a || !id || id === "win-arm64" || !["osx-arm64", "osx-x64", "win-x64", "linux-x64", "linux-arm64"].includes(id)) {
    throw new Refused(`The engine has no build for ${platform} ${arch}. Nothing was installed.`);
  }
  return id as PlatformId;
}

const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const FILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** -1, 0, 1; undefined when either is not a version. A pre-release sorts before its release. */
export function compareVersions(a: string, b: string): -1 | 0 | 1 | undefined {
  if (!VERSION.test(a) || !VERSION.test(b)) return undefined;
  const split = (v: string): [number[], string] => {
    const i = v.indexOf("-");
    return [(i < 0 ? v : v.slice(0, i)).split(".").map(Number), i < 0 ? "" : v.slice(i + 1)];
  };
  const [na, pa] = split(a);
  const [nb, pb] = split(b);
  for (let i = 0; i < 3; i++) if (na[i] !== nb[i]) return na[i] < nb[i] ? -1 : 1;
  if (pa === pb) return 0;
  if (!pa) return 1;
  if (!pb) return -1;
  return pa < pb ? -1 : 1;
}

/** The signature must verify over the exact manifest text; only then is it parsed. Throws Refused. */
export function verifyManifest(trust: Trust, envelope: unknown): Manifest {
  const env = envelope as { manifest?: unknown; signature?: unknown } | null;
  if (!env || typeof env.manifest !== "string" || typeof env.signature !== "string" || env.manifest.length > 64 * 1024 || env.signature.length > 512) {
    throw new Refused("REFUSED: the store's manifest is malformed. Nothing was installed.");
  }
  let ok = false;
  try {
    const key = crypto.createPublicKey(trust.keyPem);
    if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails?.namedCurve !== "prime256v1") throw new Error("not P-256");
    ok = crypto.verify("sha256", Buffer.from(env.manifest, "utf8"), key, Buffer.from(env.signature, "base64"));
  } catch {
    ok = false;
  }
  if (!ok) throw new Refused("REFUSED: the manifest's signature doesn't verify against the GlassGames release key. Nothing was installed.");
  let j: any;
  try {
    j = JSON.parse(env.manifest);
  } catch {
    throw new Refused("REFUSED: the signed manifest isn't JSON. Nothing was installed.");
  }
  if (j?.v !== 1 || j.product !== "glassgames-engine" || typeof j.version !== "string" || !VERSION.test(j.version) || typeof j.platforms !== "object" || !j.platforms) {
    throw new Refused("REFUSED: the signed manifest isn't an engine manifest this ggd understands. Nothing was installed.");
  }
  const platforms: Manifest["platforms"] = {};
  for (const [p, e] of Object.entries<any>(j.platforms)) {
    if (!["osx-arm64", "osx-x64", "win-x64", "linux-x64", "linux-arm64"].includes(p)) continue;
    const bad = typeof e?.file !== "string" || !FILE.test(e.file) || !Number.isInteger(e.size) || e.size <= 0 || e.size > 2 ** 31 || typeof e.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(e.sha256) ||
      (e.exe !== "ggengine" && e.exe !== "ggengine.exe") || !["none", "developer-id", "authenticode"].includes(e.platformSignature);
    if (bad) throw new Refused(`REFUSED: the signed manifest's entry for ${p} is malformed. Nothing was installed.`);
    platforms[p as PlatformId] = { file: e.file, size: e.size, sha256: e.sha256, exe: e.exe, platformSignature: e.platformSignature };
  }
  return { v: 1, product: "glassgames-engine", version: j.version, platforms };
}

// ---------- licenses ----------

export type LicenseKind = "engine" | "membership";
export interface LicenseInfo {
  text: string;
  kind: LicenseKind;
  /** Where it was read from: a file path, or "stdin". Never the key. */
  source: string;
  /** Epoch seconds a membership lapses (read unverified, for the message; the store decides). */
  exp?: number;
}
const LICENSE_SHAPE = /^gg[em]1\.[A-Za-z0-9_-]{1,1500}\.[A-Za-z0-9_-]{1,200}$/;

export function describeLicense(raw: string, source: string): LicenseInfo {
  const text = raw.trim();
  if (!LICENSE_SHAPE.test(text)) throw new Refused(`That isn't a GlassGames license (${source}). Nothing was installed.`);
  let exp: number | undefined;
  try {
    const p = JSON.parse(Buffer.from(text.split(".")[1], "base64url").toString("utf8"));
    if (Number.isInteger(p?.exp)) exp = p.exp;
  } catch {}
  return { text, kind: text.startsWith("ggm1.") ? "membership" : "engine", source, ...(exp !== undefined ? { exp } : {}) };
}

/** The app's saved licenses: macOS ~/Library/Application Support/GlassGames, Windows %LOCALAPPDATA%\GlassGames, else ~/.config/glassgames. */
export function savedLicenseFiles(platform: NodeJS.Platform, home: string, env: NodeJS.ProcessEnv): { kind: LicenseKind; file: string }[] {
  const dir =
    env.GG_DATA_DIR && path.isAbsolute(env.GG_DATA_DIR) ? env.GG_DATA_DIR
    : platform === "darwin" ? path.join(home, "Library", "Application Support", "GlassGames")
    : platform === "win32" ? path.join(env.LOCALAPPDATA || path.join(home, "AppData", "Local"), "GlassGames")
    : path.join(env.XDG_CONFIG_HOME && path.isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : path.join(home, ".config"), "glassgames");
  const pick = (v: string | undefined, d: string) => (v && path.isAbsolute(v) ? v : path.join(dir, d));
  return [
    { kind: "membership", file: pick(env.GG_MEMBERSHIP_FILE, "membership-license") },
    { kind: "engine", file: pick(env.GG_LICENSE_FILE, "engine-license") },
  ];
}

export interface LicenseSources {
  licenseFile?: string;
  stdin?: () => Promise<string>;
  platform: NodeJS.Platform;
  home: string;
  env: NodeJS.ProcessEnv;
  nowSec: number;
}

/** --license-file F (or `-` for stdin), else the app's saved licenses: an unexpired membership first, then the engine license. */
export async function findLicense(s: LicenseSources): Promise<LicenseInfo> {
  if (s.licenseFile !== undefined) {
    if (s.licenseFile === "-") {
      if (!s.stdin) throw new Refused("No license on stdin. Nothing was installed.");
      return describeLicense(await s.stdin(), "stdin");
    }
    let t: string;
    try {
      t = fs.readFileSync(s.licenseFile, "utf8");
    } catch {
      throw new Refused(`Can't read the license file ${s.licenseFile}.`);
    }
    return describeLicense(t, s.licenseFile);
  }
  const found: LicenseInfo[] = [];
  for (const c of savedLicenseFiles(s.platform, s.home, s.env)) {
    try {
      found.push(describeLicense(fs.readFileSync(c.file, "utf8"), c.file));
    } catch {}
  }
  const live = found.find((l) => l.kind === "membership" && (l.exp === undefined || l.exp > s.nowSec)) ?? found.find((l) => l.kind === "engine");
  const any = live ?? found[0];
  if (!any) throw new Refused("No GlassGames license found. Buy the engine or a membership in the GlassGames app or on glassgames.dev, then run this again (or pass --license-file FILE). Nothing was installed.");
  return any;
}

// ---------- the store ----------

export interface StoreCfg {
  base: string;
  trust: Trust;
  testMode: boolean;
}

/** Production, unless GGD_ENGINE_STORE names a loopback store AND a test public key file is given: then TEST MODE. */
export function storeConfig(env: NodeJS.ProcessEnv, testPubkeyFile: string | undefined, say: (l: string) => void, read: (f: string) => string = (f) => fs.readFileSync(f, "utf8")): StoreCfg {
  const raw = env.GGD_ENGINE_STORE;
  if (!raw && !testPubkeyFile) return { base: PRODUCTION_STORE, trust: PRODUCTION, testMode: false };
  if (!raw || !testPubkeyFile) throw new Refused("GGD_ENGINE_STORE and --test-pubkey go together, and only for tests against a local store.");
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Refused("GGD_ENGINE_STORE isn't a URL.");
  }
  if (u.protocol !== "http:" || !LOOPBACK.test(u.hostname) || u.username || u.password || (u.pathname !== "/" && u.pathname !== "") || u.search || u.hash) {
    throw new Refused("GGD_ENGINE_STORE is for tests and must be a plain http://127.0.0.1:PORT address. A release install uses only its built-in store and key.");
  }
  say(`WARNING: TEST MODE. Using the store at ${u.origin} and trusting the key in ${testPubkeyFile}, not the release store and key.`);
  return { base: u.origin, trust: { ...PRODUCTION, keyPem: read(testPubkeyFile), requirePlatformSignature: false }, testMode: true };
}

export type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

const auth = (l: LicenseInfo): Record<string, string> => ({ Authorization: `License ${l.text}` });

export type Entitlement = { state: "valid" } | { state: "expired"; message: string } | { state: "invalid"; message: string } | { state: "unavailable"; message: string };

async function storeError(r: Response, license: LicenseInfo): Promise<never> {
  let msg = "";
  try {
    msg = String(((await r.json()) as any)?.error ?? "");
  } catch {}
  if (r.status === 401) throw new Refused("The store doesn't accept this license (invalid). Nothing was installed.");
  if (r.status === 403) throw new Refused(`This ${license.kind} license has expired: open GlassGames to renew it (or run this with a newer license). Nothing was installed.`);
  if (r.status === 429) throw new Refused("The store says too many requests: wait a minute and try again.");
  throw new Refused(`The store answered ${r.status}${msg ? ` (${msg.slice(0, 120)})` : ""}. Nothing was installed.`);
}

/** The license as this run will use it: an expired membership is refreshed in memory (the app keeps its own saved copy). */
export async function currentLicense(cfg: StoreCfg, f: FetchFn, l: LicenseInfo, nowSec: number): Promise<LicenseInfo> {
  if (l.kind !== "membership" || l.exp === undefined || l.exp > nowSec) return l;
  try {
    const r = await f(`${cfg.base}/api/membership/refresh`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ license: l.text }), signal: AbortSignal.timeout(15_000) });
    if (r.ok) {
      const fresh = (await r.json()) as { license?: string };
      if (typeof fresh.license === "string") return describeLicense(fresh.license, l.source);
    }
  } catch {}
  return l;
}

export async function fetchManifest(cfg: StoreCfg, f: FetchFn, l: LicenseInfo): Promise<Manifest> {
  let r: Response;
  try {
    r = await f(`${cfg.base}/api/engine/manifest`, { headers: auth(l), signal: AbortSignal.timeout(20_000) });
  } catch (e) {
    throw new Refused(`Can't reach the store (${(e as Error).message}). Nothing was installed.`);
  }
  if (!r.ok) return storeError(r, l);
  return verifyManifest(cfg.trust, await r.json().catch(() => null));
}

export async function entitlement(cfg: StoreCfg, f: FetchFn, l: LicenseInfo, nowSec: number): Promise<{ ent: Entitlement; manifest?: Manifest }> {
  try {
    const cur = await currentLicense(cfg, f, l, nowSec);
    return { ent: { state: "valid" }, manifest: await fetchManifest(cfg, f, cur) };
  } catch (e) {
    const m = (e as Error).message;
    if (/expired/.test(m)) return { ent: { state: "expired", message: m } };
    if (/doesn't accept/.test(m)) return { ent: { state: "invalid", message: m } };
    return { ent: { state: "unavailable", message: m } };
  }
}

/** Streams the bundle to `dest`, refusing at once if it runs past the signed size. Follows one redirect, to https (or test loopback), without the license. */
export async function downloadBundle(cfg: StoreCfg, f: FetchFn, l: LicenseInfo, platform: PlatformId, entry: BundleEntry, dest: string, onProgress?: (done: number, total: number) => void): Promise<string> {
  const url = `${cfg.base}/api/engine/download?platform=${encodeURIComponent(platform)}`;
  let r = await f(url, { headers: auth(l), redirect: "manual", signal: AbortSignal.timeout(30_000) }).catch((e) => {
    throw new Refused(`Can't reach the store (${(e as Error).message}). Nothing was installed.`);
  });
  if (r.status >= 300 && r.status < 400) {
    const loc = r.headers.get("location") ?? "";
    let u: URL;
    try {
      u = new URL(loc, cfg.base);
    } catch {
      throw new Refused("The store sent a bad redirect. Nothing was installed.");
    }
    const okScheme = u.protocol === "https:" || (cfg.testMode && u.protocol === "http:" && LOOPBACK.test(u.hostname));
    if (!okScheme || u.username || u.password) throw new Refused("REFUSED: the store redirected the download somewhere that isn't https. Nothing was installed.");
    r = await f(u.toString(), { redirect: "error", signal: AbortSignal.timeout(30_000) }).catch((e) => {
      throw new Refused(`The download failed (${(e as Error).message}). Nothing was installed.`);
    });
  }
  if (!r.ok || !r.body) return storeError(r, l);
  const hash = crypto.createHash("sha256");
  let n = 0;
  const out = fs.createWriteStream(dest, { mode: 0o600 });
  const body = Readable.fromWeb(r.body as any);
  let stalled: NodeJS.Timeout | undefined;
  const arm = () => {
    clearTimeout(stalled);
    stalled = setTimeout(() => body.destroy(new Error("the download stalled")), 60_000);
  };
  arm();
  body.on("data", (c: Buffer) => {
    arm();
    n += c.length;
    hash.update(c);
    if (n > entry.size) body.destroy(new Error("the file is larger than the signed manifest says"));
    onProgress?.(n, entry.size);
  });
  try {
    await pipeline(body, out);
  } catch (e) {
    fs.rmSync(dest, { force: true });
    throw new Refused(`REFUSED: the download failed (${(e as Error).message}). Nothing was installed.`);
  } finally {
    clearTimeout(stalled);
  }
  if (n !== entry.size) {
    fs.rmSync(dest, { force: true });
    throw new Refused(`REFUSED: the download is ${n} bytes; the signed manifest says ${entry.size}. Nothing was installed.`);
  }
  if (hash.digest("hex") !== entry.sha256) {
    fs.rmSync(dest, { force: true });
    throw new Refused("REFUSED: the download's SHA-256 doesn't match the signed manifest. Nothing was installed.");
  }
  return dest;
}

// ---------- unpacking and checking ----------

/** A `tar -tv` listing (for each entry's type) next to a `tar -t` listing (its exact name): plain files and folders only, staying inside the folder. */
export function checkListing(verbose: string[], names: string[]): void {
  if (!names.length || verbose.length !== names.length) throw new Refused("REFUSED: the bundle's listing is empty or inconsistent. Nothing was installed.");
  for (const [i, line] of verbose.entries()) {
    if (line[0] !== "-" && line[0] !== "d") throw new Refused("REFUSED: the bundle holds something other than plain files and folders. Nothing was installed.");
    const name = names[i];
    if (/^[/\\]|^[A-Za-z]:|(^|[/\\])\.\.([/\\]|$)|[\x00-\x1f]/.test(name)) throw new Refused("REFUSED: the bundle has a file outside its own folder. Nothing was installed.");
  }
}

function walkPlain(dir: string): void {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    const st = fs.lstatSync(p);
    if (st.isSymbolicLink() || (!st.isFile() && !st.isDirectory()) || (st.isFile() && st.nlink > 1)) throw new Refused("REFUSED: the unpacked bundle has a link or special file. Nothing was installed.");
    if (st.isDirectory()) walkPlain(p);
  }
}

export const macRequirement = (team: string): string => `=anchor apple generic and certificate leaf[subject.OU] = "${team}" and notarized`;
const AUTHENTICODE = "$s = Get-AuthenticodeSignature -LiteralPath $env:GG_VERIFY_EXE; if ($s.Status -ne 'Valid') { Write-Output ('status ' + $s.Status); exit 3 }; Write-Output $s.SignerCertificate.Subject";

export function signerMatches(subject: string, signer: string): boolean {
  const esc = signer.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|, )(?:CN|O)=("?)${esc}\\1(?:,|$)`).test(subject.trim());
}

/** The executable's own platform signature, when the manifest says it has one. Throws Refused. */
export async function checkPlatformSignature(o: { entry: BundleEntry; exe: string; platform: PlatformId; trust: Trust; run: SetupRun; env: NodeJS.ProcessEnv }): Promise<void> {
  const need = o.trust.requirePlatformSignature && o.platform !== "linux-x64" && o.platform !== "linux-arm64";
  const sig = o.entry.platformSignature;
  if (need && sig === "none") throw new Refused(`REFUSED: this ${o.platform} build carries no platform signature (Developer ID or Authenticode). Nothing was installed.`);
  if (sig === "developer-id") {
    if (!o.platform.startsWith("osx")) throw new Refused("REFUSED: the manifest names a Developer ID signature for a non-Mac build. Nothing was installed.");
    const r = await o.run("/usr/bin/codesign", ["--verify", "--strict", `--test-requirement=${macRequirement(o.trust.appleTeam)}`, o.exe], { timeoutMs: 60_000 });
    if (!r.ok) throw new Refused("REFUSED: the engine isn't signed and notarized by Drycraf (codesign check failed). Nothing was installed.");
  } else if (sig === "authenticode") {
    if (o.platform !== "win-x64") throw new Refused("REFUSED: the manifest names an Authenticode signature for a non-Windows build. Nothing was installed.");
    const r = await o.run(powershellExe(o.env), ["-NoProfile", "-NonInteractive", "-Command", AUTHENTICODE], { timeoutMs: 60_000, env: { GG_VERIFY_EXE: o.exe } });
    if (!r.ok || !signerMatches(r.out.trim().split(/\r?\n/).pop() ?? "", o.trust.winSigner)) throw new Refused(`REFUSED: the engine isn't Authenticode-signed by ${o.trust.winSigner}. Nothing was installed.`);
  }
}

// ---------- where it lives ----------

export interface Layout {
  root: string; // <glassgames>/engine
  versions: string;
  bin: string; // stable symlink folder (unix)
  current: string; // current.json
  lock: string;
  userBin: string; // ~/.local/bin
}
export function layout(env: NodeJS.ProcessEnv, home: string): Layout {
  const root = path.join(path.dirname(toolsRoot(env, home)), "engine");
  return { root, versions: path.join(root, "versions"), bin: path.join(root, "bin"), current: path.join(root, "current.json"), lock: path.join(root, "lock"), userBin: path.join(home, ".local", "bin") };
}

export interface Current {
  version: string;
  platform: PlatformId;
  sha256: string;
  exe: string; // absolute path of the installed executable
  installedAt: string;
  mcp?: { agent: "claude"; exe: string };
}
export function readCurrent(l: Layout): Current | undefined {
  try {
    const j = JSON.parse(fs.readFileSync(l.current, "utf8"));
    return typeof j?.version === "string" && typeof j.exe === "string" && VERSION.test(j.version) ? (j as Current) : undefined;
  } catch {
    return undefined;
  }
}
const writeCurrent = (l: Layout, c: Current): void => {
  const tmp = `${l.current}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(c, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, l.current);
};

// ---------- the run ----------

export interface EngineEnv {
  platform: NodeJS.Platform;
  arch: string;
  home: string;
  env: NodeJS.ProcessEnv;
  fetch: FetchFn;
  run: SetupRun;
  out: (line: string) => void;
  tty: boolean;
  ask?: (q: string) => Promise<string>;
  stdin?: () => Promise<string>;
  now: () => number;
  exists: (f: string) => boolean;
}

export const realEngineEnv = (out: (l: string) => void): EngineEnv => ({
  platform: process.platform, arch: process.arch, home: os.homedir(), env: process.env, fetch: (u, i) => fetch(u, i), run: realSetupRun, out,
  tty: process.stdin.isTTY === true && process.stdout.isTTY === true,
  ask: async (q) => {
    const rl = (await import("node:readline/promises")).createInterface({ input: process.stdin, output: process.stdout });
    try {
      return await rl.question(q);
    } finally {
      rl.close();
    }
  },
  stdin: async () => {
    const chunks: Buffer[] = [];
    let n = 0;
    for await (const c of process.stdin) {
      n += (c as Buffer).length;
      if (n > 8192) break;
      chunks.push(c as Buffer);
    }
    return Buffer.concat(chunks).toString("utf8");
  },
  now: Date.now, exists: fs.existsSync,
});

export interface InstallOpts {
  cfg: StoreCfg;
  licenseFile?: string;
  /** The person said yes to the download and install (a flag, or a terminal's answer to the plan). */
  yes: boolean;
  /** The person said yes to registering the MCP server with their agent. */
  mcp: boolean;
  /** `update`: install only when newer. */
  update?: boolean;
  json?: boolean;
}
export interface Result {
  ok: boolean;
  action: "installed" | "updated" | "current" | "refused" | "declined";
  version?: string;
  path?: string;
  message: string;
  mcp?: "registered" | "declined" | "no-agent" | "not-asked" | "failed";
  mcpConfig?: unknown;
}

const say2 = (e: EngineEnv, s: string) => e.out(s);

async function confirm(e: EngineEnv, flag: boolean, q: string): Promise<boolean> {
  if (flag) return true;
  if (!e.tty || !e.ask) return false;
  return /^y(es)?$/i.test((await e.ask(`${q} [y/N] `)).trim());
}

const sizeText = (n: number) => `${Math.round(n / 1e6)} MB`;

export async function installEngine(e: EngineEnv, o: InstallOpts): Promise<Result> {
  const l = layout(e.env, e.home);
  const nowSec = Math.floor(e.now() / 1000);
  try {
    const platform = platformId(e.platform, e.arch);
    let lic = await findLicense({ licenseFile: o.licenseFile, stdin: e.stdin, platform: e.platform, home: e.home, env: e.env, nowSec });
    say2(e, `License: ${lic.kind} (from ${lic.source}).`);
    lic = await currentLicense(o.cfg, e.fetch, lic, nowSec);
    const manifest = await fetchManifest(o.cfg, e.fetch, lic);
    const entry = manifest.platforms[platform];
    if (!entry) throw new Refused(`REFUSED: the signed manifest has no engine build for ${platform}. Nothing was installed.`);
    // A platform whose signature the policy requires is refused before any download.
    if (o.cfg.trust.requirePlatformSignature && !platform.startsWith("linux") && entry.platformSignature === "none") {
      throw new Refused(`REFUSED: this ${platform} build carries no platform signature (Developer ID or Authenticode). Nothing was installed.`);
    }
    return await withLock(l.lock, async () => {
      const cur = readCurrent(l);
      const cmp = cur ? compareVersions(manifest.version, cur.version) : undefined;
      if (cur && cmp !== undefined && cmp <= 0 && fs.existsSync(cur.exe)) {
        return { ok: true, action: "current", version: cur.version, path: cur.exe, message: `The engine ${cur.version} is installed${cmp < 0 ? ` (the store's is ${manifest.version}; ggd never goes backward)` : " and up to date"}.` } satisfies Result;
      }
      if (o.update && !cur) return { ok: false, action: "refused", message: "The engine isn't installed. Run: ggd engine install" } satisfies Result;
      say2(e, `${cur ? "Update" : "Install"} the GlassGames Engine ${manifest.version} (${sizeText(entry.size)}, ${platform}) into ${l.root}, and put ggengine on your PATH.`);
      if (!(await confirm(e, o.yes, "Go ahead?"))) {
        return { ok: false, action: "declined", version: manifest.version, message: "Not installed: it needs a yes (ggd engine install --yes, or the button in the app)." } satisfies Result;
      }
      fs.mkdirSync(l.versions, { recursive: true, mode: 0o700 });
      const stage = fs.mkdtempSync(path.join(l.root, ".stage-"));
      try {
        const archive = path.join(stage, entry.file);
        let last = -1;
        await downloadBundle(o.cfg, e.fetch, lic, platform, entry, archive, (d, t) => {
          const pct = Math.floor((d / t) * 10) * 10;
          if (pct !== last) {
            last = pct;
            say2(e, `Downloading ${pct}%`);
          }
        });
        say2(e, "Download verified against the signed manifest.");
        const into = path.join(stage, "unpacked");
        fs.mkdirSync(into, { mode: 0o700 });
        const tar = tarProgram(e.platform, e.env);
        const listing = await e.run(tar, ["-tvzf", archive], { timeoutMs: 120_000 });
        const plain = await e.run(tar, ["-tzf", archive], { timeoutMs: 120_000 });
        if (!listing.ok || !plain.ok) throw new Refused("REFUSED: the bundle can't be read. Nothing was installed.");
        checkListing(listing.out.split(/\r?\n/).filter(Boolean), plain.out.split(/\r?\n/).filter(Boolean));
        const x = await e.run(tar, ["-xzf", archive, "-C", into], { timeoutMs: 300_000 });
        if (!x.ok) throw new Refused("REFUSED: the bundle can't be unpacked. Nothing was installed.");
        walkPlain(into);
        const exe = path.join(into, entry.exe);
        const st = fs.lstatSync(exe, { throwIfNoEntry: false });
        if (!st?.isFile()) throw new Refused(`REFUSED: the bundle has no ${entry.exe}. Nothing was installed.`);
        if (e.platform !== "win32") fs.chmodSync(exe, 0o755);
        await checkPlatformSignature({ entry, exe, platform, trust: o.cfg.trust, run: e.run, env: e.env });
        const v = await e.run(exe, ["help"], { timeoutMs: 30_000 });
        let reported: unknown;
        try {
          reported = JSON.parse(v.out.split(/\r?\n/)[0] ?? "").version;
        } catch {}
        if (!v.ok || reported !== manifest.version) throw new Refused(`REFUSED: the engine doesn't run, or doesn't report version ${manifest.version}. Nothing was installed.`);
        // In place: the version folder, then the pointers, last.
        const dest = path.join(l.versions, manifest.version);
        fs.rmSync(dest, { recursive: true, force: true });
        fs.renameSync(into, dest);
        fs.writeFileSync(path.join(dest, ".verified"), `${entry.sha256}\n`, { mode: 0o600 });
        const installedExe = path.join(dest, entry.exe);
        const next: Current = { version: manifest.version, platform, sha256: entry.sha256, exe: installedExe, installedAt: new Date(e.now()).toISOString(), ...(cur?.mcp ? { mcp: cur.mcp } : {}) };
        const notes = await putOnPath(e, l, installedExe);
        writeCurrent(l, next);
        for (const d of fs.readdirSync(l.versions)) if (d !== manifest.version && d !== cur?.version) fs.rmSync(path.join(l.versions, d), { recursive: true, force: true });
        for (const n of notes) say2(e, n);
        const res: Result = { ok: true, action: cur ? "updated" : "installed", version: manifest.version, path: installedExe, message: `The engine ${manifest.version} is installed: ${installedExe}` };
        await mcpStep(e, l, o, res, next);
        return res;
      } finally {
        fs.rmSync(stage, { recursive: true, force: true });
      }
    }, { waitMs: 120_000 });
  } catch (err) {
    if (err instanceof Refused) return { ok: false, action: "refused", message: err.message };
    return { ok: false, action: "refused", message: `The engine wasn't installed: ${(err as Error).message}` };
  }
}

// ---------- PATH ----------

const PATH_SCRIPT =
  "$d = $env:GG_PATH_DIR; $pre = $env:GG_PATH_PREFIX; $p = [Environment]::GetEnvironmentVariable('Path','User'); $parts = @(); if ($p) { $parts = $p -split ';' }; " +
  "$keep = @($parts | Where-Object { $_ -and ($_ -ne $d) -and -not $_.StartsWith($pre, [StringComparison]::OrdinalIgnoreCase) }); if ($d) { $keep += $d }; " +
  "[Environment]::SetEnvironmentVariable('Path', ($keep -join ';'), 'User')";

/** Makes `ggengine` run from a terminal: a symlink in ~/.local/bin on Mac and Linux, the user PATH on Windows. Returns notes for the person. */
export async function putOnPath(e: EngineEnv, l: Layout, exe: string): Promise<string[]> {
  const notes: string[] = [];
  if (e.platform === "win32") {
    const r = await e.run(powershellExe(e.env), ["-NoProfile", "-NonInteractive", "-Command", PATH_SCRIPT], { timeoutMs: 30_000, env: { GG_PATH_DIR: path.dirname(exe), GG_PATH_PREFIX: l.versions + path.sep } });
    notes.push(r.ok ? "Added the engine to your user PATH (open a new terminal to use `ggengine`)." : "Couldn't update your PATH; run ggengine by its full path.");
    return notes;
  }
  fs.mkdirSync(l.bin, { recursive: true, mode: 0o700 });
  const stable = path.join(l.bin, "ggengine");
  const tmp = `${stable}.${process.pid}`;
  fs.rmSync(tmp, { force: true });
  fs.symlinkSync(exe, tmp);
  fs.renameSync(tmp, stable);
  const link = path.join(l.userBin, "ggengine");
  const existing = fs.lstatSync(link, { throwIfNoEntry: false });
  if (existing && !(existing.isSymbolicLink() && fs.readlinkSync(link) === stable)) {
    notes.push(`${link} already exists and isn't ours; left alone. Run the engine as ${stable}.`);
  } else {
    fs.mkdirSync(l.userBin, { recursive: true });
    if (!existing) fs.symlinkSync(stable, link);
    if (!(e.env.PATH ?? "").split(":").includes(l.userBin)) notes.push(`Add ${l.userBin} to your PATH to run \`ggengine\` from a terminal.`);
  }
  return notes;
}

// ---------- the agent's MCP server ----------

export const mcpConfigFor = (exe: string) => ({ mcpServers: { ggengine: { command: exe, args: ["mcp"] } } });

/** The exe an agent should be given: on Mac and Linux the stable link (it survives updates); on Windows the installed file. */
const mcpExe = (e: EngineEnv, l: Layout, c: Current): string => (e.platform === "win32" ? c.exe : path.join(l.bin, "ggengine"));

export async function registerMcp(e: EngineEnv, l: Layout, c: Current, consent: boolean): Promise<Pick<Result, "mcp" | "mcpConfig" | "message">> {
  const exe = mcpExe(e, l, c);
  const config = mcpConfigFor(exe);
  const claude = findDep("claude", { platform: e.platform, arch: e.arch, home: e.home, env: e.env, exists: e.exists });
  if (!claude) return { mcp: "no-agent", mcpConfig: config, message: "Claude Code wasn't found; add this server to your agent's MCP settings:" };
  if (!(await confirm(e, consent, `Register the engine's MCP server with Claude Code (claude mcp add --scope user ggengine -- ${exe} mcp)?`))) {
    return { mcp: "declined", mcpConfig: config, message: "Not registered. Later: ggd engine register" };
  }
  await e.run(claude, ["mcp", "remove", "--scope", "user", "ggengine"], { timeoutMs: 30_000 }); // a stale entry; failing is fine
  const r = await e.run(claude, ["mcp", "add", "--scope", "user", "ggengine", "--", exe, "mcp"], { timeoutMs: 30_000 });
  if (!r.ok) return { mcp: "failed", mcpConfig: config, message: `claude mcp add failed: ${r.err.trim().split("\n")[0]?.slice(0, 160) || "error"}` };
  c.mcp = { agent: "claude", exe };
  writeCurrent(l, c);
  return { mcp: "registered", mcpConfig: config, message: "Registered the ggengine MCP server with Claude Code." };
}

async function mcpStep(e: EngineEnv, l: Layout, o: InstallOpts, res: Result, c: Current): Promise<void> {
  // Already registered: keep it working across an update (Windows' path changes with the version); no new question.
  if (c.mcp && e.platform === "win32") {
    const r = await registerMcp(e, l, c, true);
    res.mcp = r.mcp;
    return;
  }
  if (c.mcp) {
    res.mcp = "registered";
    return;
  }
  if (!o.mcp && !(e.tty && e.ask)) {
    res.mcp = "not-asked";
    return;
  }
  const r = await registerMcp(e, l, c, o.mcp);
  res.mcp = r.mcp;
  res.mcpConfig = r.mcpConfig;
  say2(e, r.message);
}

export async function registerCommand(e: EngineEnv, yes: boolean): Promise<Result> {
  const l = layout(e.env, e.home);
  const c = readCurrent(l);
  if (!c) return { ok: false, action: "refused", message: "The engine isn't installed. Run: ggd engine install" };
  const r = await registerMcp(e, l, c, yes);
  return { ok: r.mcp === "registered", action: r.mcp === "registered" ? "installed" : "declined", version: c.version, path: c.exe, ...r };
}

// ---------- status and remove ----------

export interface Status {
  installed: boolean;
  version?: string;
  path?: string;
  license: "valid" | "expired" | "invalid" | "none" | "unavailable";
  licenseKind?: LicenseKind;
  latest?: string;
  updateAvailable?: boolean;
  mcp: boolean;
  message?: string;
}

export async function engineStatus(e: EngineEnv, o: { cfg: StoreCfg; licenseFile?: string }): Promise<Status> {
  const l = layout(e.env, e.home);
  const cur = readCurrent(l);
  const s: Status = { installed: !!cur && e.exists(cur.exe), mcp: !!cur?.mcp, license: "none", ...(cur ? { version: cur.version, path: cur.exe } : {}) };
  let lic: LicenseInfo;
  try {
    lic = await findLicense({ licenseFile: o.licenseFile, stdin: e.stdin, platform: e.platform, home: e.home, env: e.env, nowSec: Math.floor(e.now() / 1000) });
  } catch (err) {
    return { ...s, message: (err as Error).message };
  }
  s.licenseKind = lic.kind;
  const { ent, manifest } = await entitlement(o.cfg, e.fetch, lic, Math.floor(e.now() / 1000));
  s.license = ent.state;
  if ("message" in ent) s.message = ent.message;
  if (manifest) {
    s.latest = manifest.version;
    s.updateAvailable = !!cur && compareVersions(manifest.version, cur.version) === 1;
  }
  return s;
}

export async function removeEngine(e: EngineEnv, yes: boolean): Promise<Result> {
  const l = layout(e.env, e.home);
  const cur = readCurrent(l);
  if (!cur && !fs.existsSync(l.root)) return { ok: true, action: "current", message: "The engine isn't installed." };
  say2(e, `Remove the GlassGames Engine (${l.root}), its ggengine link${cur?.mcp ? " and its MCP registration" : ""}.`);
  if (!(await confirm(e, yes, "Go ahead?"))) return { ok: false, action: "declined", message: "Not removed: it needs a yes (ggd engine remove --yes)." };
  return withLock(l.lock, async () => {
    if (cur?.mcp) {
      const claude = findDep("claude", { platform: e.platform, arch: e.arch, home: e.home, env: e.env, exists: e.exists });
      if (claude) await e.run(claude, ["mcp", "remove", "--scope", "user", "ggengine"], { timeoutMs: 30_000 });
    }
    if (e.platform === "win32") {
      await e.run(powershellExe(e.env), ["-NoProfile", "-NonInteractive", "-Command", PATH_SCRIPT], { timeoutMs: 30_000, env: { GG_PATH_DIR: "", GG_PATH_PREFIX: l.versions + path.sep } });
    } else {
      const link = path.join(l.userBin, "ggengine");
      const st = fs.lstatSync(link, { throwIfNoEntry: false });
      if (st?.isSymbolicLink() && fs.readlinkSync(link) === path.join(l.bin, "ggengine")) fs.rmSync(link);
    }
    // Everything but the lock, which this run holds: removed with the folder's other contents, then the lock goes with the run.
    for (const d of fs.readdirSync(l.root)) if (d !== "lock") fs.rmSync(path.join(l.root, d), { recursive: true, force: true });
    return { ok: true, action: "installed", message: "The engine was removed." } satisfies Result;
  }, { waitMs: 120_000 }).finally(() => fs.rmSync(l.root, { recursive: true, force: true }));
}
