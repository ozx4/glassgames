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
import { compareVersions, PRODUCTION as BASE_TRUST, platformCheck, Refused, verifySignature, type Exec, type Trust as BaseTrust } from "./update.ts";
import { powershellExe } from "./winsys.ts";

// The release key, the Apple team, the Authenticode signer check, the semver order and the platform checks are the ones
// `ggd update` uses (src/update.ts): one definition of each. Re-exported so callers and tests find them here too.
export { compareVersions, Refused, RELEASE_KEY_PEM, signerMatches } from "./update.ts";

// ---------- what is trusted ----------

/** update.ts's Trust (release key, Apple team, Windows signer) plus the engine's own policy switch. */
export interface Trust extends BaseTrust {
  /** Production: a Mac or Windows build must carry its platform signature. Test mode relaxes it. */
  readonly requirePlatformSignature: boolean;
}

export const PRODUCTION: Trust = Object.freeze({ ...BASE_TRUST, requirePlatformSignature: true });
export const PRODUCTION_STORE = "https://glassgames.dev";
const LOOPBACK = /^(127\.0\.0\.1|localhost|\[::1\])$/;

// ---------- the manifest ----------

export type PlatformId = "osx-arm64" | "osx-x64" | "win-x64" | "linux-x64" | "linux-arm64";
export interface BundleEntry {
  file: string;
  size: number;
  sha256: string;
  /** The executable, relative to the unpacked folder. On a Mac it is inside `app`. */
  exe: string;
  /** macOS: the app bundle that holds the executable. A bare executable can't carry a notarization ticket; a bundle can be stapled, so it is checked offline. */
  app?: string;
  platformSignature: "none" | "developer-id" | "authenticode";
}
export interface Manifest {
  v: 1;
  product: "glassgames-engine";
  version: string;
  /** Epoch seconds the release signer stamped the manifest (bundle.ts sign). */
  issuedAt: number;
  /** Versions below this are refused, even on a fresh install: how a bad release is retired. */
  minVersion: string;
  platforms: Partial<Record<PlatformId, BundleEntry>>;
}

/**
 * How stale a manifest may be. The signer re-stamps `issuedAt` whenever it signs (engine/package/README.md: at least every
 * month); ggd refuses a manifest older than this, so a store can't be made to serve an old signed manifest forever, and one dated
 * in the future (a clock set far ahead of the signer's) by more than a day.
 */
export const MAX_MANIFEST_AGE_SEC = 90 * 86_400;
const SKEW_SEC = 86_400;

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
const APP = "ggengine.app";
const APP_EXE = "ggengine.app/Contents/MacOS/ggengine";
const EXES = ["ggengine", "ggengine.exe", APP_EXE];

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
    ok = verifySignature(Buffer.from(env.manifest, "utf8"), Buffer.from(env.signature, "base64"), trust.keyPem);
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
  if (j?.v !== 1 || j.product !== "glassgames-engine" || typeof j.version !== "string" || !VERSION.test(j.version) || typeof j.platforms !== "object" || !j.platforms ||
      !Number.isInteger(j.issuedAt) || j.issuedAt <= 0 || typeof j.minVersion !== "string" || !VERSION.test(j.minVersion)) {
    throw new Refused("REFUSED: the signed manifest isn't an engine manifest this ggd understands (it needs issuedAt and minVersion). Nothing was installed.");
  }
  const platforms: Manifest["platforms"] = {};
  for (const [p, e] of Object.entries<any>(j.platforms)) {
    if (!["osx-arm64", "osx-x64", "win-x64", "linux-x64", "linux-arm64"].includes(p)) continue;
    const bad = typeof e?.file !== "string" || !FILE.test(e.file) || !Number.isInteger(e.size) || e.size <= 0 || e.size > 2 ** 31 || typeof e.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(e.sha256) ||
      !EXES.includes(e.exe) || !["none", "developer-id", "authenticode"].includes(e.platformSignature) ||
      (e.app !== undefined && !(e.app === APP && e.exe === APP_EXE)) || (e.exe === APP_EXE && e.app !== APP);
    if (bad) throw new Refused(`REFUSED: the signed manifest's entry for ${p} is malformed. Nothing was installed.`);
    platforms[p as PlatformId] = { file: e.file, size: e.size, sha256: e.sha256, exe: e.exe, ...(e.app ? { app: e.app } : {}), platformSignature: e.platformSignature };
  }
  const m: Manifest = { v: 1, product: "glassgames-engine", version: j.version, issuedAt: j.issuedAt, minVersion: j.minVersion, platforms };
  if (compareVersions(m.version, m.minVersion) === -1) throw new Refused("REFUSED: the signed manifest names a version below its own minimum. Nothing was installed.");
  return m;
}

