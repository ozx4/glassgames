import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { realSetupRun, type SetupRun } from "../src/setup_run.ts";
import {
  PRODUCTION, PRODUCTION_STORE, RELEASE_KEY_PEM, checkFresh, checkListing, compareVersions, dotnetSetup, downloadBundle, editPathValue, engineStatus, installEngine, layout, platformId, readCurrent, readSeen,
  registerCommand, removeEngine, forgetLicense, signerMatches, storeConfig, unlockLicense, verifyManifest, type EngineEnv, type StoreCfg, type Trust,
} from "../src/engine_install.ts";

// A fake store: the manifest endpoint and the download endpoint, authorized by license; everything signed with a test P-256 key.
const KEY = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const PUB = KEY.publicKey.export({ type: "spki", format: "pem" }) as string;
const TEST_TRUST: Trust = { ...PRODUCTION, keyPem: PUB, requirePlatformSignature: false };
const CFG: StoreCfg = { base: "http://127.0.0.1:9", trust: TEST_TRUST, testMode: true };
const sign = (text: string, key = KEY.privateKey) => crypto.sign("sha256", Buffer.from(text), key).toString("base64");
const b64u = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
const GOOD = "gge1." + b64u({ v: 1, product: "glassgames-engine" }) + ".c2ln";
const MEMBER = (exp: number) => "ggm1." + b64u({ v: 1, product: "glassgames-membership", exp }) + ".c2ln";
const NOW_SEC = 1_790_000_000;
const sha = (b: Buffer) => crypto.createHash("sha256").update(b).digest("hex");

function tmp(prefix = "ggeng-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** A tar.gz holding a fake ggengine (a script that prints help with `version`), made by the system tar. */
function bundle(version: string, extra?: (dir: string) => void, asApp = false): Buffer {
  const d = tmp("ggbundle-");
  const exeDir = asApp ? path.join(d, "ggengine.app", "Contents", "MacOS") : d;
  fs.mkdirSync(exeDir, { recursive: true });
  fs.writeFileSync(path.join(exeDir, "ggengine"), `#!/bin/sh\nif [ "$1" = help ]; then echo '{"type":"help","name":"ggengine","version":"${version}"}'; exit 0; fi\nif [ "$1" = mcp ]; then echo mcp-ok; fi\n`, { mode: 0o755 });
  fs.mkdirSync(path.join(d, "pack"));
  fs.writeFileSync(path.join(d, "pack", "cards.jsonl"), "{}\n");
  extra?.(d);
  const out = path.join(tmp("ggtar-"), "b.tar.gz");
  execFileSync("tar", ["--format", "ustar", "--no-xattrs", "-czf", out, "-C", d, ...fs.readdirSync(d).sort()], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
  return fs.readFileSync(out);
}

interface Fx {
  e: EngineEnv;
  home: string;
  log: { url: string; auth?: string; body?: unknown; redirect?: string }[];
  runs: { cmd: string; args: string[] }[];
  say: string[];
  set: (o: Partial<Server>) => void;
}
interface Server {
  version: string;
  bytes: Buffer;
  manifestText?: string;
  signature?: string;
  entrySig: "none" | "developer-id" | "authenticode";
  status?: number; // answer every request with this status
  badHash?: boolean;
  redirectTo?: string;
  expiredMembership?: boolean;
  omitPlatform?: boolean;
  app?: boolean;
  issuedAt?: number;
  minVersion?: string;
  /** The body arrives in pieces, this many ms apart (a long download that keeps making progress). */
  dripMs?: number;
  /** After this many bytes the body stops (a stall). */
  stallAfter?: number;
  dlStatus?: number;
  redirectStatus?: number;
  dlStatusAfterRedirect?: number;
}

/** The bundle as a body: whole, or dripped in 4 pieces `dripMs` apart, or cut off to stall. */
function body(srv: Server, signal?: AbortSignal | null): Response {
  if (!srv.dripMs && srv.stallAfter === undefined) return new Response(new Uint8Array(srv.bytes));
  const b = srv.bytes;
  const cut = srv.stallAfter ?? b.length;
  const pieces = 4;
  let i = 0;
  const rs = new ReadableStream({
    start(c) {
      // like a real fetch, an aborted signal errors the body too
      signal?.addEventListener("abort", () => { try { c.error(signal.reason); } catch {} });
    },
    async pull(c) {
      if (srv.stallAfter !== undefined && i === pieces) return new Promise(() => {}); // never sends more
      if (i >= pieces) return c.close();
      if (srv.dripMs) await new Promise((r) => setTimeout(r, srv.dripMs));
      const from = Math.floor((b.length * i) / pieces);
      const to = Math.min(Math.floor((b.length * (i + 1)) / pieces), cut);
      c.enqueue(b.subarray(from, to));
      i++;
    },
  });
  return new Response(rs);
}

function fixture(over: Partial<Server> = {}, platform: NodeJS.Platform = "linux", arch = "x64", yes = true): Fx {
  const home = tmp("gghome-");
  const srv: Server = { version: "0.1.0", bytes: bundle("0.1.0"), entrySig: "none", ...over };
  const log: Fx["log"] = [];
  const runs: Fx["runs"] = [];
  const say: string[] = [];
  const f = async (url: string, init?: RequestInit): Promise<Response> => {
    const u = new URL(url);
    const auth = (init?.headers as Record<string, string> | undefined)?.Authorization;
    log.push({ url, auth, body: init?.body, redirect: init?.redirect });
    const json = (s: number, b: unknown) => new Response(JSON.stringify(b), { status: s });
    if (srv.status) return json(srv.status, { error: srv.status === 403 ? "license expired" : "forced" });
    if (u.pathname === "/api/membership/refresh") return json(402, {});
    if (u.hostname === "cdn.example.com") return srv.dlStatusAfterRedirect ? new Response("denied", { status: srv.dlStatusAfterRedirect }) : body(srv, init?.signal);
    if (!auth?.startsWith("License gg")) return json(401, { error: "invalid" });
    if (auth.startsWith("License ggm1.") && srv.expiredMembership) return json(403, { error: "license expired" });
    if (u.pathname === "/api/engine/manifest") {
      const pid = platformId(platform, arch);
      const plat = srv.omitPlatform ? {} : { [pid]: { file: `ggengine-${srv.version}-${pid}.tar.gz`, size: srv.bytes.length, sha256: srv.badHash ? "0".repeat(64) : sha(srv.bytes), exe: srv.app ? "ggengine.app/Contents/MacOS/ggengine" : "ggengine", ...(srv.app ? { app: "ggengine.app" } : {}), platformSignature: srv.entrySig } };
      const text = srv.manifestText ?? JSON.stringify({ v: 1, product: "glassgames-engine", version: srv.version, issuedAt: srv.issuedAt ?? NOW_SEC - 100, minVersion: srv.minVersion ?? "0.1.0", platforms: plat });
      return json(200, { manifest: text, signature: srv.signature ?? sign(srv.manifestText ?? text) });
    }
    if (u.pathname === "/api/engine/download") {
      if (srv.redirectTo) return new Response(null, { status: srv.redirectStatus ?? 302, headers: { Location: srv.redirectTo } });
      if (srv.dlStatus) return new Response("{}", { status: srv.dlStatus });
      return body(srv, init?.signal);
    }
    return json(404, {});
  };
  const run: SetupRun = async (cmd, args, o) => {
    runs.push({ cmd, args });
    if (cmd === "claude") return { ok: true, out: "", err: "" };
    return realSetupRun(cmd, args, o);
  };
  const e: EngineEnv = {
    platform, arch, home, env: { PATH: `/usr/bin:/bin:${path.join(home, ".local", "bin")}`, HOME: home }, fetch: f, run, out: (l) => say.push(l), tty: false,
    now: () => 1_790_000_000_000, exists: fs.existsSync,
  };
  void yes;
  return { e, home, log, runs, say, set: (o) => Object.assign(srv, o) };
}

function saveLicense(fx: Fx, text = GOOD, name = "engine-license"): void {
  const dir = path.join(fx.home, ".config", "glassgames");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), text);
}
const opts = (more: object = {}) => ({ cfg: CFG, yes: true, mcp: false, ...more });
const FAST: StoreCfg = { ...CFG, timing: { headersMs: 400, stallMs: 300 } };
const installedAnything = (fx: Fx) => fs.existsSync(layout(fx.e.env, fx.home).versions) && fs.readdirSync(layout(fx.e.env, fx.home).versions).length > 0;