/** What this computer has seen of the signer's manifests: kept outside the engine folder, so remove and a fresh install don't forget it. */
export interface Seen {
  version: string;
  issuedAt: number;
  minVersion: string;
}

/**
 * Freshness: not older than the policy allows, not from the future, not older than one already seen (a replayed manifest), not a
 * version below the highest minVersion seen (or its own). Returns the new high-water mark.
 */
export function checkFresh(m: Manifest, seen: Seen | undefined, nowSec: number): Seen {
  if (m.issuedAt > nowSec + SKEW_SEC) throw new Refused("REFUSED: the manifest is dated in the future (check this computer's clock). Nothing was installed.");
  if (nowSec - m.issuedAt > MAX_MANIFEST_AGE_SEC) throw new Refused("REFUSED: the manifest is more than 90 days old: the store is serving a stale release list. Nothing was installed.");
  if (seen) {
    if (m.issuedAt < seen.issuedAt) throw new Refused("REFUSED: the manifest is older than one this computer has already seen: a replayed old manifest. Nothing was installed.");
    const v = compareVersions(m.version, seen.version);
    if (v === -1) throw new Refused(`REFUSED: the manifest names ${m.version}, older than ${seen.version}, which this computer has already seen. Nothing was installed.`);
    if (compareVersions(m.version, seen.minVersion) === -1) throw new Refused(`REFUSED: ${m.version} is below the minimum ${seen.minVersion} this computer has already seen. Nothing was installed.`);
  }
  const high = (a: string, b: string) => (compareVersions(a, b) === -1 ? b : a);
  return { version: seen ? high(m.version, seen.version) : m.version, issuedAt: Math.max(m.issuedAt, seen?.issuedAt ?? 0), minVersion: seen ? high(m.minVersion, seen.minVersion) : m.minVersion };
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

/** What a license's payload says about itself (unverified, for a screen's License row): purchase id, plan, issue and end times. Never the key. */
export function licenseDetails(l: LicenseInfo): { purchase?: string; plan?: string; issuedAt?: number; expires?: number } {
  try {
    const p = JSON.parse(Buffer.from(l.text.split(".")[1], "base64url").toString("utf8"));
    const id = typeof p?.purchase === "string" ? p.purchase : typeof p?.member === "string" ? p.member : undefined;
    return {
      ...(id && /^[A-Za-z0-9_-]{1,64}$/.test(id) ? { purchase: id } : {}),
      ...(typeof p?.plan === "string" && /^[A-Za-z0-9_-]{1,32}$/.test(p.plan) ? { plan: p.plan } : {}),
      ...(Number.isInteger(p?.iat) ? { issuedAt: p.iat } : {}),
      ...(Number.isInteger(p?.exp) ? { expires: p.exp } : {}),
    };
  } catch {
    return {};
  }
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
  /** Tests make the deadlines short. */
  timing?: Partial<Timing>;
}

/** headersMs: how long the store has to answer with its headers (only that phase is cut off); stallMs: how long a body may go without a byte. */
export interface Timing {
  headersMs: number;
  stallMs: number;
}
export const TIMING: Timing = { headersMs: 30_000, stallMs: 60_000 };
const timing = (cfg: StoreCfg): Timing => ({ ...TIMING, ...cfg.timing });

/**
 * Production by default. GGD_ENGINE_STORE names a different store, only ever a loopback http address (a store run on this
 * computer). Alone it changes WHERE ggd asks and nothing about what it trusts: the manifest must still be signed by the release
 * key and a Mac or Windows build must still carry Drycraf's platform signature. With --test-pubkey as well it is TEST MODE:
 * that key replaces the release key and platform signatures are not required (announced loudly, as install.sh does).
 */
export function storeConfig(env: NodeJS.ProcessEnv, testPubkeyFile: string | undefined, say: (l: string) => void, read: (f: string) => string = (f) => fs.readFileSync(f, "utf8")): StoreCfg {
  const raw = env.GGD_ENGINE_STORE;
  if (!raw && !testPubkeyFile) return { base: PRODUCTION_STORE, trust: PRODUCTION, testMode: false };
  if (!raw) throw new Refused("--test-pubkey goes with GGD_ENGINE_STORE, and only for tests against a local store.");
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Refused("GGD_ENGINE_STORE isn't a URL.");
  }
  if (u.protocol !== "http:" || !LOOPBACK.test(u.hostname) || u.username || u.password || (u.pathname !== "/" && u.pathname !== "") || u.search || u.hash) {
    throw new Refused("GGD_ENGINE_STORE is for a store on this computer and must be a plain http://127.0.0.1:PORT address. A release install uses only its built-in store.");
  }
  if (!testPubkeyFile) {
    say(`Using the local store at ${u.origin}. Trust is unchanged: the manifest must be signed by the GlassGames release key.`);
    return { base: u.origin, trust: PRODUCTION, testMode: false };
  }
  say(`WARNING: TEST MODE. Using the store at ${u.origin} and trusting the key in ${testPubkeyFile}, not the release store and key.`);
  return { base: u.origin, trust: { ...PRODUCTION, keyPem: read(testPubkeyFile), requirePlatformSignature: false }, testMode: true };
}

export type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

const auth = (l: LicenseInfo): Record<string, string> => ({ Authorization: `License ${l.text}` });

export type Entitlement = { state: "valid" } | { state: "expired"; message: string } | { state: "invalid"; message: string } | { state: "unavailable"; message: string };

/** A refusal that is the store's own verdict on the license, or that the store couldn't be asked: what `entitlement` reports. */
class StoreRefusal extends Refused {
  state: "expired" | "invalid" | "unavailable";
  constructor(message: string, state: "expired" | "invalid" | "unavailable") {
    super(message);
    this.state = state;
  }
}

/** The store couldn't give an answer about the license (down, or something else answered): nothing is said about the license itself. */
const unavailable = (base: string, why: string): StoreRefusal =>
  new StoreRefusal(`Couldn't reach the GlassGames store at ${base} to check your license (${why}). Nothing is wrong with the license; try again later. Nothing was installed.`, "unavailable");

/**
 * Only the store's own JSON (`{"error": "..."}`) speaks for the license: 401 is invalid, 403 "license expired" is expired and any other 403 reason (refunded, disputed, ended) is invalid. An S3/CloudFront
 * AccessDenied page, HTML, a 5xx or a body that doesn't parse is the store not answering (found live: the production store wasn't deployed
 * and its 403 read as an expired license).
 */
async function storeError(r: Response, base: string): Promise<never> {
  let msg: string | undefined;
  try {
    const o = JSON.parse((await r.text()).slice(0, 4096)) as { error?: unknown };
    if (o && typeof o === "object" && typeof o.error === "string") msg = o.error;
  } catch {}
  if (msg !== undefined) {
    if (r.status === 401) throw new StoreRefusal("The store doesn't accept this license (invalid). Nothing was installed.", "invalid");
    if (r.status === 403 && msg === "license expired") throw new StoreRefusal("This license has expired: open GlassGames to renew it (or run this with a newer license). Nothing was installed.", "expired");
    if (r.status === 403) throw new StoreRefusal(`The store refused this license: ${msg.slice(0, 120)}. Nothing was installed.`, "invalid");
    // The store's own "it doesn't know this purchase or member" (not its route-level "not found", which means the store isn't set up).
    if (r.status === 404 && (msg === "unknown purchase" || msg === "unknown member")) throw new StoreRefusal(`The store doesn't know this license (${msg}). Nothing was installed.`, "invalid");
    if (r.status === 429) throw new Refused("The store says too many requests: wait a minute and try again.");
  }
  throw unavailable(base, `it answered ${r.status}${msg ? `: ${msg.slice(0, 120)}` : ""}`);
}

/**
 * One request whose deadline covers only the wait for its headers (and, with `read`, a small body): the timer is cleared as soon as
 * they arrive, so a long download is never cut off by it. A body is watched by its own stall timer instead.
 */
async function request<T = Response>(f: FetchFn, url: string, init: RequestInit, ms: number, read?: (r: Response) => Promise<T>): Promise<Response | T> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(new Error("the store didn't answer in time")), ms);
  try {
    const r = await f(url, { ...init, signal: ctl.signal });
    return read ? await read(r) : r;
  } finally {
    clearTimeout(timer);
  }
}