test("installs for a saved engine license: verified, on PATH, runnable", async () => {
  const fx = fixture();
  saveLicense(fx);
  const r = await installEngine(fx.e, opts());
  assert.equal(r.ok, true, r.message);
  assert.equal(r.action, "installed");
  const l = layout(fx.e.env, fx.home);
  const cur = readCurrent(l)!;
  assert.equal(cur.version, "0.1.0");
  assert.ok(fs.existsSync(path.join(path.dirname(cur.exe), "pack", "cards.jsonl")));
  const viaPath = path.join(fx.home, ".local", "bin", "ggengine");
  assert.equal(JSON.parse(execFileSync(viaPath, ["help"], { encoding: "utf8" })).version, "0.1.0");
  // the license went in a header only: never in a URL or an argument
  for (const q of fx.log) assert.ok(!q.url.includes("gge1"));
  for (const c of fx.runs) assert.ok(!c.args.join(" ").includes("gge1."));
  assert.ok(fx.log.some((q) => q.auth === `License ${GOOD}`));
  assert.ok(!fx.say.join("\n").includes(GOOD));
  assert.equal(fs.readdirSync(l.root).filter((n) => n.startsWith(".stage-")).length, 0);
});

test("nothing downloads without a yes", async () => {
  const fx = fixture();
  saveLicense(fx);
  const r = await installEngine(fx.e, opts({ yes: false }));
  assert.equal(r.action, "declined");
  assert.equal(r.ok, false);
  assert.ok(!fx.log.some((q) => q.url.includes("/download")));
  assert.equal(installedAnything(fx), false);
});

test("a terminal's yes counts as consent", async () => {
  const fx = fixture();
  saveLicense(fx);
  fx.e.tty = true;
  fx.e.ask = async () => "y";
  assert.equal((await installEngine(fx.e, opts({ yes: false }))).ok, true);
});