/** The license as this run will use it: an expired membership is refreshed in memory (the app keeps its own saved copy). The license goes in the header only. */
export async function currentLicense(cfg: StoreCfg, f: FetchFn, l: LicenseInfo, nowSec: number): Promise<LicenseInfo> {
  if (l.kind !== "membership" || l.exp === undefined || l.exp > nowSec) return l;
  try {
    const fresh = (await request(f, `${cfg.base}/api/membership/refresh`, { method: "POST", headers: { ...auth(l), "Content-Type": "application/json" }, body: "{}", redirect: "error" }, 15_000, async (r) => (r.ok ? ((await r.json()) as { license?: string }) : null))) as { license?: string } | null;
    if (typeof fresh?.license === "string") return describeLicense(fresh.license, l.source);
  } catch {}
  return l;
}

export async function fetchManifest(cfg: StoreCfg, f: FetchFn, l: LicenseInfo): Promise<Manifest> {
  let got: { r: Response; body: unknown };
  try {
    got = (await request(f, `${cfg.base}/api/engine/manifest`, { headers: auth(l), redirect: "error" }, 20_000, async (r) => ({ r, body: r.ok ? await r.json().catch(() => null) : null }))) as typeof got;
  } catch (e) {
    throw unavailable(cfg.base, (e as Error).message);
  }
  if (!got.r.ok) return storeError(got.r, cfg.base);
  return verifyManifest(cfg.trust, got.body);
}

export async function entitlement(cfg: StoreCfg, f: FetchFn, l: LicenseInfo, nowSec: number): Promise<{ ent: Entitlement; manifest?: Manifest }> {
  try {
    const cur = await currentLicense(cfg, f, l, nowSec);
    return { ent: { state: "valid" }, manifest: await fetchManifest(cfg, f, cur) };
  } catch (e) {
    const m = (e as Error).message;
    return { ent: { state: e instanceof StoreRefusal ? e.state : "unavailable", message: m } };
  }
}

/**
 * Streams the bundle to `dest`, refusing at once if it runs past the signed size. The store may redirect (to a presigned link):
 * each hop must be https (test mode: loopback) and carries no license. Only the wait for headers has a deadline; the body has a
 * stall timer, so a download of any length works while bytes keep coming. `version` ties the download to the manifest verified.
 */
export async function downloadBundle(cfg: StoreCfg, f: FetchFn, l: LicenseInfo, platform: PlatformId, entry: BundleEntry, dest: string, version: string, onProgress?: (done: number, total: number) => void): Promise<string> {
  const t = timing(cfg);
  const url = `${cfg.base}/api/engine/download?platform=${encodeURIComponent(platform)}&version=${encodeURIComponent(version)}`;
  const reach = (e: unknown): never => {
    throw unavailable(cfg.base, (e as Error).message);
  };
  let r = (await request(f, url, { headers: auth(l), redirect: "manual" }, t.headersMs).catch(reach)) as Response;
  let hops = 0;
  while (r.status >= 300 && r.status < 400) {
    if (++hops > 3) throw new Refused("REFUSED: too many redirects from the store. Nothing was installed.");
    let u: URL;
    try {
      u = new URL(r.headers.get("location") ?? "", cfg.base);
    } catch {
      throw new Refused("The store sent a bad redirect. Nothing was installed.");
    }
    const okScheme = u.protocol === "https:" || (cfg.testMode && u.protocol === "http:" && LOOPBACK.test(u.hostname));
    if (!okScheme || u.username || u.password) throw new Refused("REFUSED: the store redirected the download somewhere that isn't https. Nothing was installed.");
    r = (await request(f, u.toString(), { redirect: "manual" }, t.headersMs).catch(reach)) as Response;
  }
  if (!r.ok || !r.body) {
    if (hops > 0) throw new Refused(`REFUSED: the download link was refused (${r.status}; presigned links last a minute: try again). Nothing was installed.`);
    if (r.status === 409) throw new Refused("The store's release changed while this ran: run it again. Nothing was installed.");
    return storeError(r, cfg.base);
  }
  const hash = crypto.createHash("sha256");
  let n = 0;
  const out = fs.createWriteStream(dest, { mode: 0o600 });
  const body = Readable.fromWeb(r.body as any);
  let stalled: NodeJS.Timeout | undefined;
  const arm = () => {
    clearTimeout(stalled);
    stalled = setTimeout(() => body.destroy(new Error("the download stalled")), t.stallMs);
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

/** SetupRun as update.ts's Exec. */
const toExec = (run: SetupRun): Exec => async (cmd, args, o) => {
  const r = await run(cmd, args, { timeoutMs: o?.timeoutMs ?? 120_000, ...(o?.env ? { env: o.env as Record<string, string | undefined> } : {}) });
  return { code: r.ok ? 0 : (r.code ?? 1), out: r.out, err: r.err };
};

/** The executable's own platform signature, when the manifest says it has one: update.ts's checks (Developer ID and notarization; Authenticode by Drycraf). Throws Refused. */
export async function checkPlatformSignature(o: { entry: BundleEntry; exe: string; app?: string; platform: PlatformId; trust: Trust; run: SetupRun; env: NodeJS.ProcessEnv }): Promise<void> {
  const need = o.trust.requirePlatformSignature && !o.platform.startsWith("linux");
  const sig = o.entry.platformSignature;
  if (need && sig === "none") throw new Refused(`REFUSED: this ${o.platform} build carries no platform signature (Developer ID or Authenticode). Nothing was installed.`);
  if (sig === "developer-id" && !o.platform.startsWith("osx")) throw new Refused("REFUSED: the manifest names a Developer ID signature for a non-Mac build. Nothing was installed.");
  if (sig === "authenticode" && o.platform !== "win-x64") throw new Refused("REFUSED: the manifest names an Authenticode signature for a non-Windows build. Nothing was installed.");
  if (sig === "none") return;
  // A Mac app bundle is checked whole (deep, with Gatekeeper's verdict on its stapled ticket); a bare file by itself.
  await platformCheck(o.trust, sig === "developer-id" ? "darwin" : "win32", toExec(o.run), o.env)(o.app ?? o.exe, o.app ? "app" : "binary");
}

// ---------- where it lives ----------

export interface Layout {
  root: string; // <glassgames>/engine
  versions: string;
  bin: string; // stable symlink folder (unix)
  current: string; // current.json
  lock: string;
  userBin: string; // ~/.local/bin
  seen: string; // the freshness high-water mark: beside the engine folder, so remove doesn't forget it
}
export function layout(env: NodeJS.ProcessEnv, home: string): Layout {
  const root = path.join(path.dirname(toolsRoot(env, home)), "engine");
  return { root, versions: path.join(root, "versions"), bin: path.join(root, "bin"), current: path.join(root, "current.json"), lock: path.join(root, "lock"), userBin: path.join(home, ".local", "bin"), seen: path.join(path.dirname(root), "engine-seen.json") };
}

export function readSeen(l: Layout): Seen | undefined {
  try {
    const j = JSON.parse(fs.readFileSync(l.seen, "utf8"));
    return Number.isInteger(j?.issuedAt) && typeof j.version === "string" && typeof j.minVersion === "string" && VERSION.test(j.version) && VERSION.test(j.minVersion) ? (j as Seen) : undefined;
  } catch {
    return undefined;
  }
}

/** The manifest, checked for freshness against the mark kept on this computer, and the mark advanced. */
export function noteFresh(l: Layout, m: Manifest, nowSec: number): void {
  const mark = checkFresh(m, readSeen(l), nowSec);
  fs.mkdirSync(path.dirname(l.seen), { recursive: true, mode: 0o700 });
  const tmp = `${l.seen}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(mark), { mode: 0o600 });
  fs.renameSync(tmp, l.seen);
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
  /** C# games: whether `ggengine setup` made the engine's NuGet packages restorable here (a warning when not, never a failed install). */
  dotnet?: DotnetSetup;
}
export interface DotnetSetup {
  ok: boolean;
  feed?: string;
  changed?: boolean;
  message: string;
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
    noteFresh(l, manifest, nowSec);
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
        const res: Result = { ok: true, action: "current", version: cur.version, path: cur.exe, message: `The engine ${cur.version} is installed${cmp < 0 ? ` (the store's is ${manifest.version}; ggd never goes backward)` : " and up to date"}.` };
        res.dotnet = await dotnetSetup(e, l, cur.exe, false);
        return res;
      }
      if (o.update && !cur) return { ok: false, action: "refused", message: "The engine isn't installed. Run: ggd engine install" } satisfies Result;
      say2(e, `${cur ? "Update" : "Install"} the GlassGames Engine ${manifest.version} (${sizeText(entry.size)}, ${platform}) into ${l.root}, and put ggengine on your PATH.`);
      if (!(await confirm(e, o.yes, "Go ahead?"))) {
        return { ok: false, action: "declined", version: manifest.version, message: "Not installed: it needs a yes (ggd engine install --yes, or the button in the app)." } satisfies Result;
      }
      fs.mkdirSync(l.versions, { recursive: true, mode: 0o700 });
      // Staging folders an interrupted run left behind: this run holds the lock, so none is in use.
      for (const d of fs.readdirSync(l.root)) if (d.startsWith(".stage-")) fs.rmSync(path.join(l.root, d), { recursive: true, force: true });
      const stage = fs.mkdtempSync(path.join(l.root, ".stage-"));
      try {
        const archive = path.join(stage, entry.file);
        let last = -1;
        await downloadBundle(o.cfg, e.fetch, lic, platform, entry, archive, manifest.version, (d, t) => {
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
        await checkPlatformSignature({ entry, exe, ...(entry.app ? { app: path.join(into, entry.app) } : {}), platform, trust: o.cfg.trust, run: e.run, env: e.env });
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
        res.dotnet = await dotnetSetup(e, l, installedExe, false);
        say2(e, res.dotnet.message);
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

// ---------- C# games: the engine's NuGet packages ----------

/**
 * Runs the engine's own `ggengine setup` (or `setup --remove`): it copies the bundle's nupkgs into `<root>/nuget` and registers that
 * folder as the user-level NuGet source `glassgames-engine`, so a C# game's plain PackageReference restores on any machine with the
 * engine installed. The root is passed explicitly because `layout()` follows GLASSGAMES_TOOLS_HOME and the engine reads only
 * GLASSGAMES_ENGINE_HOME. Its answer is one JSON line; a failure is a warning in the result, never a failed install.
 */
export async function dotnetSetup(e: EngineEnv, l: Layout, exe: string, remove: boolean): Promise<DotnetSetup> {
  // Never fails the install: even a runner that throws becomes a warning.
  let r: Awaited<ReturnType<SetupRun>>;
  try {
    r = await e.run(exe, ["setup", ...(remove ? ["--remove"] : []), "--json"], { timeoutMs: 60_000, env: { GLASSGAMES_ENGINE_HOME: l.root } });
  } catch (err) {
    r = { ok: false, out: "", err: (err as Error).message };
  }
  const line = r.out.split(/\r?\n/).reverse().find((x) => x.trim().startsWith("{"));
  let a: { ok?: unknown; feed?: unknown; changed?: unknown; message?: unknown; code?: unknown } | undefined;
  try {
    a = line ? JSON.parse(line) : undefined;
  } catch {}
  // What the engine printed reaches a terminal and the apps: one line, no control characters, capped.
  const short = (t: string) => (t.trim().split("\n")[0] ?? "").replace(/[\x00-\x1f\x7f-\x9f]/g, "").slice(0, 200);
  if (a && a.ok === true && r.ok) {
    const feed = typeof a.feed === "string" && a.feed.length <= 1024 ? short(a.feed) : undefined;
    return { ok: true, ...(feed ? { feed } : {}), changed: a.changed === true, message: remove ? "Removed the engine's NuGet source (glassgames-engine)." : `C# games can reference the GlassGames.Engine package${feed ? `: it is in ${feed}` : ""}.` };
  }
  const why = a?.code === "unknown_command" ? "this engine version has no setup command" : a && typeof a.message === "string" ? short(a.message) : r.timedOut ? "it timed out" : short(r.err) || "no answer";
  if (a?.code === "unknown_command") return { ok: false, message: remove ? "This engine version has no NuGet source to remove." : "This engine version ships no NuGet packages; C# games need engine 0.2.0 or later (ggd engine update)." };
  return { ok: false, message: remove ? `The engine's NuGet source wasn't removed (${why}). Remove it with: dotnet nuget remove source glassgames-engine` : `C# games can't restore the engine's package yet (${why}). Run: ggengine setup` };
}

// ---------- PATH ----------

/**
 * The user PATH with `dir` added (when given) and every entry of ours (equal to `dir`, or under `prefix`) taken out first. The other
 * entries are kept exactly as written, `%VAR%` references included: the value is edited unexpanded.
 */
export function editPathValue(current: string, dir: string | null, prefix: string): string {
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  const parts = current.split(";").filter((x) => x.length > 0 && !(dir && same(x, dir)) && !x.toLowerCase().startsWith(prefix.toLowerCase()));
  if (dir) parts.push(dir);
  return parts.join(";");
}

const REG_READ =
  "$k = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment'); $v = $null; $kind = 'ExpandString'; " +
  "if ($k) { $v = $k.GetValue('Path', $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames); if ($null -ne $v) { $kind = $k.GetValueKind('Path').ToString() } }; " +
  "[pscustomobject]@{ value = [string]$v; kind = $kind } | ConvertTo-Json -Compress";
const REG_WRITE =
  "$k = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment'); $kind = [Microsoft.Win32.RegistryValueKind]$env:GG_PATH_KIND; $k.SetValue('Path', $env:GG_PATH_VALUE, $kind); " +
  "Add-Type -Namespace GG -Name Bcast -MemberDefinition '[DllImport(\"user32.dll\", SetLastError=true, CharSet=CharSet.Auto)] public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, UIntPtr wParam, string lParam, uint fuFlags, uint uTimeout, out UIntPtr lpdwResult);'; " +
  "$r = [UIntPtr]::Zero; [void][GG.Bcast]::SendMessageTimeout([IntPtr]0xffff, 0x1A, [UIntPtr]::Zero, 'Environment', 2, 5000, [ref]$r)";

/** Reads HKCU\Environment\Path unexpanded, edits it, writes it back with the same registry type, and broadcasts WM_SETTINGCHANGE. */
export async function updateWindowsPath(e: EngineEnv, dir: string | null, prefix: string): Promise<boolean> {
  const ps = powershellExe(e.env);
  const read = await e.run(ps, ["-NoProfile", "-NonInteractive", "-Command", REG_READ], { timeoutMs: 30_000 });
  let cur: { value?: unknown; kind?: unknown };
  try {
    cur = JSON.parse(read.out.trim().split(/\r?\n/).at(-1) ?? "");
  } catch {
    return false;
  }
  if (!read.ok || typeof cur.value !== "string") return false;
  const kind = cur.kind === "String" ? "String" : "ExpandString"; // an unexpanded entry needs ExpandString; never widen a plain String to it unless it is new
  const next = editPathValue(cur.value, dir, prefix);
  if (next === cur.value) return true;
  const w = await e.run(ps, ["-NoProfile", "-NonInteractive", "-Command", REG_WRITE], { timeoutMs: 30_000, env: { GG_PATH_VALUE: next, GG_PATH_KIND: kind } });
  return w.ok;
}

/** Makes `ggengine` run from a terminal: a symlink in ~/.local/bin on Mac and Linux, the user PATH on Windows. Returns notes for the person. */
export async function putOnPath(e: EngineEnv, l: Layout, exe: string): Promise<string[]> {
  const notes: string[] = [];
  if (e.platform === "win32") {
    const ok = await updateWindowsPath(e, path.dirname(exe), l.versions + path.sep);
    notes.push(ok ? "Added the engine to your user PATH (open a new terminal to use `ggengine`)." : "Couldn't update your PATH; run ggengine by its full path.");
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
  // Only an entry ggd itself made (recorded in current.json) is replaced; one the person made is theirs, and `add` says so if it exists.
  if (c.mcp) await e.run(claude, ["mcp", "remove", "--scope", "user", "ggengine"], { timeoutMs: 30_000 });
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
  /** From the license's payload, unverified, for display only (the store decides what it entitles). */
  purchase?: string;
  plan?: string;
  issuedAt?: number;
  expires?: number;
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
  Object.assign(s, licenseDetails(lic));
  const { ent, manifest } = await entitlement(o.cfg, e.fetch, lic, Math.floor(e.now() / 1000));
  s.license = ent.state;
  if ("message" in ent) s.message = ent.message;
  if (manifest) {
    try {
      noteFresh(l, manifest, Math.floor(e.now() / 1000));
    } catch (err) {
      s.license = "unavailable";
      s.message = (err as Error).message;
      return s;
    }
    s.latest = manifest.version;
    s.updateAvailable = !!cur && compareVersions(manifest.version, cur.version) === 1;
  }
  return s;
}

export async function removeEngine(e: EngineEnv, yes: boolean): Promise<Result> {
  const l = layout(e.env, e.home);
  const cur = readCurrent(l);
  if (!cur) return { ok: true, action: "current", message: "The engine isn't installed." };
  say2(e, `Remove the GlassGames Engine's files in ${l.root}, its ggengine link${cur?.mcp ? " and its MCP registration" : ""}.`);
  if (!(await confirm(e, yes, "Go ahead?"))) return { ok: false, action: "declined", message: "Not removed: it needs a yes (ggd engine remove --yes)." };
  return withLock(l.lock, async () => {
    // The NuGet source first: setup needs the engine binary, and a source left pointing at a deleted folder breaks every restore.
    // Its feed folder stays when that fails, so restores keep working until the source is removed by hand.
    let dotnet: DotnetSetup | undefined;
    if (fs.existsSync(path.join(l.root, "nuget"))) {
      dotnet = e.exists(cur.exe)
        ? await dotnetSetup(e, l, cur.exe, true)
        : { ok: false, message: "The engine's NuGet source wasn't removed (the engine binary is missing). Remove it with: dotnet nuget remove source glassgames-engine" };
      say2(e, dotnet.message);
    }
    if (cur?.mcp) {
      const claude = findDep("claude", { platform: e.platform, arch: e.arch, home: e.home, env: e.env, exists: e.exists });
      if (claude) await e.run(claude, ["mcp", "remove", "--scope", "user", "ggengine"], { timeoutMs: 30_000 });
    }
    if (e.platform === "win32") {
      await updateWindowsPath(e, null, l.versions + path.sep);
    } else {
      const link = path.join(l.userBin, "ggengine");
      const st = fs.lstatSync(link, { throwIfNoEntry: false });
      if (st?.isSymbolicLink() && fs.readlinkSync(link) === path.join(l.bin, "ggengine")) fs.rmSync(link);
    }
    // Only the game engine's own entries. The folder is shared with the studio's container runtime (vm/, docker-config/), which
    // must survive. The lock is held by this run and goes when it ends.
    for (const d of fs.readdirSync(l.root)) if (d === "versions" || d === "bin" || d === "current.json" || d.startsWith("current.json.") || d.startsWith(".stage-")) fs.rmSync(path.join(l.root, d), { recursive: true, force: true });
    // The apps show only the message: a source left behind must be said there, or nobody sees how to remove it.
    const message = dotnet && !dotnet.ok ? `The engine was removed. ${dotnet.message}` : "The engine was removed.";
    return { ok: true, action: "installed", message, ...(dotnet ? { dotnet } : {}) } satisfies Result;
  }, { waitMs: 120_000 }).finally(() => {
    // The folder goes only if nothing else lives in it.
    try {
      fs.rmdirSync(l.root);
    } catch {}
  });
}

// ---------- unlock: save a pasted license ----------

/** Saves a license the store accepts where the apps keep theirs. Nothing is saved for an expired, invalid or unchecked one. The key is never in a message. */
export async function unlockLicense(e: EngineEnv, o: { cfg: StoreCfg; licenseFile?: string }): Promise<{ ok: boolean; action: "unlocked" | "refused"; kind?: LicenseKind; /** false when the same key was already saved here (never the key itself). */ changed?: boolean; message: string }> {
  let lic: LicenseInfo;
  try {
    if (o.licenseFile === undefined) throw new Refused("Give the license with --license-file FILE (or - to read it from stdin).");
    lic = await findLicense({ licenseFile: o.licenseFile, stdin: e.stdin, platform: e.platform, home: e.home, env: e.env, nowSec: Math.floor(e.now() / 1000) });
  } catch (err) {
    return { ok: false, action: "refused", message: (err as Error).message.replace(/ Nothing was installed\.$/, " Nothing was saved.") };
  }
  // An expired membership is refreshed first, and the refreshed text is what is saved.
  lic = await currentLicense(o.cfg, e.fetch, lic, Math.floor(e.now() / 1000));
  const { ent } = await entitlement(o.cfg, e.fetch, lic, Math.floor(e.now() / 1000));
  if (ent.state !== "valid") return { ok: false, action: "refused", kind: lic.kind, message: ent.message.replace(/ Nothing was installed\.$/, "") + " Nothing was saved." };
  const file = savedLicenseFiles(e.platform, e.home, e.env).find((c) => c.kind === lic.kind)!.file;
  let changed = true;
  try {
    changed = fs.readFileSync(file, "utf8").trim() !== lic.text;
  } catch {}
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(tmp, lic.text + "\n", { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    return { ok: false, action: "refused", kind: lic.kind, message: `Couldn't save the license (${(err as NodeJS.ErrnoException).code ?? "error"}).` };
  }
  return { ok: true, action: "unlocked", kind: lic.kind, changed, message: lic.kind === "membership" ? "GlassGames Member unlocked." : "GlassGames Engine unlocked." };
}

/** Removes a saved license of one kind from where the apps keep it (the engine, if installed, stays). */
export function forgetLicense(e: EngineEnv, kind: string | undefined): { ok: boolean; action: "forgot" | "refused"; message: string } {
  const c = savedLicenseFiles(e.platform, e.home, e.env).find((x) => x.kind === kind);
  if (!c) return { ok: false, action: "refused", message: "Say which: --kind engine or --kind membership." };
  fs.rmSync(c.file, { force: true });
  return { ok: true, action: "forgot", message: kind === "membership" ? "The membership was removed from this computer." : "The license was removed from this computer." };
}