test("a tampered manifest is refused, and so is one signed by another key", async () => {
  const fx = fixture({ manifestText: "x" });
  saveLicense(fx);
  const text = JSON.stringify({ v: 1, product: "glassgames-engine", version: "0.1.0", platforms: {} });
  fx.set({ manifestText: text, signature: sign(text + " ") });
  assert.match((await installEngine(fx.e, opts())).message, /signature doesn't verify/);
  const other = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  fx.set({ manifestText: text, signature: sign(text, other.privateKey) });
  assert.match((await installEngine(fx.e, opts())).message, /signature doesn't verify/);
  assert.equal(installedAnything(fx), false);
  assert.ok(!fx.log.some((q) => q.url.includes("/download")));
});

test("the production key refuses a manifest the test key signed", () => {
  const text = JSON.stringify({ v: 1, product: "glassgames-engine", version: "0.1.0", platforms: {} });
  assert.throws(() => verifyManifest(PRODUCTION, { manifest: text, signature: sign(text) }), /signature/);
  assert.equal(PRODUCTION.keyPem, RELEASE_KEY_PEM);
  assert.equal(fs.readFileSync(new URL("../packaging/glassgames-release.pub", import.meta.url), "utf8"), RELEASE_KEY_PEM);
});

test("a bundle whose hash differs from the signed manifest is refused and leaves nothing", async () => {
  const fx = fixture({ badHash: true });
  saveLicense(fx);
  const r = await installEngine(fx.e, opts());
  assert.match(r.message, /SHA-256 doesn't match/);
  assert.equal(installedAnything(fx), false);
  assert.equal(readCurrent(layout(fx.e.env, fx.home)), undefined);
});

test("a download larger than the signed size is refused", async () => {
  const fx = fixture();
  saveLicense(fx);
  const real = fx.e.fetch;
  fx.e.fetch = async (u, i) => (u.includes("/download") ? new Response(new Uint8Array(Buffer.concat([bundle("0.1.0"), Buffer.alloc(5000)]))) : real(u, i));
  const r = await installEngine(fx.e, opts());
  assert.equal(r.ok, false);
  assert.match(r.message, /larger than|bytes/);
});

test("an invalid, expired or unknown license is refused", async () => {
  const fx = fixture();
  saveLicense(fx);
  fx.set({ status: 401 });
  assert.match((await installEngine(fx.e, opts())).message, /doesn't accept this license/);
  fx.set({ status: 403 });
  assert.match((await installEngine(fx.e, opts())).message, /expired/);
  fx.set({ status: undefined, expiredMembership: true });
  saveLicense(fx, MEMBER(1_000), "membership-license");
  fs.rmSync(path.join(fx.home, ".config", "glassgames", "engine-license"));
  const r = await installEngine(fx.e, opts());
  assert.match(r.message, /expired/);
  assert.equal(installedAnything(fx), false);
  const none = fixture();
  assert.match((await installEngine(none.e, opts())).message, /No GlassGames license found/);
  assert.match((await installEngine(none.e, opts({ licenseFile: "/nonexistent/x" }))).message, /Can't read/);
  const junk = path.join(tmp(), "j");
  fs.writeFileSync(junk, "hello");
  assert.match((await installEngine(none.e, opts({ licenseFile: junk }))).message, /isn't a GlassGames license/);
});

test("a wrong platform: no build in the manifest, or an OS the engine doesn't support", async () => {
  const fx = fixture({ omitPlatform: true });
  saveLicense(fx);
  assert.match((await installEngine(fx.e, opts())).message, /no engine build for linux-x64/);
  assert.throws(() => platformId("freebsd", "x64"), /no build/);
  assert.throws(() => platformId("win32", "arm64"), /no build/);
  assert.equal(platformId("darwin", "arm64"), "osx-arm64");
});

test("archives with links or paths outside the folder are refused", async () => {
  const link = fixture({ bytes: bundle("0.1.0", (d) => fs.symlinkSync("/etc/passwd", path.join(d, "evil"))) });
  saveLicense(link);
  assert.match((await installEngine(link.e, opts())).message, /plain files/);
  assert.equal(installedAnything(link), false);
  assert.throws(() => checkListing(["-rw-r--r-- 0 a b 1 Dec 14 08:17 x"], ["../x"]), /outside/);
  assert.throws(() => checkListing(["-rw-r--r-- 0 a b 1 Dec 14 08:17 x"], ["/etc/x"]), /outside/);
  assert.throws(() => checkListing(["hrw-r--r-- 0 a b 1 Dec 14 08:17 x"], ["x"]), /plain files/);
  assert.doesNotThrow(() => checkListing(["drwxr-xr-x 0 a b 0 Dec 14 08:17 pack/", "-rw-r--r-- 0 a b 1 Dec 14 08:17 pack/x"], ["pack/", "pack/x"]));
});

test("an engine that doesn't report the manifest's version is refused", async () => {
  const fx = fixture({ bytes: bundle("9.9.9") });
  saveLicense(fx);
  assert.match((await installEngine(fx.e, opts())).message, /doesn't run, or doesn't report version/);
  assert.equal(installedAnything(fx), false);
});

test("production policy refuses a Mac or Windows build with no platform signature, before downloading", async () => {
  const fx = fixture({}, "darwin", "arm64");
  saveLicense(fx);
  fx.e.home = fx.home;
  fs.mkdirSync(path.join(fx.home, "Library", "Application Support", "GlassGames"), { recursive: true });
  fs.writeFileSync(path.join(fx.home, "Library", "Application Support", "GlassGames", "engine-license"), GOOD);
  const strict: StoreCfg = { ...CFG, trust: { ...TEST_TRUST, requirePlatformSignature: true } };
  const r = await installEngine(fx.e, opts({ cfg: strict }));
  assert.match(r.message, /no platform signature/);
  assert.ok(!fx.log.some((q) => q.url.includes("/download")));
});

test("a Developer ID build is checked with codesign against Drycraf's team", async () => {
  const fx = fixture({ entrySig: "developer-id" }, "darwin", "arm64");
  fs.mkdirSync(path.join(fx.home, "Library", "Application Support", "GlassGames"), { recursive: true });
  fs.writeFileSync(path.join(fx.home, "Library", "Application Support", "GlassGames", "engine-license"), GOOD);
  const base = fx.e.run;
  let failCodesign = true;
  fx.e.run = async (c, a, o) => (c === "/usr/bin/codesign" ? (fx.runs.push({ cmd: c, args: a }), { ok: !failCodesign, out: "", err: "" }) : base(c, a, o));
  const strict: StoreCfg = { ...CFG, trust: { ...TEST_TRUST, requirePlatformSignature: true } };
  assert.match((await installEngine(fx.e, opts({ cfg: strict }))).message, /codesign --verify fails/);
  assert.equal(installedAnything(fx), false);
  failCodesign = false;
  const r = await installEngine(fx.e, opts({ cfg: strict }));
  assert.equal(r.ok, true, r.message);
  const cs = fx.runs.filter((x) => x.cmd === "/usr/bin/codesign");
  assert.ok(cs.some((x) => x.args.some((a) => a.includes('"VL2TD4J8XF"') && a.includes("notarized"))));
});

test("update installs only a newer version; the same or an older one is left alone", async () => {
  const fx = fixture();
  saveLicense(fx);
  assert.equal((await installEngine(fx.e, opts())).action, "installed");
  assert.equal((await installEngine(fx.e, opts({ update: true }))).action, "current");
  fx.set({ version: "0.2.0", bytes: bundle("0.2.0") });
  const r = await installEngine(fx.e, opts({ update: true }));
  assert.equal(r.action, "updated", r.message);
  const l = layout(fx.e.env, fx.home);
  assert.equal(readCurrent(l)!.version, "0.2.0");
  assert.equal(JSON.parse(execFileSync(path.join(fx.home, ".local", "bin", "ggengine"), ["help"], { encoding: "utf8" })).version, "0.2.0");
  fx.set({ version: "0.1.5", bytes: bundle("0.1.5") });
  const back = await installEngine(fx.e, opts({ update: true }));
  assert.equal(back.action, "refused");
  assert.match(back.message, /older than 0\.2\.0/);
  assert.equal(readCurrent(l)!.version, "0.2.0");
  const none = fixture();
  saveLicense(none);
  assert.match((await installEngine(none.e, opts({ update: true }))).message, /isn't installed/);
});

test("the MCP server is registered only on its own yes, and a stale entry is replaced", async () => {
  const fx = fixture();
  saveLicense(fx);
  fs.mkdirSync(path.join(fx.home, ".local", "bin"), { recursive: true });
  fs.writeFileSync(path.join(fx.home, ".local", "bin", "claude"), "#!/bin/sh\n", { mode: 0o755 });
  const r = await installEngine(fx.e, opts({ mcp: false }));
  assert.equal(r.mcp, "not-asked");
  assert.ok(!fx.runs.some((x) => x.args.includes("add")));
  const reg = await registerCommand(fx.e, true);
  assert.equal(reg.mcp, "registered", reg.message);
  const add = fx.runs.find((x) => x.args[0] === "mcp" && x.args[1] === "add")!;
  assert.deepEqual(add.args.slice(0, 6), ["mcp", "add", "--scope", "user", "ggengine", "--"]);
  assert.ok(add.args[6].endsWith(path.join("engine", "bin", "ggengine")));
  assert.deepEqual(add.args.slice(7), ["mcp"]);
  assert.equal(readCurrent(layout(fx.e.env, fx.home))!.mcp?.agent, "claude");
  assert.equal((await registerCommand(fixture().e, true)).ok, false);
});

test("with no agent found, the config is printed and nothing is registered", async () => {
  const fx = fixture();
  saveLicense(fx);
  const r = await installEngine(fx.e, opts({ mcp: true }));
  assert.equal(r.ok, true);
  assert.equal(r.mcp, "no-agent");
  assert.equal((r.mcpConfig as any).mcpServers.ggengine.args[0], "mcp");
});

test("status: version, license state, and an available update", async () => {
  const fx = fixture();
  saveLicense(fx);
  assert.deepEqual({ ...(await engineStatus(fx.e, { cfg: CFG })), message: undefined }, { installed: false, mcp: false, license: "valid", licenseKind: "engine", latest: "0.1.0", updateAvailable: false, message: undefined });
  await installEngine(fx.e, opts());
  fx.set({ version: "0.2.0", bytes: bundle("0.2.0") });
  const s = await engineStatus(fx.e, { cfg: CFG });
  assert.equal(s.installed, true);
  assert.equal(s.version, "0.1.0");
  assert.equal(s.updateAvailable, true);
  fx.set({ status: 401 });
  assert.equal((await engineStatus(fx.e, { cfg: CFG })).license, "invalid");
  fx.set({ status: 403 });
  assert.equal((await engineStatus(fx.e, { cfg: CFG })).license, "expired");
  assert.equal((await engineStatus(fixture().e, { cfg: CFG })).license, "none");
});

test("remove takes the folder and ggd's own link, and not a file that isn't ours", async () => {
  const fx = fixture();
  saveLicense(fx);
  await installEngine(fx.e, opts());
  const l = layout(fx.e.env, fx.home);
  const link = path.join(l.userBin, "ggengine");
  assert.ok(fs.lstatSync(link).isSymbolicLink());
  assert.equal((await removeEngine(fx.e, false)).action, "declined");
  assert.ok(fs.existsSync(l.root));
  assert.equal((await removeEngine(fx.e, true)).ok, true);
  assert.equal(fs.existsSync(l.root), false);
  assert.equal(fs.existsSync(link), false);
  // a program that is not ours at that name is left in place, and install says so
  fs.mkdirSync(l.userBin, { recursive: true });
  fs.writeFileSync(link, "#!/bin/sh\n", { mode: 0o755 });
  await installEngine(fx.e, opts());
  assert.equal(fs.readFileSync(link, "utf8"), "#!/bin/sh\n");
  assert.ok(fx.say.some((s) => /isn't ours/.test(s)));
  await removeEngine(fx.e, true);
  assert.ok(fs.existsSync(link));
});

test("remove leaves the studio's container runtime (vm, docker-config) in the shared folder, and takes only the engine's own entries", async () => {
  const fx = fixture();
  saveLicense(fx);
  await installEngine(fx.e, opts());
  const l = layout(fx.e.env, fx.home);
  fs.mkdirSync(path.join(l.root, "vm", "colima"), { recursive: true });
  fs.writeFileSync(path.join(l.root, "vm", "colima", "disk.img"), "vm-data");
  fs.mkdirSync(path.join(l.root, "docker-config"), { recursive: true });
  fs.writeFileSync(path.join(l.root, "docker-config", "config.json"), "{}");
  fs.mkdirSync(path.join(l.root, ".stage-abc"));
  assert.equal((await removeEngine(fx.e, true)).ok, true);
  assert.equal(fs.readFileSync(path.join(l.root, "vm", "colima", "disk.img"), "utf8"), "vm-data");
  assert.equal(fs.readFileSync(path.join(l.root, "docker-config", "config.json"), "utf8"), "{}");
  for (const gone of ["versions", "bin", "current.json", ".stage-abc", "lock"]) assert.equal(fs.existsSync(path.join(l.root, gone)), false, gone);
  assert.equal(readCurrent(l), undefined);
});

test("a license file (and stdin with -) is used instead of the saved one", async () => {
  const fx = fixture();
  const f = path.join(tmp(), "lic");
  fs.writeFileSync(f, GOOD + "\n");
  assert.equal((await installEngine(fx.e, opts({ licenseFile: f }))).ok, true);
  const fx2 = fixture();
  fx2.e.stdin = async () => GOOD;
  assert.equal((await installEngine(fx2.e, opts({ licenseFile: "-" }))).ok, true);
});

test("an expired membership falls back to the engine license when both are saved", async () => {
  const fx = fixture();
  saveLicense(fx, MEMBER(1_000), "membership-license");
  saveLicense(fx, GOOD, "engine-license");
  await installEngine(fx.e, opts());
  assert.ok(fx.log.some((q) => q.auth === `License ${GOOD}`));
  assert.ok(!fx.log.some((q) => q.auth?.startsWith("License ggm1.")));
});

test("a redirect must be https (test mode: loopback); the license is not sent to it", async () => {
  const bad = fixture({ redirectTo: "http://cdn.example.com/x" });
  saveLicense(bad);
  assert.match((await installEngine(bad.e, opts())).message, /isn't https/);
  const ok = fixture({ redirectTo: "https://cdn.example.com/x" });
  saveLicense(ok);
  const r = await installEngine(ok.e, opts());
  assert.equal(r.ok, true, r.message);
  const hop = ok.log.find((q) => q.url.startsWith("https://cdn.example.com"))!;
  assert.equal(hop.auth, undefined);
});

test("the store setting: production by default; a test store only when loopback and with a key", () => {
  const say: string[] = [];
  assert.equal(storeConfig({}, undefined, (l) => say.push(l)).base, PRODUCTION_STORE);
  assert.equal(storeConfig({}, undefined, () => {}).trust, PRODUCTION);
  // a local store alone: only the address changes; the release key and the platform-signature policy stay
  const local = storeConfig({ GGD_ENGINE_STORE: "http://127.0.0.1:8795" }, undefined, (l) => say.push(l));
  assert.equal(local.base, "http://127.0.0.1:8795");
  assert.equal(local.trust, PRODUCTION);
  assert.equal(local.testMode, false);
  assert.throws(() => storeConfig({}, "k.pem", () => {}, () => PUB), /goes with GGD_ENGINE_STORE/);
  assert.throws(() => storeConfig({ GGD_ENGINE_STORE: "https://evil.example" }, undefined, () => {}), /plain http/);
  assert.throws(() => storeConfig({ GGD_ENGINE_STORE: "http://evil.example" }, undefined, () => {}), /plain http/);
  for (const bad of ["https://evil.example", "http://evil.example", "http://127.0.0.1.evil.example", "http://user@127.0.0.1:1", "http://127.0.0.1:1/path", "ftp://127.0.0.1"]) {
    assert.throws(() => storeConfig({ GGD_ENGINE_STORE: bad }, "k.pem", () => {}, () => PUB), /plain http|isn.t a URL/, bad);
  }
  const c = storeConfig({ GGD_ENGINE_STORE: "http://127.0.0.1:8801" }, "k.pem", (l) => say.push(l), () => PUB);
  assert.equal(c.base, "http://127.0.0.1:8801");
  assert.equal(c.testMode, true);
  assert.match(say.join("\n"), /TEST MODE/);
});

test("version order and signer names", () => {
  assert.equal(compareVersions("0.2.0", "0.1.9"), 1);
  assert.equal(compareVersions("1.0.0", "1.0.0-rc.1"), 1);
  assert.equal(compareVersions("1.0.0", "1.0.0"), 0);
  assert.equal(compareVersions("x", "1.0.0"), undefined);
  assert.ok(signerMatches('CN="Drycraf Inc.", O="Drycraf Inc.", L=X, C=US', "Drycraf Inc."));
  assert.ok(!signerMatches('CN=Not Drycraf Inc., O=Evil', "Drycraf Inc."));
  assert.ok(!signerMatches('CN=Evil, O=Drycraf Inc.X', "Drycraf Inc."));
});

// ---------- the review's fixes ----------

test("a download longer than the headers deadline works while bytes keep coming (and a stalled one fails)", async () => {
  const fx = fixture({ dripMs: 200 }); // four pieces, 800 ms in all: longer than headersMs (400)
  saveLicense(fx);
  const t0 = Date.now();
  const r = await installEngine(fx.e, opts({ cfg: FAST }));
  assert.equal(r.ok, true, r.message);
  assert.ok(Date.now() - t0 > 700, "the download really took longer than the headers deadline");
  const stalled = fixture({ stallAfter: 1000 });
  saveLicense(stalled);
  const s = await installEngine(stalled.e, opts({ cfg: FAST }));
  assert.equal(s.ok, false);
  assert.match(s.message, /stalled/);
});

test("the headers deadline still applies: a store that never answers is given up on", async () => {
  const fx = fixture();
  saveLicense(fx);
  const real = fx.e.fetch;
  fx.e.fetch = (u, i) => (u.includes("/download") ? new Promise<Response>((_, rej) => i?.signal?.addEventListener("abort", () => rej(new Error("aborted")))) : real(u, i));
  const r = await installEngine(fx.e, opts({ cfg: FAST }));
  assert.equal(r.ok, false);
  assert.match(r.message, /reach the GlassGames store/);
});

test("freshness: stale, future-dated, replayed and below-minimum manifests are refused; the mark survives remove", async () => {
  const stale = fixture({ issuedAt: NOW_SEC - 91 * 86_400 });
  saveLicense(stale);
  assert.match((await installEngine(stale.e, opts())).message, /more than 90 days old/);
  const future = fixture({ issuedAt: NOW_SEC + 3 * 86_400 });
  saveLicense(future);
  assert.match((await installEngine(future.e, opts())).message, /future/);
  const fx = fixture({ version: "0.2.0", bytes: bundle("0.2.0"), minVersion: "0.2.0", issuedAt: NOW_SEC - 10 });
  saveLicense(fx);
  assert.equal((await installEngine(fx.e, opts())).ok, true);
  const l = layout(fx.e.env, fx.home);
  assert.equal(readSeen(l)!.minVersion, "0.2.0");
  // an older issuedAt (a replay) and a version below the highest minVersion, even after remove and on a "fresh" install
  fx.set({ issuedAt: NOW_SEC - 5000 });
  assert.match((await installEngine(fx.e, opts({ update: true }))).message, /older than one/);
  await removeEngine(fx.e, true);
  assert.equal(readSeen(l)!.minVersion, "0.2.0");
  fx.set({ version: "0.1.0", bytes: bundle("0.1.0"), minVersion: "0.1.0", issuedAt: NOW_SEC - 1 });
  assert.match((await installEngine(fx.e, opts())).message, /older than 0\.2\.0|below the minimum/);
  assert.equal(fs.existsSync(l.versions), false);
  // a manifest can't name a version under its own minimum
  const text = JSON.stringify({ v: 1, product: "glassgames-engine", version: "0.1.0", issuedAt: NOW_SEC, minVersion: "0.3.0", platforms: {} });
  assert.throws(() => verifyManifest(TEST_TRUST, { manifest: text, signature: sign(text) }), /below its own minimum/);
  assert.throws(() => checkFresh({ v: 1, product: "glassgames-engine", version: "0.1.5", issuedAt: NOW_SEC, minVersion: "0.1.0", platforms: {} }, { version: "0.1.0", issuedAt: NOW_SEC - 1, minVersion: "0.2.0" }, NOW_SEC), /below the minimum/);
});

test("a manifest without issuedAt and minVersion is not accepted", () => {
  const text = JSON.stringify({ v: 1, product: "glassgames-engine", version: "0.1.0", platforms: {} });
  assert.throws(() => verifyManifest(TEST_TRUST, { manifest: text, signature: sign(text) }), /issuedAt and minVersion/);
});

test("pre-release identifiers order by SemVer: rc.10 is after rc.9, numeric before alphanumeric", () => {
  assert.equal(compareVersions("1.0.0-rc.10", "1.0.0-rc.9"), 1);
  assert.equal(compareVersions("1.0.0-rc.2", "1.0.0-rc.10"), -1);
  assert.equal(compareVersions("1.0.0-alpha", "1.0.0-1"), 1);
  assert.equal(compareVersions("1.0.0-rc.1", "1.0.0-rc.1.1"), -1);
});

test("Windows PATH: edited unexpanded, our entries replaced, others (with %VAR%) kept exactly", async () => {
  const pre = "C:\\Users\\a\\.glassgames\\engine\\versions\\";
  assert.equal(editPathValue("%USERPROFILE%\\bin;C:\\Tools;" + pre + "0.1.0", pre + "0.2.0", pre), "%USERPROFILE%\\bin;C:\\Tools;" + pre + "0.2.0");
  assert.equal(editPathValue("%USERPROFILE%\\bin;" + pre.toUpperCase() + "0.1.0;", null, pre), "%USERPROFILE%\\bin");
  assert.equal(editPathValue("", pre + "0.1.0", pre), pre + "0.1.0");
  assert.equal(editPathValue("A;a;B", "a", "zzz"), "A;B;a".replace("A;B;a", "B;a"));
  // the registry round trip: read unexpanded, write back with the same type, never a plain expanded string
  const fx = fixture({}, "win32", "x64");
  fx.e.env = { ...fx.e.env, SystemRoot: "C:\\Windows" };
  const writes: { env?: Record<string, string | undefined> }[] = [];
  fx.e.run = async (_c, a, o) => {
    if (a.at(-1)!.includes("GetValue")) return { ok: true, out: JSON.stringify({ value: "%USERPROFILE%\\bin;C:\\Old\\versions\\0.1.0", kind: "ExpandString" }), err: "" };
    writes.push({ env: o?.env });
    assert.ok(a.at(-1)!.includes("SendMessageTimeout") && a.at(-1)!.includes("SetValue"), "writes with the registry API and broadcasts WM_SETTINGCHANGE");
    return { ok: true, out: "", err: "" };
  };
  const { updateWindowsPath } = await import("../src/engine_install.ts");
  assert.equal(await updateWindowsPath(fx.e, "C:\\New\\versions\\0.2.0", "C:\\Old\\versions\\"), true);
  assert.deepEqual(writes[0].env, { GG_PATH_VALUE: "%USERPROFILE%\\bin;C:\\New\\versions\\0.2.0", GG_PATH_KIND: "ExpandString" });
});

test("the license goes only in the Authorization header: refresh has an empty body; manifest and refresh refuse redirects", async () => {
  const fx = fixture();
  saveLicense(fx, MEMBER(1_000), "membership-license");
  await installEngine(fx.e, opts());
  const refresh = fx.log.find((q) => q.url.endsWith("/api/membership/refresh"))!;
  assert.equal(refresh.body, "{}");
  assert.ok(refresh.auth?.startsWith("License ggm1."));
  assert.equal(refresh.redirect, "error");
  assert.equal(fx.log.find((q) => q.url.endsWith("/api/engine/manifest"))!.redirect, "error");
  for (const q of fx.log) assert.ok(!String(q.body ?? "").includes("ggm1."));
});

test("the download names the manifest version it verified; a 409 is explained", async () => {
  const fx = fixture();
  saveLicense(fx);
  await installEngine(fx.e, opts());
  assert.ok(fx.log.some((q) => q.url.includes("/api/engine/download?platform=linux-x64&version=0.1.0")));
  const stale = fixture({ dlStatus: 409 });
  saveLicense(stale);
  assert.match((await installEngine(stale.e, opts())).message, /release changed/);
});

test("presigned hop: a 307 is followed (https, no license); a 403 there is called an expired or refused link", async () => {
  const ok = fixture({ redirectTo: "https://cdn.example.com/x", redirectStatus: 307 });
  saveLicense(ok);
  assert.equal((await installEngine(ok.e, opts())).ok, true);
  assert.equal(ok.log.find((q) => q.url.startsWith("https://cdn.example.com"))!.auth, undefined);
  const denied = fixture({ redirectTo: "https://cdn.example.com/x", dlStatusAfterRedirect: 403 });
  saveLicense(denied);
  const r = await installEngine(denied.e, opts());
  assert.match(r.message, /download link was refused \(403/);
  assert.doesNotMatch(r.message, /license/);
});

test("an interrupted run's .stage-* folders are cleaned up on the next install", async () => {
  const fx = fixture();
  saveLicense(fx);
  const l = layout(fx.e.env, fx.home);
  fs.mkdirSync(path.join(l.root, ".stage-abandoned", "unpacked"), { recursive: true });
  assert.equal((await installEngine(fx.e, opts())).ok, true);
  assert.deepEqual(fs.readdirSync(l.root).filter((n) => n.startsWith(".stage-")), []);
});

test("an MCP entry the person made is not removed; one ggd made is replaced", async () => {
  const fx = fixture();
  saveLicense(fx);
  fs.mkdirSync(path.join(fx.home, ".local", "bin"), { recursive: true });
  fs.writeFileSync(path.join(fx.home, ".local", "bin", "claude"), "#!/bin/sh\n", { mode: 0o755 });
  await installEngine(fx.e, opts());
  await registerCommand(fx.e, true);
  assert.ok(!fx.runs.some((x) => x.args[1] === "remove"), "no remove before ggd has made an entry");
  assert.ok(fx.runs.some((x) => x.args[1] === "add"));
  await registerCommand(fx.e, true);
  assert.ok(fx.runs.some((x) => x.args[1] === "remove"), "its own entry is replaced");
});

test("the signer must be exactly one O = Drycraf Inc. (update.ts's parser)", () => {
  assert.ok(!signerMatches('CN=x, O="Drycraf Inc.", O=Evil', "Drycraf Inc."));
  assert.ok(!signerMatches('CN="x\\, O=Drycraf Inc."', "Drycraf Inc."));
  assert.ok(signerMatches('CN=x, O="Drycraf, Inc.", C=US', "Drycraf Inc."));
});

test("a Mac app bundle is checked whole: deep codesign with the team requirement, and Gatekeeper's verdict; the app is what runs", async () => {
  const fx = fixture({ app: true, entrySig: "developer-id", bytes: bundle("0.1.0", undefined, true) }, "darwin", "arm64");
  fs.mkdirSync(path.join(fx.home, "Library", "Application Support", "GlassGames"), { recursive: true });
  fs.writeFileSync(path.join(fx.home, "Library", "Application Support", "GlassGames", "engine-license"), GOOD);
  const base = fx.e.run;
  fx.e.run = async (c, a, o) => (c === "/usr/bin/codesign" || c === "/usr/sbin/spctl" ? (fx.runs.push({ cmd: c, args: a }), { ok: true, out: "", err: "" }) : base(c, a, o));
  const strict: StoreCfg = { ...CFG, trust: { ...TEST_TRUST, requirePlatformSignature: true } };
  const r = await installEngine(fx.e, opts({ cfg: strict }));
  assert.equal(r.ok, true, r.message);
  const cs = fx.runs.filter((x) => x.cmd === "/usr/bin/codesign");
  assert.ok(cs.length >= 2 && cs.every((x) => x.args.includes("--deep") && x.args.at(-1)!.endsWith("ggengine.app")));
  assert.ok(cs.some((x) => x.args.some((a) => a.includes('"VL2TD4J8XF"') && a.includes("notarized"))));
  assert.ok(fx.runs.some((x) => x.cmd === "/usr/sbin/spctl" && x.args.at(-1)!.endsWith("ggengine.app")), "Gatekeeper is asked about the app");
  assert.ok(readCurrent(layout(fx.e.env, fx.home))!.exe.endsWith("ggengine.app/Contents/MacOS/ggengine"));
});

test("an app entry must be exactly ggengine.app with its own executable", () => {
  const mk = (e: object) => JSON.stringify({ v: 1, product: "glassgames-engine", version: "0.1.0", issuedAt: NOW_SEC, minVersion: "0.1.0", platforms: { "osx-arm64": { file: "a.tar.gz", size: 5, sha256: "0".repeat(64), platformSignature: "developer-id", ...e } } });
  const ok = mk({ exe: "ggengine.app/Contents/MacOS/ggengine", app: "ggengine.app" });
  assert.ok(verifyManifest(TEST_TRUST, { manifest: ok, signature: sign(ok) }).platforms["osx-arm64"]!.app);
  for (const bad of [{ exe: "ggengine.app/Contents/MacOS/ggengine" }, { exe: "ggengine", app: "ggengine.app" }, { exe: "ggengine.app/Contents/MacOS/ggengine", app: "other.app" }, { exe: "../x" }]) {
    const t = mk(bad);
    assert.throws(() => verifyManifest(TEST_TRUST, { manifest: t, signature: sign(t) }), /malformed/);
  }
});

test("unlock: a license the store accepts is saved 0600 in the app's folder; expired, invalid or unreachable ones are not; the key is never printed", async () => {
  const fx = fixture();
  fx.e.stdin = async () => ` ${GOOD}\n`;
  const r = await unlockLicense(fx.e, { cfg: CFG, licenseFile: "-" });
  assert.deepEqual([r.ok, r.action, r.kind], [true, "unlocked", "engine"]);
  const file = path.join(fx.home, ".config", "glassgames", "engine-license");
  assert.equal(fs.readFileSync(file, "utf8").trim(), GOOD);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
  assert.ok(!JSON.stringify(r).includes(GOOD) && !fx.say.join("\n").includes(GOOD));
  // a membership goes to its own file
  const m = MEMBER(NOW_SEC + 1000);
  fx.e.stdin = async () => m;
  assert.equal((await unlockLicense(fx.e, { cfg: CFG, licenseFile: "-" })).kind, "membership");
  assert.equal(fs.readFileSync(path.join(path.dirname(file), "membership-license"), "utf8").trim(), m);
  // refusals save nothing
  for (const [status, re] of [[403, /expired/], [401, /doesn't accept/], [503, /store at .* answered 503|it answered 503/]] as const) {
    const g = fixture({ status });
    g.e.stdin = async () => GOOD;
    const x = await unlockLicense(g.e, { cfg: CFG, licenseFile: "-" });
    assert.equal(x.ok, false);
    assert.match(x.message, re);
    assert.match(x.message, /Nothing was saved/);
    assert.ok(!x.message.includes(GOOD));
    assert.equal(fs.existsSync(path.join(g.home, ".config", "glassgames")), false);
  }
  const bad = fixture();
  bad.e.stdin = async () => "not a license";
  const x = await unlockLicense(bad.e, { cfg: CFG, licenseFile: "-" });
  assert.equal(x.ok, false);
  assert.match(x.message, /isn't a GlassGames license/);
  assert.equal((await unlockLicense(bad.e, { cfg: CFG })).ok, false);
  assert.equal(fs.existsSync(path.join(bad.home, ".config", "glassgames")), false);
});

test("status carries what a License row needs, read from the saved license's payload", async () => {
  const fx = fixture();
  saveLicense(fx, "gge1." + b64u({ v: 1, product: "glassgames-engine", sku: "engine", purchase: "9f3a1c7e52b04d68", iat: 1_796_900_000 }) + ".c2ln");
  const s = await engineStatus(fx.e, { cfg: CFG });
  assert.deepEqual([s.purchase, s.issuedAt, s.plan, s.expires], ["9f3a1c7e52b04d68", 1_796_900_000, undefined, undefined]);
  assert.equal(s.license, "valid");
  const g = fixture();
  saveLicense(g, "ggm1." + b64u({ v: 1, product: "glassgames-membership", plan: "annual", member: "abc123", iat: 5, exp: NOW_SEC + 9 }) + ".c2ln", "membership-license");
  const t = await engineStatus(g.e, { cfg: CFG });
  assert.deepEqual([t.purchase, t.plan, t.issuedAt, t.expires], ["abc123", "annual", 5, NOW_SEC + 9]);
});

test("forget removes only the named kind's saved license", () => {
  const fx = fixture();
  saveLicense(fx);
  saveLicense(fx, MEMBER(NOW_SEC + 5), "membership-license");
  assert.equal(forgetLicense(fx.e, undefined).ok, false);
  assert.equal(forgetLicense(fx.e, "membership").ok, true);
  const dir = path.join(fx.home, ".config", "glassgames");
  assert.equal(fs.existsSync(path.join(dir, "membership-license")), false);
  assert.ok(fs.existsSync(path.join(dir, "engine-license")));
});

test("unlock saves the refreshed text of an expired membership, says whether the key is new, and leaves no temp file", async () => {
  const fx = fixture({ expiredMembership: true });
  const old = MEMBER(NOW_SEC - 10);
  const fresh = MEMBER(NOW_SEC + 5000);
  const inner = fx.e.fetch;
  fx.e.fetch = async (url, init) => {
    if (new URL(url).pathname === "/api/membership/refresh") return new Response(JSON.stringify({ license: fresh }), { status: 200 });
    // the store accepts only the refreshed license
    if ((init?.headers as Record<string, string> | undefined)?.Authorization === `License ${old}`) return new Response("{}", { status: 403 });
    return inner(url, init);
  };
  fx.set({ expiredMembership: false });
  fx.e.stdin = async () => old;
  const r = await unlockLicense(fx.e, { cfg: CFG, licenseFile: "-" });
  assert.equal(r.ok, true, r.message);
  const file = path.join(fx.home, ".config", "glassgames", "membership-license");
  assert.equal(fs.readFileSync(file, "utf8").trim(), fresh);
  assert.equal(r.changed, true);
  fx.e.stdin = async () => fresh;
  assert.equal((await unlockLicense(fx.e, { cfg: CFG, licenseFile: "-" })).changed, false, "the same key again");
  assert.deepEqual(fs.readdirSync(path.dirname(file)).filter((n) => n.endsWith(".tmp")), []);
  // a save that fails leaves no temp file
  const g = fixture();
  g.e.stdin = async () => GOOD;
  const dir = path.join(g.home, ".config", "glassgames");
  fs.mkdirSync(path.join(dir, "engine-license"), { recursive: true });
  assert.equal((await unlockLicense(g.e, { cfg: CFG, licenseFile: "-" })).ok, false);
  assert.deepEqual(fs.readdirSync(dir).filter((n) => n.endsWith(".tmp")), []);
});

test("remove says the engine isn't installed when only the container's folder is there, and names the files it takes", async () => {
  const fx = fixture();
  const l = layout(fx.e.env, fx.home);
  fs.mkdirSync(path.join(l.root, "vm"), { recursive: true });
  const r = await removeEngine(fx.e, true);
  assert.equal(r.message, "The engine isn't installed.");
  assert.ok(fs.existsSync(path.join(l.root, "vm")));
  saveLicense(fx);
  await installEngine(fx.e, opts());
  fx.say.length = 0;
  await removeEngine(fx.e, true);
  assert.ok(fx.say.some((x) => x.includes(`the GlassGames Engine's files in ${l.root}`)));
});

// ---------- C# games: ggengine setup (the engine's NuGet packages) ----------

/** A bundle whose fake ggengine also answers `setup` like the real one: it logs each call and makes or removes <engine home>/nuget. */
function setupBundle(log: string, version = "0.1.0", answer = ""): Buffer {
  return bundle(version, (d) => {
    const ok = answer || `{"type":"setup","ok":true,"feed":"$GLASSGAMES_ENGINE_HOME/nuget","nuget_config":"x","packages":[],"changed":true}`;
    fs.writeFileSync(path.join(d, "ggengine"), [
      "#!/bin/sh",
      `if [ "$1" = help ]; then echo '{"type":"help","name":"ggengine","version":"${version}"}'; exit 0; fi`,
      `if [ "$1" = setup ]; then echo "$* home=$GLASSGAMES_ENGINE_HOME" >> '${log}'`,
      `  if [ "$2" = --remove ]; then rm -rf "$GLASSGAMES_ENGINE_HOME/nuget"; else mkdir -p "$GLASSGAMES_ENGINE_HOME/nuget"; fi`,
      `  echo '${ok}' | sed "s#\\$GLASSGAMES_ENGINE_HOME#$GLASSGAMES_ENGINE_HOME#"; exit 0; fi`,
      "",
    ].join("\n"), { mode: 0o755 });
  });
}

test("install runs ggengine setup with the engine's root, so C# games can reference the engine package", async () => {
  const log = path.join(tmp("gglog-"), "setup.log");
  const fx = fixture({ bytes: setupBundle(log) });
  saveLicense(fx);
  const r = await installEngine(fx.e, opts());
  assert.equal(r.ok, true, r.message);
  const l = layout(fx.e.env, fx.home);
  assert.deepEqual(fs.readFileSync(log, "utf8").trim().split("\n"), [`setup --json home=${l.root}`]);
  assert.equal(r.dotnet?.ok, true, r.dotnet?.message);
  assert.equal(r.dotnet?.feed, path.join(l.root, "nuget"));
  assert.ok(fx.say.some((s) => /GlassGames\.Engine package/.test(s)));
  // an up-to-date install runs it again (it is idempotent), so a fixed NuGet config takes effect without a new version
  const again = await installEngine(fx.e, opts());
  assert.equal(again.action, "current");
  assert.equal(again.dotnet?.ok, true);
  assert.equal(fs.readFileSync(log, "utf8").trim().split("\n").length, 2);
});

test("a failing ggengine setup is a warning in the answer, never a failed install", async () => {
  const log = path.join(tmp("gglog-"), "setup.log");
  const fx = fixture({ bytes: setupBundle(log, "0.1.0", `{"type":"error","code":"bad_nuget_config","message":"NuGet.Config is not valid XML","fix":"repair it"}`) });
  saveLicense(fx);
  const r = await installEngine(fx.e, opts());
  assert.equal(r.ok, true, r.message);
  assert.equal(r.action, "installed");
  assert.equal(r.dotnet?.ok, false);
  assert.match(r.dotnet!.message, /NuGet\.Config is not valid XML/);
  assert.match(r.dotnet!.message, /ggengine setup/);
  // an engine with no setup command (0.1.0) answers nothing: still installed
  const old = fixture();
  saveLicense(old);
  const o = await installEngine(old.e, opts());
  assert.equal(o.ok, true);
  assert.equal(o.dotnet?.ok, false);
});

test("remove takes the NuGet source away first, with the engine binary, and then the whole folder", async () => {
  const log = path.join(tmp("gglog-"), "setup.log");
  const fx = fixture({ bytes: setupBundle(log) });
  saveLicense(fx);
  await installEngine(fx.e, opts());
  const l = layout(fx.e.env, fx.home);
  assert.ok(fs.existsSync(path.join(l.root, "nuget")));
  const r = await removeEngine(fx.e, true);
  assert.equal(r.ok, true, r.message);
  assert.equal(r.dotnet?.ok, true, r.dotnet?.message);
  assert.deepEqual(fs.readFileSync(log, "utf8").trim().split("\n"), [`setup --json home=${l.root}`, `setup --remove --json home=${l.root}`]);
  assert.equal(fs.existsSync(l.root), false);
});

test("remove with the engine binary gone keeps the feed (restores keep working) and says how to remove the source", async () => {
  const log = path.join(tmp("gglog-"), "setup.log");
  const fx = fixture({ bytes: setupBundle(log) });
  saveLicense(fx);
  await installEngine(fx.e, opts());
  const l = layout(fx.e.env, fx.home);
  fs.rmSync(readCurrent(l)!.exe);
  const r = await removeEngine(fx.e, true);
  assert.equal(r.ok, true);
  assert.equal(r.dotnet?.ok, false);
  assert.match(r.dotnet!.message, /dotnet nuget remove source glassgames-engine/);
  assert.match(r.message, /dotnet nuget remove source glassgames-engine/, "the apps show only the message");
  assert.ok(fs.existsSync(path.join(l.root, "nuget")));
  // no setup ran without the binary
  assert.equal(fs.readFileSync(log, "utf8").trim().split("\n").length, 1);
});

test("a failing setup --remove keeps the feed, and the message the apps show says how to remove the source", async () => {
  const log = path.join(tmp("gglog-"), "setup.log");
  const fx = fixture({ bytes: setupBundle(log) });
  saveLicense(fx);
  await installEngine(fx.e, opts());
  const l = layout(fx.e.env, fx.home);
  // the engine now refuses the removal (e.g. a NuGet.Config it can't parse)
  const exe = readCurrent(l)!.exe;
  fs.writeFileSync(exe, `#!/bin/sh\nif [ "$1" = setup ]; then echo '{"type":"error","code":"bad_nuget_config","message":"NuGet.Config is not valid XML","fix":"repair it"}'; exit 2; fi\n`, { mode: 0o755 });
  const r = await removeEngine(fx.e, true);
  assert.equal(r.ok, true);
  assert.equal(r.dotnet?.ok, false);
  assert.match(r.message, /NuGet\.Config is not valid XML/);
  assert.match(r.message, /dotnet nuget remove source glassgames-engine/);
  assert.ok(fs.existsSync(path.join(l.root, "nuget")), "the feed stays while the source may still point at it");
});

test("setup's answer reaches the message as one clean line: no control characters, capped; a timeout, garbage or a throwing runner is a warning", async () => {
  const l = layout({ HOME: "/h" }, "/h");
  const base = { platform: "linux" as NodeJS.Platform, arch: "x64", home: "/h", env: {}, fetch: (async () => new Response()) as never, out: () => {}, tty: false, now: () => 0, exists: () => true };
  const answer = (out: string, more: object = {}) => dotnetSetup({ ...base, run: async () => ({ ok: true, out, err: "", ...more }) }, l, "/x/ggengine", false);
  const hostile = await answer(`{"type":"error","code":"x","message":"\\u001b[31mred\\r\\u0007${"y".repeat(500)}"}`);
  assert.equal(hostile.ok, false);
  assert.ok(!/[\x00-\x1f\x7f]/.test(hostile.message), JSON.stringify(hostile.message));
  assert.ok(hostile.message.length < 400);
  const feedEsc = await answer(`{"type":"setup","ok":true,"feed":"/f\\u001b]0;pwned\\u0007","changed":true}`);
  assert.equal(feedEsc.ok, true);
  assert.ok(!/[\x00-\x1f\x7f]/.test(feedEsc.message + (feedEsc.feed ?? "")));
  assert.equal((await answer("not json\nat all")).ok, false);
  assert.equal((await answer("", { ok: false, timedOut: true })).message.includes("timed out"), true);
  const old = await answer(`{"type":"error","code":"unknown_command","message":"unknown command 'setup'"}`);
  assert.match(old.message, /engine 0\.2\.0 or later/);
  assert.ok(!/Run: ggengine setup/.test(old.message), "an engine without setup is not told to run it");
  // a valid answer from a program that exited non-zero is not a success
  assert.equal((await answer(`{"type":"setup","ok":true,"feed":"/f"}`, { ok: false, code: 1 })).ok, false);
  const thrown = await dotnetSetup({ ...base, run: async () => { throw new Error("spawn EINVAL"); } }, l, "/x/ggengine", false);
  assert.equal(thrown.ok, false);
  assert.match(thrown.message, /EINVAL/);
});

test("only the store's own JSON says expired: an S3 or HTML 403, a 5xx or no network is 'unavailable', and says nothing is wrong with the license", async () => {
  const S3 = `<?xml version="1.0" encoding="UTF-8"?><Error><Code>AccessDenied</Code><Message>Access Denied</Message></Error>`;
  const cases: [string, () => Response | Promise<Response>, string][] = [
    ["the store's JSON 403", () => new Response(JSON.stringify({ error: "license expired", fix: "open GlassGames to renew it" }), { status: 403 }), "expired"],
    ["an S3 AccessDenied 403", () => new Response(S3, { status: 403, headers: { "Content-Type": "application/xml" } }), "unavailable"],
    ["an HTML 403", () => new Response("<html><body>403 Forbidden</body></html>", { status: 403 }), "unavailable"],
    ["a store JSON 403 that isn't the expiry", () => new Response(JSON.stringify({ error: "purchase refunded or disputed" }), { status: 403 }), "invalid"],
    // found in review: the store's 404 for a purchase or member it doesn't know is its verdict, not an unreachable store
    ["the store's unknown purchase", () => new Response(JSON.stringify({ error: "unknown purchase" }), { status: 404 }), "invalid"],
    ["the store's unknown member", () => new Response(JSON.stringify({ error: "unknown member" }), { status: 404 }), "invalid"],
    ["a route-level JSON 404 (the store isn't set up)", () => new Response(JSON.stringify({ error: "not found" }), { status: 404 }), "unavailable"],
    ["a 503", () => new Response("Service Unavailable", { status: 503 }), "unavailable"],
    ["an XML 401", () => new Response(S3, { status: 401 }), "unavailable"],
    ["network down", () => Promise.reject(new TypeError("fetch failed")), "unavailable"],
  ];
  for (const [name, answer, want] of cases) {
    const fx = fixture();
    saveLicense(fx);
    fx.e.fetch = async () => answer();
    const s = await engineStatus(fx.e, { cfg: CFG });
    assert.equal(s.license, want, name);
    if (want === "invalid" && name.includes("JSON")) {
      assert.match(s.message!, /purchase refunded or disputed/, name);
      assert.doesNotMatch(s.message!, /nothing is wrong|expired/i, name);
    }
    if (want === "invalid" && name.includes("unknown")) {
      assert.match(s.message!, /doesn't know this license \(unknown (purchase|member)\)/, name);
      assert.doesNotMatch(s.message!, /nothing is wrong|expired|couldn't reach/i, name);
    }
    if (want === "unavailable") {
      assert.match(s.message!, /couldn't reach the GlassGames store at http/i, name);
      assert.ok(s.message!.includes(CFG.base), name);
      assert.match(s.message!, /nothing is wrong with the license/i, name);
      assert.doesNotMatch(s.message!, /expired|invalid|renew|buy/i, name);
    }
  }
});
