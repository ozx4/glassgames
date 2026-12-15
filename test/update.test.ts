// In-place updates (src/update.ts, src/update_cmd.ts), proven against a local fake release server, a test key pair that
// exists only in this file, and stand-in binaries (shell scripts that print their version). Nothing here touches the
// real ggd, the real config or the real release location.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { buildStatus } from "../src/host_core.ts";
import { studioNewerNote } from "../src/setup.ts";
import { restart } from "../src/bridge_service.ts";
import {
  APPLE_TEAM, ASIDE, AUTHENTICODE_SCRIPT, assetNames, availability, cachedAvailability, cleanAside, compareVersions, dirsFor, installKind, macCheck, macRequirement, platformCheck, PRODUCTION, readCache, readPrevious, readSettings,
  RELEASE_KEY_PEM, winCheck, realExec, realFsx, realNet, realVersionOf, Refused, replaceExecutable, signerMatches, subjectAttributes, verifySignature, WIN_SIGNER, writeSettings, type Exec, type Fsx, type Trust,
} from "../src/update.ts";
import { parsePresence, parseUpdateArgs, updateCommand, type CmdDeps } from "../src/update_cmd.ts";

const ROOT = path.join(import.meta.dirname, "..");
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "ggd-upd-"));
const sha = (b: Buffer | string) => crypto.createHash("sha256").update(b).digest("hex");

// ---------- the test key and the fake release ----------

function keyPair(): { pub: string; priv: crypto.KeyObject } {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  return { pub: publicKey.export({ type: "spki", format: "pem" }).toString(), priv: privateKey };
}
const TEST_KEY = keyPair();
const OTHER_KEY = keyPair();
const TRUST: Trust = { keyPem: TEST_KEY.pub, appleTeam: APPLE_TEAM, winSigner: WIN_SIGNER };

const script = (version: string, extra = "") => `#!/bin/sh\n${extra}if [ "$1" = "--version" ]; then echo ${version}; exit 0; fi\necho "ggd ${version} ran"\n`;

interface ReleaseOpts {
  version: string;
  key?: { priv: crypto.KeyObject };
  /** file name to content; the default is this platform's stand-in ggd. */
  assets?: Record<string, string | Buffer>;
  /** Changes the signed list's text after the assets are summed (a tampered list). */
  sumsHook?: (text: string) => string;
  notes?: string;
  published?: string;
  /** Changes the list's text after it was signed: the signature no longer covers it. */
  afterSign?: (text: string) => string;
  /** Changes release.json's text after it was summed. */
  releaseJsonHook?: (text: string) => string;
}

const LINUX = "ggd-linux-x64";
const WIN = "ggd-win-x64.exe";

function makeRelease(dir: string, o: ReleaseOpts): void {
  fs.mkdirSync(dir, { recursive: true });
  const assets = o.assets ?? { [LINUX]: script(o.version) };
  const releaseJson = JSON.stringify({ schema: 1, version: o.version, tag: `v${o.version}`, notes: o.notes ?? `Notes for ${o.version}.`, ...(o.published ? { published: o.published } : {}), notesUrl: `https://github.com/ozx4/glassgames/releases/tag/v${o.version}` });
  const files: Record<string, string | Buffer> = { ...assets, "release.json": releaseJson };
  let sums = `${Object.entries(files).map(([n, c]) => `${sha(c)}  ${n}`).join("\n")}\n`;
  if (o.sumsHook) sums = o.sumsHook(sums);
  for (const [n, c] of Object.entries(files)) fs.writeFileSync(path.join(dir, n), n === "release.json" && o.releaseJsonHook ? o.releaseJsonHook(String(c)) : c);
  fs.writeFileSync(path.join(dir, "SHA256SUMS"), sums);
  fs.writeFileSync(path.join(dir, "SHA256SUMS.sig"), crypto.sign("sha256", Buffer.from(sums), { key: (o.key ?? TEST_KEY).priv, dsaEncoding: "der" }));
  if (o.afterSign) fs.writeFileSync(path.join(dir, "SHA256SUMS"), o.afterSign(sums));
}

interface Server {
  base: string;
  hits: string[];
  close: () => void;
  /** Called for each asset download: return "cut" to send half of it and hang up. */
  mode: { assets?: "cut" };
}

async function serve(root: string): Promise<Server> {
  const hits: string[] = [];
  const mode: Server["mode"] = {};
  const server = http.createServer((req, res) => {
    const url = req.url ?? "/";
    hits.push(url);
    const m = /^\/(?:latest\/download|download\/(v[^/]+))\/([^/]+)$/.exec(url);
    // A release's own folder (root/v0.2.8) when the test made one, else the newest release's files.
    const own = m?.[1] ? path.join(root, m[1], m[2]) : "";
    const file = m ? (own && fs.existsSync(own) ? own : path.join(root, m[2])) : "";
    if (!m || !fs.existsSync(file) || fs.statSync(file).isDirectory()) return void res.writeHead(404).end();
    const body = fs.readFileSync(file);
    if (mode.assets === "cut" && url.startsWith("/download/")) {
      res.writeHead(200, { "content-length": String(body.length) });
      res.write(body.subarray(0, Math.max(1, Math.floor(body.length / 2))));
      setTimeout(() => res.destroy(), 20);
      return;
    }
    res.writeHead(200, { "content-length": String(body.length) }).end(body);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  server.unref();
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, hits, mode, close: () => server.close() };
}

interface Rig {
  root: string;
  rel: string;
  bin: string;
  exe: string;
  deps: CmdDeps;
  out: string[];
  calls: string[];
  server: Server;
  say: () => string;
  reads: number[];
}

/** A standalone "ggd 0.2.8" in a temp folder, a release folder, a server, and every dependency of the command made safe. */
async function rig(o: { current?: string; platform?: NodeJS.Platform; hosting?: boolean; connected?: string[] | undefined; connectedSeq?: (string[] | undefined)[]; interactive?: boolean; answer?: string; exec?: Exec } = {}): Promise<Rig> {
  const root = tmp();
  const rel = path.join(root, "release");
  const bin = path.join(root, "home", ".local", "bin");
  fs.mkdirSync(bin, { recursive: true });
  const current = o.current ?? "0.2.8";
  const exe = path.join(bin, "ggd");
  fs.writeFileSync(exe, script(current), { mode: 0o755 });
  const server = await serve(rel);
  const out: string[] = [];
  const calls: string[] = [];
  const reads: number[] = [];
  const platform = o.platform ?? "linux";
  const deps: CmdDeps = {
    env: { HOME: path.join(root, "home"), XDG_DATA_HOME: path.join(root, "data"), XDG_CONFIG_HOME: path.join(root, "config") },
    platform,
    arch: "x64",
    home: path.join(root, "home"),
    dirs: dirsFor("linux", path.join(root, "home"), { XDG_DATA_HOME: path.join(root, "data"), XDG_CONFIG_HOME: path.join(root, "config") }),
    exePath: exe,
    packaged: true,
    current,
    now: () => 1_800_000_000_000,
    out: (l) => out.push(l),
    net: realNet({ allowLoopbackHttp: true, timeoutMs: 10_000 }),
    trust: TRUST,
    base: server.base,
    tmpRoot: fs.mkdtempSync(path.join(root, "tmp-")),
    exec: o.exec ?? realExec,
    versionOf: realVersionOf,
    interactive: o.interactive ?? false,
    ask: async (q) => (calls.push(`ask:${q.slice(0, 40)}`), o.answer ?? "n"),
    launchDetached: (file, args) => void calls.push(`launch:${file}|${args.join(" ")}`),
    restartBridge: () => (calls.push("bridge-restart"), "restarted"),
    studio: {
      hosting: () => o.hosting === true,
      connected: async () => {
        reads.push(Date.now());
        if (o.connectedSeq) return o.connectedSeq[Math.min(reads.length - 1, o.connectedSeq.length - 1)];
        return "connected" in o ? o.connected : [];
      },
      up: async () => (calls.push("studio-up"), 0),
    },
  };
  return { root, rel, bin, exe, deps, out, calls, server, say: () => out.join("\n"), reads };
}

const version = (exe: string) => execFileSync(exe, ["--version"], { encoding: "utf8" }).trim();
const untouched = (r: Rig, before: string) => {
  assert.equal(sha(fs.readFileSync(r.exe)), before, "ggd was replaced");
  assert.equal(version(r.exe), r.deps.current);
  assert.deepEqual(fs.readdirSync(r.bin), ["ggd"], "a temporary file was left beside ggd");
};
const cleanup = (r: Rig) => (r.server.close(), fs.rmSync(r.root, { recursive: true, force: true }));

// ---------- versions ----------

test("versions compare by semver, a pre-release below its release", () => {
  assert.equal(compareVersions("0.3.0", "0.2.8"), 1);
  assert.equal(compareVersions("0.2.8", "0.2.8"), 0);
  assert.equal(compareVersions("0.2.7", "0.2.8"), -1);
  assert.equal(compareVersions("0.10.0", "0.9.9"), 1);
  assert.equal(compareVersions("1.0.0-rc.2", "1.0.0-rc.10"), -1);
  assert.equal(compareVersions("1.0.0-rc.1", "1.0.0"), -1);
  assert.equal(compareVersions("1.0.0", "1.0.0-rc.9"), 1);
  assert.equal(compareVersions("1.0.0+build5", "1.0.0"), 0);
  assert.equal(compareVersions("banana", "1.0.0"), undefined);
  assert.deepEqual(assetNames({ platform: "darwin", arch: "arm64" }), { ggd: "ggd-darwin-arm64", app: "ggd-darwin-arm64.dmg" });
  assert.deepEqual(assetNames({ platform: "win32", arch: "x64" }), { ggd: "ggd-win-x64.exe", app: "ggd-win-x64.msi" });
  assert.equal(assetNames({ platform: "win32", arch: "arm64" }), undefined);
});

// ---------- the trust roots ----------

test("the production build trusts glassgames-release.pub and nothing else", () => {
  const norm = (s: string) => s.replace(/\s+/g, "");
  const pub = fs.readFileSync(path.join(ROOT, "packaging", "glassgames-release.pub"), "utf8");
  assert.equal(norm(RELEASE_KEY_PEM), norm(pub));
  assert.equal(norm(PRODUCTION.keyPem), norm(pub));
  assert.ok(norm(fs.readFileSync(path.join(ROOT, "packaging", "install.sh"), "utf8")).includes(norm(pub)));
  assert.ok(norm(fs.readFileSync(path.join(ROOT, "packaging", "install.ps1"), "utf8")).includes(norm(pub)));
  assert.equal(PRODUCTION.appleTeam, "VL2TD4J8XF");
  assert.equal(PRODUCTION.winSigner, "Drycraf Inc.");
  assert.ok(Object.isFrozen(PRODUCTION));
  assert.throws(() => {
    "use strict";
    (PRODUCTION as { keyPem: string }).keyPem = TEST_KEY.pub;
  });
  // The real command's dependencies carry exactly PRODUCTION, and the release location is GitHub over https.
  return import("../src/update_cmd.ts").then(async (m) => {
    const d = await m.realUpdateDeps();
    try {
      assert.equal(d.trust, PRODUCTION);
      assert.equal(d.base, "https://github.com/ozx4/glassgames/releases");
    } finally {
      fs.rmSync(d.tmpRoot, { recursive: true, force: true });
    }
  });
});

test("no environment variable, flag or file can name another key, and the test key never leaves the tests", () => {
  const src = ["update.ts", "update_cmd.ts", "cli.ts"].map((f) => fs.readFileSync(path.join(ROOT, "src", f), "utf8")).join("\n");
  assert.ok(!/PUBKEY|GGD_UPDATE|--pubkey|--key\b/i.test(src), "the update path reads a key from outside");
  // Loopback http is opt-in by a constructor argument that only tests pass.
  const users: string[] = [];
  for (const f of fs.readdirSync(path.join(ROOT, "src"), { recursive: true, encoding: "utf8" })) if (f.endsWith(".ts") && fs.readFileSync(path.join(ROOT, "src", f), "utf8").includes("allowLoopbackHttp: true")) users.push(f);
  assert.deepEqual(users, []);
  const needle = TEST_KEY.pub.split("\n")[1];
  for (const dir of ["src", "packaging", "web", "bin"]) {
    for (const f of fs.readdirSync(path.join(ROOT, dir), { recursive: true, encoding: "utf8" })) {
      const full = path.join(ROOT, dir, f);
      if (fs.statSync(full).isFile() && fs.statSync(full).size < 5_000_000) assert.ok(!fs.readFileSync(full, "latin1").includes(needle), `${full} holds the test key`);
    }
  }
});

test("a signature by another key, or over another list, doesn't verify", () => {
  const sums = Buffer.from("abc\n");
  const sig = crypto.sign("sha256", sums, { key: TEST_KEY.priv, dsaEncoding: "der" });
  assert.equal(verifySignature(sums, sig, TEST_KEY.pub), true);
  assert.equal(verifySignature(sums, sig, OTHER_KEY.pub), false);
  assert.equal(verifySignature(Buffer.from("abd\n"), sig, TEST_KEY.pub), false);
  assert.equal(verifySignature(sums, Buffer.from("junk"), TEST_KEY.pub), false);
  assert.equal(verifySignature(sums, sig, "not a key"), false);
});

// ---------- an update goes through ----------

test("ggd update replaces ggd, keeps the old one, restarts the bridge", async () => {
  const r = await rig();
  try {
    makeRelease(r.rel, { version: "0.3.0" });
    const code = await updateCommand(["--yes"], r.deps);
    assert.equal(code, 0, r.say());
    assert.equal(version(r.exe), "0.3.0");
    assert.match(r.say(), /ggd is now 0\.3\.0/);
    assert.deepEqual(r.calls, ["bridge-restart"]);
    const prev = readPrevious(r.deps.dirs!)!;
    assert.equal(prev.version, "0.2.8");
    assert.deepEqual(fs.readdirSync(r.bin), ["ggd"]);
    assert.equal(fs.statSync(r.exe).mode & 0o777, 0o755);
    // Run again: nothing to do.
    r.deps.current = "0.3.0";
    r.out.length = 0;
    assert.equal(await updateCommand([], r.deps), 0);
    assert.match(r.say(), /ggd 0\.3\.0 is up to date/);
  } finally {
    cleanup(r);
  }
});

test("--check --json says what is available, with the notes, and changes nothing", async () => {
  const r = await rig();
  try {
    makeRelease(r.rel, { version: "0.3.0", notes: "Faster studio.\nBetter sprites." });
    const before = sha(fs.readFileSync(r.exe));
    assert.equal(await updateCommand(["--check", "--json"], r.deps), 0);
    const j = JSON.parse(r.out.at(-1)!);
    assert.equal(j.ok, true);
    assert.equal(j.available, true);
    assert.equal(j.latest, "0.3.0");
    assert.equal(j.current, "0.2.8");
    assert.match(j.notes, /Faster studio/);
    assert.equal(j.installKind, "standalone");
    assert.equal(sha(fs.readFileSync(r.exe)), before);
  } finally {
    cleanup(r);
  }
});

// ---------- refusals ----------

test("a latest release published before updates existed (no release.json) offers nothing, quietly for the automatic check", async () => {
  const r = await rig();
  try {
    fs.mkdirSync(r.rel, { recursive: true });
    const sums = `${sha(script("0.2.8"))}  ${LINUX}\n`;
    fs.writeFileSync(path.join(r.rel, LINUX), script("0.2.8"));
    fs.writeFileSync(path.join(r.rel, "SHA256SUMS"), sums);
    fs.writeFileSync(path.join(r.rel, "SHA256SUMS.sig"), crypto.sign("sha256", Buffer.from(sums), { key: TEST_KEY.priv, dsaEncoding: "der" }));
    assert.equal(await updateCommand(["--check", "--if-due", "--json"], r.deps), 0);
    const j = JSON.parse(r.out.at(-1)!);
    assert.deepEqual([j.ok, j.available, j.source], [true, false, "failed"]);
    // Asked outright, it says so plainly (exit 0, and no advice to check the network: the network worked).
    for (const args of [["--check"], []]) {
      r.out.length = 0;
      assert.equal(await updateCommand(args, r.deps), 0);
      assert.match(r.say(), /no release\.json yet/);
      assert.doesNotMatch(r.say(), /network/i);
    }
  } finally {
    cleanup(r);
  }
});

async function refuses(o: ReleaseOpts, expect: RegExp, rigOpts: Parameters<typeof rig>[0] = {}): Promise<void> {
  const r = await rig(rigOpts);
  try {
    makeRelease(r.rel, o);
    const before = sha(fs.readFileSync(r.exe));
    const code = await updateCommand(["--yes"], r.deps);
    assert.equal(code, 1, r.say());
    assert.match(r.say(), expect);
    untouched(r, before);
    assert.deepEqual(r.calls, [], "the bridge or studio was touched");
  } finally {
    cleanup(r);
  }
}

test("a list signed by another key is refused", () => refuses({ version: "0.3.0", key: OTHER_KEY }, /signature of SHA256SUMS doesn't verify/));

test("a tampered list (a changed line) is refused, because the signature no longer covers it", () =>
  refuses({ version: "0.3.0", afterSign: (t) => t.replace(/^[0-9a-f]/, (c) => (c === "a" ? "b" : "a")) }, /signature of SHA256SUMS doesn't verify/));

test("a binary whose hash isn't the signed one is refused", () => refuses({ version: "0.3.0", assets: { [LINUX]: script("0.3.0") }, sumsHook: (t) => t.replace(sha(script("0.3.0")), sha("something else")) , key: TEST_KEY }, /doesn't match its checksum/));

test("a signed list that names no binary for this platform is refused", () => refuses({ version: "0.3.0", assets: { "ggd-darwin-arm64": script("0.3.0") } }, /has no ggd-linux-x64/));

test("a release.json that isn't the signed one is refused", () => refuses({ version: "0.3.0", releaseJsonHook: (t) => t.replace("Notes", "Evil notes") }, /release\.json doesn't match its checksum/));

test("a binary that says another version than the signed release.json is refused", () => refuses({ version: "0.3.0", assets: { [LINUX]: script("0.9.9") } }, /says 0\.9\.9, not 0\.3\.0/));

test("a binary that doesn't run is refused", () => refuses({ version: "0.3.0", assets: { [LINUX]: "#!/bin/sh\nexit 3\n" } }, /doesn't run/));

test("a downgrade is refused: a lower or equal signed release changes nothing", async () => {
  const r = await rig({ current: "0.3.0" });
  try {
    makeRelease(r.rel, { version: "0.2.9", assets: { [LINUX]: script("0.2.9") } });
    const before = sha(fs.readFileSync(r.exe));
    assert.equal(await updateCommand(["--yes"], r.deps), 0);
    assert.match(r.say(), /newer than the latest release/);
    assert.equal(sha(fs.readFileSync(r.exe)), before);
    // Even asked directly (the library), a lower version is refused without the explicit rollback flag.
    const { installRelease, fetchLatest } = await import("../src/update.ts");
    const env = { trust: TRUST, base: r.server.base, net: r.deps.net, tmpRoot: r.deps.tmpRoot };
    const rel = await fetchLatest(env);
    const dirs = r.deps.dirs!;
    await assert.rejects(installRelease({ env, dirs, platform: "linux", arch: "x64", exePath: r.exe, current: "0.3.0", check: async () => undefined, versionOf: realVersionOf, now: Date.now }, rel), /never go backwards/);
    assert.equal(sha(fs.readFileSync(r.exe)), before);
  } finally {
    cleanup(r);
  }
});

test("a pre-release is lower than the release you run, so it is never installed over it", async () => {
  const r = await rig({ current: "1.0.0" });
  try {
    makeRelease(r.rel, { version: "1.0.0-rc.5", assets: { [LINUX]: script("1.0.0-rc.5") } });
    assert.equal(await updateCommand(["--yes"], r.deps), 0);
    assert.equal(version(r.exe), "1.0.0");
  } finally {
    cleanup(r);
  }
});

test("an interrupted download leaves the old ggd working and nothing behind", async () => {
  const r = await rig();
  try {
    makeRelease(r.rel, { version: "0.3.0", assets: { [LINUX]: script("0.3.0", `# ${"x".repeat(20_000)}\n`) } });
    r.server.mode.assets = "cut";
    const before = sha(fs.readFileSync(r.exe));
    const code = await updateCommand(["--yes"], r.deps);
    assert.equal(code, 1, r.say());
    untouched(r, before);
    assert.deepEqual(r.calls, []);
    const state = r.deps.dirs!.state;
    assert.deepEqual(fs.readdirSync(state).filter((n) => n.startsWith("dl-")), [], "a download folder was left");
    // The next try, with the network back, goes through.
    r.server.mode.assets = undefined;
    assert.equal(await updateCommand(["--yes"], r.deps), 0, r.say());
    assert.equal(version(r.exe), "0.3.0");
  } finally {
    cleanup(r);
  }
});

test("http outside the loopback test mode, and a redirect to http, are refused", async () => {
  const net = realNet({ timeoutMs: 3000 });
  const d = tmp();
  await assert.rejects(net.download("http://127.0.0.1:9/x", path.join(d, "f"), { maxBytes: 10 }), /isn't https/);
  const server = http.createServer((_q, res) => res.writeHead(302, { location: "http://example.invalid/x" }).end());
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    await assert.rejects(realNet({ allowLoopbackHttp: true, timeoutMs: 3000 }).download(`http://127.0.0.1:${(server.address() as AddressInfo).port}/x`, path.join(d, "f"), { maxBytes: 10 }), /isn't https/);
  } finally {
    server.close();
  }
});

// ---------- the platform's signature ----------

/** A fake codesign and spctl: the test names which calls fail. */
function fakeMac(failWhen: (cmd: string, args: string[]) => boolean): { exec: Exec; calls: string[][] } {
  const calls: string[][] = [];
  return {
    calls,
    exec: async (cmd, args) => {
      calls.push([path.basename(cmd), ...args]);
      return failWhen(path.basename(cmd), args) ? { code: 3, out: "", err: "rejected" } : { code: 0, out: "", err: "" };
    },
  };
}

test("macOS: Developer ID team VL2TD4J8XF and notarization are required, with the install script's requirement", async () => {
  const good = fakeMac(() => false);
  await macCheck(TRUST, good.exec)("/x/ggd", "binary");
  assert.deepEqual(good.calls[0], ["codesign", "--verify", "--strict", "/x/ggd"]);
  assert.ok(good.calls[1].includes(`--test-requirement=${macRequirement("VL2TD4J8XF")}`));
  assert.equal(macRequirement("VL2TD4J8XF"), '=anchor apple generic and certificate leaf[subject.OU] = "VL2TD4J8XF" and notarized');
  // An app is checked deep, and Gatekeeper judges it; a disk image is assessed as an open document.
  const app = fakeMac(() => false);
  await macCheck(TRUST, app.exec)("/x/GlassGames.app", "app");
  assert.ok(app.calls.some((c) => c[0] === "codesign" && c.includes("--deep")));
  assert.ok(app.calls.some((c) => c[0] === "spctl" && c.includes("execute")));
  const dmg = fakeMac(() => false);
  await macCheck(TRUST, dmg.exec)("/x/g.dmg", "dmg");
  assert.ok(dmg.calls.some((c) => c[0] === "spctl" && c.includes("open")));
});

test("macOS: a wrong Team ID (the requirement fails), a broken signature and a Gatekeeper rejection are each refused", async () => {
  await assert.rejects(macCheck(TRUST, fakeMac((_c, a) => a.some((x) => x.startsWith("--test-requirement"))).exec)("/x/ggd", "binary"), (e: Error) => e instanceof Refused && /isn't signed by Drycraf's Developer ID \(VL2TD4J8XF\)/.test(e.message));
  await assert.rejects(macCheck(TRUST, fakeMac((c, a) => c === "codesign" && !a.some((x) => x.startsWith("--test-requirement"))).exec)("/x/ggd", "binary"), /codesign --verify fails/);
  await assert.rejects(macCheck(TRUST, fakeMac((c) => c === "spctl").exec)("/x/GlassGames.app", "app"), /Gatekeeper doesn't accept it/);
  await assert.rejects(macCheck(TRUST, fakeMac((c) => c === "spctl").exec)("/x/g.dmg", "dmg"), /Gatekeeper doesn't accept it/);
});

test("macOS: with the real codesign, a binary signed ad hoc (no Team ID) is refused", { skip: process.platform !== "darwin" }, async () => {
  const d = tmp();
  const f = path.join(d, "ggd");
  fs.copyFileSync("/usr/bin/true", f);
  execFileSync("/usr/bin/codesign", ["--force", "--sign", "-", f], { stdio: "ignore" });
  await assert.rejects(macCheck(PRODUCTION)(f, "binary"), (e: Error) => e instanceof Refused && /Developer ID/.test(e.message));
  fs.rmSync(d, { recursive: true, force: true });
});

test("a wrong platform signature stops an update before anything changes (macOS rules, through the command)", async () => {
  const r = await rig({ platform: "darwin" });
  try {
    r.deps.check = macCheck(TRUST, fakeMac((_c, a) => a.some((x) => x.startsWith("--test-requirement"))).exec);
    (r.deps as { arch: "arm64" | "x64" }).arch = "arm64";
    makeRelease(r.rel, { version: "0.3.0", assets: { "ggd-darwin-arm64": script("0.3.0") } });
    const before = sha(fs.readFileSync(r.exe));
    assert.equal(await updateCommand(["--yes"], r.deps), 1);
    assert.match(r.say(), /isn't signed by Drycraf's Developer ID/);
    untouched(r, before);
  } finally {
    cleanup(r);
  }
});

const psAnswer = (status: string, subject: string): Exec => async (cmd, args, o) => {
  assert.ok(/powershell\.exe$/i.test(cmd) && path.win32.isAbsolute(cmd), "PowerShell by absolute path");
  assert.equal(args.at(-1), AUTHENTICODE_SCRIPT);
  assert.ok(o?.env?.GGD_VERIFY_FILE, "the file goes in the environment, not the script");
  return { code: 0, out: JSON.stringify({ status, subject }), err: "" };
};

test("Windows: Authenticode must be Valid and Drycraf Inc.'s", async () => {
  const env = { SystemRoot: "C:\\Windows" };
  const check = (status: string, subject: string) => platformCheck(TRUST, "win32", psAnswer(status, subject), env)("C:\\Users\\x\\ggd.exe", "binary");
  await check("Valid", 'CN="Drycraf, Inc.", O="Drycraf, Inc.", L=Austin, S=Texas, C=US');
  await check("Valid", "CN=Drycraf Inc., O=Drycraf Inc., C=US");
  await assert.rejects(check("Valid", "CN=Evil Corp, O=Evil Corp, C=US"), /signed by CN=Evil Corp.*not Drycraf Inc\./);
  await assert.rejects(check("Valid", "CN=Not Drycraf Inc. Imitators, O=Imitators"), /not Drycraf Inc\./);
  await assert.rejects(check("HashMismatch", "CN=Drycraf Inc."), /HashMismatch/);
  await assert.rejects(check("NotSigned", ""), /NotSigned/);
  await assert.rejects(platformCheck(TRUST, "win32", async () => ({ code: 1, out: "", err: "x" }), env)("C:\\a.exe", "binary"), /couldn't read the Authenticode/);
  assert.deepEqual(subjectAttributes('CN="Drycraf, Inc.", O=Drycraf Inc., C=US'), [["CN", "Drycraf, Inc."], ["O", "Drycraf Inc."], ["C", "US"]]);
  assert.equal(signerMatches("CN=Imposter, OU=Drycraf Inc., O=Other", "Drycraf Inc."), false);
});

// ---------- rollback ----------

test("rollback returns to the previous ggd, and again goes forward", async () => {
  const r = await rig();
  try {
    makeRelease(path.join(r.rel, "v0.2.8"), { version: "0.2.8" });
    makeRelease(r.rel, { version: "0.3.0" });
    assert.equal(await updateCommand(["--yes"], r.deps), 0);
    assert.equal(version(r.exe), "0.3.0");
    r.deps.current = "0.3.0";
    r.calls.length = 0;
    assert.equal(await updateCommand(["--rollback"], r.deps), 0, r.say());
    assert.equal(version(r.exe), "0.2.8");
    assert.deepEqual(r.calls, ["bridge-restart"]);
    const dirs = r.deps.dirs!;
    assert.equal(readPrevious(dirs)!.version, "0.3.0");
    assert.deepEqual(fs.readdirSync(r.bin), ["ggd"]);
    // The automatic check doesn't offer the version just left.
    r.deps.current = "0.2.8";
    const f = await availability({ env: { trust: TRUST, base: r.server.base, net: r.deps.net, tmpRoot: r.deps.tmpRoot }, dirs, current: "0.2.8", settings: readSettings(dirs), process: r.deps.env, now: r.deps.now() + 1 });
    assert.equal(f.available, false);
    // Rolling back again goes forward.
    assert.equal(await updateCommand(["--rollback"], r.deps), 0, r.say());
    assert.equal(version(r.exe), "0.3.0");
  } finally {
    cleanup(r);
  }
});

test("rollback with nothing kept, or a kept file that was changed, is refused", async () => {
  const r = await rig();
  try {
    assert.equal(await updateCommand(["--rollback"], r.deps), 1);
    assert.match(r.say(), /no earlier version/);
    makeRelease(path.join(r.rel, "v0.2.8"), { version: "0.2.8" });
    makeRelease(r.rel, { version: "0.3.0" });
    await updateCommand(["--yes"], r.deps);
    r.deps.current = "0.3.0";
    const kept = path.join(r.deps.dirs!.state, "previous", "ggd");
    fs.appendFileSync(kept, "# changed\n");
    r.out.length = 0;
    assert.equal(await updateCommand(["--rollback"], r.deps), 1);
    assert.match(r.say(), /has changed since it was saved/);
    assert.equal(version(r.exe), "0.3.0");
  } finally {
    cleanup(r);
  }
});

// ---------- Windows: rename the running exe aside ----------

/** A fake file system with Windows' rule: a running exe can be renamed but not overwritten or deleted. */
function fakeWin(files: Record<string, string>, running: Set<string>, failRename?: (from: string, to: string) => boolean): Fsx & { files: Map<string, string>; running: Set<string> } {
  const f = new Map(Object.entries(files));
  const fsx = {
    files: f,
    running,
    exists: (p: string) => f.has(p),
    rename(a: string, b: string) {
      if (failRename?.(a, b)) throw new Error("EACCES");
      if (!f.has(a)) throw new Error("ENOENT");
      if (f.has(b) && running.has(b)) throw new Error("EPERM: the exe is running");
      f.set(b, f.get(a)!);
      f.delete(a);
      if (running.delete(a)) running.add(b);
    },
    copyFile(a: string, b: string) {
      if (running.has(b)) throw new Error("EBUSY");
      f.set(b, f.get(a)!);
    },
    rm(p: string) {
      if (running.has(p)) throw new Error("EBUSY");
      f.delete(p);
    },
    chmod() {},
    list: (dir: string) => [...f.keys()].filter((k) => path.win32.dirname(k) === dir).map((k) => path.win32.basename(k)),
  };
  return fsx;
}

const EXE = "C:\\Users\\a\\AppData\\Local\\Programs\\ggd\\ggd.exe";
const NEW = "C:\\Users\\a\\AppData\\Local\\Programs\\ggd\\.ggd.new.exe";

test("Windows: the running ggd.exe can't be overwritten, so it is renamed aside and the new one placed", () => {
  const fsx = fakeWin({ [EXE]: "old", [NEW]: "new" }, new Set([EXE]));
  assert.throws(() => fsx.rename(NEW, EXE), /running/, "the fake enforces the rule");
  const r = replaceExecutable(fsx, { target: EXE, staged: NEW, windows: true, stamp: "1700" });
  assert.equal(r.aside, `${EXE}${ASIDE}1700`);
  assert.equal(fsx.files.get(EXE), "new");
  assert.equal(fsx.files.get(r.aside!), "old");
  assert.ok(!fsx.files.has(NEW));
  // Next run: the old one is still running (the bridge), so it stays; once it exits it is removed.
  assert.equal(cleanAside(fsx, EXE), 0);
  assert.ok(fsx.files.has(r.aside!));
  fsx.running.clear();
  assert.equal(cleanAside(fsx, EXE), 1);
  assert.ok(!fsx.files.has(r.aside!));
  assert.equal(fsx.files.get(EXE), "new");
});

test("Windows: if the new exe can't be placed, the old one is moved back", () => {
  const fsx = fakeWin({ [EXE]: "old", [NEW]: "new" }, new Set([EXE]), (a, b) => a === NEW && b === EXE);
  assert.throws(() => replaceExecutable(fsx, { target: EXE, staged: NEW, windows: true, stamp: "1" }), /EACCES/);
  assert.equal(fsx.files.get(EXE), "old");
  assert.ok(fsx.running.has(EXE));
  assert.deepEqual([...fsx.files.keys()].sort(), [EXE, NEW].sort());
});

test("Windows: if even moving the old one back fails, the message says where it is", () => {
  const fsx = fakeWin({ [EXE]: "old", [NEW]: "new" }, new Set(), (_a, b) => b === EXE);
  assert.throws(() => replaceExecutable(fsx, { target: EXE, staged: NEW, windows: true, stamp: "9" }), /couldn't move the old one back from .*\.old-9/);
});

test("Mac and Linux: one rename over the old file, while the old one runs", () => {
  const d = tmp();
  const exe = path.join(d, "ggd");
  const staged = path.join(d, ".ggd.new");
  fs.writeFileSync(exe, script("1.0.0"), { mode: 0o755 });
  fs.writeFileSync(staged, script("1.1.0"), { mode: 0o755 });
  assert.deepEqual(replaceExecutable(realFsx, { target: exe, staged, windows: false, stamp: "1" }), {});
  assert.equal(version(exe), "1.1.0");
  assert.deepEqual(fs.readdirSync(d), ["ggd"]);
  fs.rmSync(d, { recursive: true, force: true });
});

// ---------- who updates this ggd ----------

test("a ggd inside an app bundle, or beside GlassGames.exe, is the app's to update", () => {
  assert.equal(installKind({ packaged: true, platform: "darwin", exePath: "/Applications/GlassGames.app/Contents/Helpers/ggd" }), "app");
  assert.equal(installKind({ packaged: true, platform: "darwin", exePath: "/Users/a/.local/bin/ggd" }), "standalone");
  assert.equal(installKind({ packaged: true, platform: "win32", exePath: "C:\\P\\ggd\\ggd.exe", exists: (p) => p === "C:\\P\\ggd\\GlassGames.exe" }), "app");
  assert.equal(installKind({ packaged: true, platform: "win32", exePath: "C:\\P\\ggd\\ggd.exe", exists: () => false }), "standalone");
  assert.equal(installKind({ packaged: false, platform: "linux", exePath: "/usr/bin/node" }), "source");
});

test("ggd update inside an app says so and changes nothing", async () => {
  const r = await rig();
  try {
    r.deps.platform = "darwin";
    r.deps.exePath = "/Applications/GlassGames.app/Contents/Helpers/ggd";
    makeRelease(r.rel, { version: "0.3.0" });
    assert.equal(await updateCommand(["--yes"], r.deps), 0);
    assert.match(r.say(), /part of the GlassGames app, which updates it/);
    assert.equal(version(r.exe), "0.2.8");
  } finally {
    cleanup(r);
  }
});

// ---------- once a day, and opt-outs ----------

test("the check looks once a day, remembers a failure, and obeys the settings and GGD_NO_UPDATE_CHECK", async () => {
  const r = await rig();
  try {
    makeRelease(r.rel, { version: "0.3.0" });
    const dirs = r.deps.dirs!;
    const env = { trust: TRUST, base: r.server.base, net: r.deps.net, tmpRoot: r.deps.tmpRoot };
    const ask = (now: number, o: { settings?: { autoCheck: boolean; autoInstall: boolean }; process?: NodeJS.ProcessEnv; force?: boolean } = {}) =>
      availability({ env, dirs, current: "0.2.8", settings: o.settings ?? readSettings(dirs), process: o.process ?? {}, now, ...(o.force ? { force: true } : {}) });
    const T = 1_800_000_000_000;
    const a = await ask(T);
    assert.deepEqual([a.source, a.available], ["network", true]);
    const hits = r.server.hits.length;
    const b = await ask(T + 3_600_000);
    assert.deepEqual([b.source, b.available], ["cache", true]);
    assert.equal(r.server.hits.length, hits, "the cache must not touch the network");
    assert.equal(cachedAvailability({ dirs, current: "0.2.8" }).available, true);
    const c = await ask(T + 25 * 3_600_000);
    assert.equal(c.source, "network");
    assert.ok(r.server.hits.length > hits);
    // Opt-outs: nothing is fetched, though a person's own --check (force) still looks.
    const n = r.server.hits.length;
    assert.equal((await ask(T + 99 * 3_600_000, { settings: { autoCheck: false, autoInstall: false } })).source, "disabled");
    assert.equal((await ask(T + 99 * 3_600_000, { process: { GGD_NO_UPDATE_CHECK: "1" } })).source, "disabled");
    assert.equal(r.server.hits.length, n);
    assert.equal((await ask(T + 99 * 3_600_000, { process: { GGD_NO_UPDATE_CHECK: "1" }, force: true })).source, "network");
    // A failure (server gone) is remembered for the day, not retried on every command.
    r.server.close();
    fs.rmSync(path.join(dirs.state, "check.json"));
    const f1 = await ask(T + 200 * 3_600_000);
    assert.equal(f1.source, "failed");
    assert.ok(readCache(dirs)!.error);
    const f2 = await ask(T + 200 * 3_600_000 + 1000);
    assert.equal(f2.source, "cache");
  } finally {
    cleanup(r);
  }
});

test("settings: on by default for the check, off for installing; written and read back", async () => {
  const r = await rig();
  try {
    assert.equal(await updateCommand(["settings", "--json"], r.deps), 0);
    assert.deepEqual([JSON.parse(r.out.at(-1)!).autoCheck, JSON.parse(r.out.at(-1)!).autoInstall], [true, false]);
    assert.equal(await updateCommand(["settings", "--auto-check", "off", "--auto-install", "on", "--json"], r.deps), 0);
    const j = JSON.parse(r.out.at(-1)!);
    assert.deepEqual([j.autoCheck, j.autoInstall, j.effective.autoInstall], [false, true, false], "installing needs checking");
    assert.deepEqual(readSettings(r.deps.dirs!), { autoCheck: false, autoInstall: true });
    assert.deepEqual(parseUpdateArgs(["--check", "--json"]), { check: true, yes: false, json: true, rollback: false, auto: false, ifDue: false, install: false });
    assert.throws(() => parseUpdateArgs(["--auto-check", "maybe"]), /on or off/);
    assert.throws(() => parseUpdateArgs(["--pubkey", "x"]), /doesn't know/);
  } finally {
    cleanup(r);
  }
});

// ---------- the studio on this computer ----------

test("presence: only sessions seen in the last 20 seconds count", () => {
  const now = 1_000_000;
  const text = [{ name: "Ana", at: now - 5000 }, { name: "Bo", at: now - 30_000 }, { login: "cy@github", at: now - 1000 }].map((p) => JSON.stringify(p)).join("\n") + "\nnot json\n";
  assert.deepEqual(parsePresence(text, now), ["Ana", "cy@github"]);
});

test("a hosted studio is rebuilt by the new ggd: at once when nobody is in it", async () => {
  const r = await rig({ hosting: true, connected: [] });
  try {
    makeRelease(r.rel, { version: "0.3.0" });
    assert.equal(await updateCommand([], r.deps), 0, r.say());
    assert.deepEqual(r.calls, ["bridge-restart", "studio-up"]);
  } finally {
    cleanup(r);
  }
});

test("with people in the studio and no --yes, ggd updates but leaves the studio and says who", async () => {
  const r = await rig({ hosting: true, connected: ["Ana", "Bo"] });
  try {
    makeRelease(r.rel, { version: "0.3.0" });
    assert.equal(await updateCommand([], r.deps), 0);
    assert.equal(version(r.exe), "0.3.0");
    assert.deepEqual(r.calls, ["bridge-restart"]);
    assert.match(r.say(), /still runs the older code \(Ana, Bo connected\)/);
  } finally {
    cleanup(r);
  }
});

test("--yes rebuilds it and says plainly who is dropped; a yes at the prompt does too; a no doesn't", async () => {
  let r = await rig({ hosting: true, connected: ["Ana"] });
  try {
    makeRelease(r.rel, { version: "0.3.0" });
    assert.equal(await updateCommand(["--yes"], r.deps), 0);
    assert.deepEqual(r.calls, ["bridge-restart", "studio-up"]);
    assert.match(r.say(), /Rebuilding the shared studio now \(--yes\): Ana will be dropped/);
  } finally {
    cleanup(r);
  }
  r = await rig({ hosting: true, connected: ["Ana"], interactive: true, answer: "y" });
  try {
    makeRelease(r.rel, { version: "0.3.0" });
    assert.equal(await updateCommand([], r.deps), 0);
    assert.deepEqual(r.calls.filter((c) => !c.startsWith("ask:")), ["bridge-restart", "studio-up"]);
    assert.ok(r.calls.some((c) => c.startsWith("ask:")));
  } finally {
    cleanup(r);
  }
  r = await rig({ hosting: true, connected: undefined, interactive: true, answer: "n" });
  try {
    makeRelease(r.rel, { version: "0.3.0" });
    assert.equal(await updateCommand([], r.deps), 0);
    assert.ok(!r.calls.includes("studio-up"));
    assert.match(r.say(), /who is connected can't be told/);
  } finally {
    cleanup(r);
  }
});

test("--auto installs only when the setting is on and nobody is connected", async () => {
  const run = async (o: Parameters<typeof rig>[0], on: boolean) => {
    const r = await rig(o);
    makeRelease(r.rel, { version: "0.3.0" });
    if (on) writeSettings(r.deps.dirs!, { autoCheck: true, autoInstall: true });
    const code = await updateCommand(["--auto", "--json"], r.deps);
    const res = { code, v: version(r.exe), calls: r.calls, json: JSON.parse(r.out.at(-1)!) };
    cleanup(r);
    return res;
  };
  const off = await run({ hosting: false }, false);
  assert.deepEqual([off.v, off.json.updated, off.json.reason], ["0.2.8", false, "auto-install is off"]);
  const busy = await run({ hosting: true, connected: ["Ana"] }, true);
  assert.deepEqual([busy.v, busy.json.reason], ["0.2.8", "people are connected"]);
  const unknown = await run({ hosting: true, connected: undefined }, true);
  assert.deepEqual([unknown.v, unknown.json.reason], ["0.2.8", "can't tell who is connected"]);
  const ok = await run({ hosting: true, connected: [] }, true);
  assert.deepEqual([ok.v, ok.json.updated, ok.calls], ["0.3.0", true, ["bridge-restart", "studio-up"]]);
  const plain = await run({ hosting: false }, true);
  assert.deepEqual([plain.v, plain.json.updated], ["0.3.0", true]);
});

test("GGD_NO_UPDATE_CHECK stops --auto and --if-due from touching the network", async () => {
  const r = await rig();
  try {
    makeRelease(r.rel, { version: "0.3.0" });
    r.deps.env.GGD_NO_UPDATE_CHECK = "1";
    assert.equal(await updateCommand(["--if-due", "--json"], r.deps), 0);
    assert.equal(JSON.parse(r.out.at(-1)!).source, "disabled");
    assert.equal(r.server.hits.length, 0);
  } finally {
    cleanup(r);
  }
});

// ---------- the apps' updates (staged for the app to swap in) ----------

test("Windows app update: the MSI is fetched, hashed and checked for Drycraf Inc., then staged", async () => {
  const msi = Buffer.from("fake msi bytes");
  const r = await rig({ platform: "win32", exec: psAnswer("Valid", "CN=Drycraf Inc., O=Drycraf Inc.") });
  try {
    r.deps.env.SystemRoot = "C:\\Windows";
    makeRelease(r.rel, { version: "0.3.0", assets: { [WIN]: "x", "ggd-win-x64.msi": msi } });
    assert.equal(await updateCommand(["app", "--json"], r.deps), 0, r.say());
    const j = JSON.parse(r.out.at(-1)!);
    assert.deepEqual([j.kind, j.version, j.available], ["win-msi", "0.3.0", true]);
    assert.equal(fs.readFileSync(j.staged).toString(), "fake msi bytes");
  } finally {
    cleanup(r);
  }
  const bad = await rig({ platform: "win32", exec: psAnswer("Valid", "CN=Evil") });
  try {
    bad.deps.env.SystemRoot = "C:\\Windows";
    makeRelease(bad.rel, { version: "0.3.0", assets: { [WIN]: "x", "ggd-win-x64.msi": msi } });
    assert.equal(await updateCommand(["app", "--json"], bad.deps), 1);
    assert.match(JSON.parse(bad.out.at(-1)!).error, /not Drycraf Inc\./);
    assert.ok(!fs.existsSync(path.join(bad.deps.dirs!.state, "staged", "ggd-win-x64.msi")));
  } finally {
    cleanup(bad);
  }
});

test("the app's own automatic update (--auto) stages only with the setting on and nobody connected", async () => {
  const msi = Buffer.from("m");
  for (const [on, connected, staged] of [[false, [], false], [true, ["Ana"], false], [true, [], true]] as const) {
    const r = await rig({ platform: "win32", hosting: true, connected: [...connected], exec: psAnswer("Valid", "CN=Drycraf Inc., O=Drycraf Inc.") });
    try {
      r.deps.env.SystemRoot = "C:\\Windows";
      makeRelease(r.rel, { version: "0.3.0", assets: { [WIN]: "x", "ggd-win-x64.msi": msi } });
      if (on) writeSettings(r.deps.dirs!, { autoCheck: true, autoInstall: true });
      assert.equal(await updateCommand(["app", "--auto", "--json"], r.deps), 0, r.say());
      const j = JSON.parse(r.out.at(-1)!);
      assert.equal(j.staged !== null, staged, JSON.stringify(j));
      if (!staged) assert.ok(j.reason);
    } finally {
      cleanup(r);
    }
  }
});

/** hdiutil, ditto and PlistBuddy, faked over real folders: "mounting" copies a prepared app into the mount point. */
function fakeMounts(appVersion: string, signedBy: (stage: "dmg" | "image-app" | "staged-app") => boolean): { exec: Exec; calls: string[] } {
  const calls: string[] = [];
  let mnt = "";
  return {
    calls,
    exec: async (cmd, args) => {
      const name = path.basename(cmd);
      calls.push(name);
      if (name === "hdiutil" && args[0] === "attach") {
        mnt = args[args.indexOf("-mountpoint") + 1];
        const app = path.join(mnt, "GlassGames.app", "Contents");
        fs.mkdirSync(app, { recursive: true });
        fs.writeFileSync(path.join(app, "Info.plist"), appVersion);
        return { code: 0, out: "", err: "" };
      }
      if (name === "hdiutil") return { code: 0, out: "", err: "" };
      if (name === "ditto") {
        fs.cpSync(args[0], args[1], { recursive: true });
        return { code: 0, out: "", err: "" };
      }
      if (name === "PlistBuddy") return { code: 0, out: `${fs.readFileSync(args[2], "utf8")}\n`, err: "" };
      // codesign and spctl
      const target = args.at(-1)!;
      const stage = target.endsWith(".dmg") ? "dmg" : target.startsWith(mnt) && mnt ? "image-app" : "staged-app";
      return signedBy(stage) ? { code: 0, out: "", err: "" } : { code: 3, out: "", err: "rejected" };
    },
  };
}

test("Mac app update: the disk image is checked, mounted, the app inside checked, copied, checked again, and the image detached", async () => {
  const mounts = fakeMounts("0.3.0", () => true);
  const r = await rig({ platform: "darwin", exec: mounts.exec });
  try {
    (r.deps as { arch: "arm64" | "x64" }).arch = "arm64";
    makeRelease(r.rel, { version: "0.3.0", assets: { "ggd-darwin-arm64": script("0.3.0"), "ggd-darwin-arm64.dmg": "fake dmg" } });
    assert.equal(await updateCommand(["app", "--json"], r.deps), 0, r.say());
    const j = JSON.parse(r.out.at(-1)!);
    assert.deepEqual([j.kind, j.version], ["mac-app", "0.3.0"]);
    assert.ok(fs.existsSync(path.join(j.staged, "Contents", "Info.plist")));
    assert.equal(mounts.calls.filter((c) => c === "hdiutil").length, 2, "attached and detached");
    assert.ok(mounts.calls.indexOf("codesign") < mounts.calls.indexOf("hdiutil"), "the image is checked before it is opened");
  } finally {
    cleanup(r);
  }
});

test("Mac app update: an app with the wrong Team ID, or the wrong version inside, is refused, and the image still detached", async () => {
  for (const [version, signed, expect] of [["0.3.0", (s: string) => s !== "image-app", /isn't signed by Drycraf's Developer ID|codesign/], ["0.2.9", () => true, /is version 0\.2\.9, not 0\.3\.0/]] as const) {
    const mounts = fakeMounts(version, signed);
    const r = await rig({ platform: "darwin", exec: mounts.exec });
    try {
      (r.deps as { arch: "arm64" | "x64" }).arch = "arm64";
      makeRelease(r.rel, { version: "0.3.0", assets: { "ggd-darwin-arm64": script("0.3.0"), "ggd-darwin-arm64.dmg": "fake dmg" } });
      // codesign fails (with the team requirement) for the app inside the image
      assert.equal(await updateCommand(["app", "--json"], r.deps), 1);
      assert.match(JSON.parse(r.out.at(-1)!).error, expect);
      assert.ok(mounts.calls.filter((c) => c === "hdiutil").length >= 2, "detached");
      assert.ok(!fs.existsSync(path.join(r.deps.dirs!.state, "staged", "GlassGames.app")), "nothing staged");
    } finally {
      cleanup(r);
    }
  }
});

// ---------- the pieces other commands show ----------

test("host status shows the ggd version and a known newer release; doctor and the joiner's note use the same words", () => {
  const input = { service: { running: true, answers: true, where: "127.0.0.1:8791", loaded: "running" }, docker: { up: true }, container: { state: "running" as const, image: "glassgames:0.2.8" }, people: 1, enabled: true, now: 0 };
  const plain = buildStatus({ ...input, ggd: { version: "0.2.8" } });
  assert.match(plain.lines[0], /^ggd\s+0\.2\.8$/);
  assert.deepEqual(plain.json.ggd, { version: "0.2.8", updateAvailable: false });
  assert.equal((plain.json.container as { version: string }).version, "0.2.8");
  const newer = buildStatus({ ...input, ggd: { version: "0.2.8", latest: "0.3.0" } });
  assert.match(newer.lines[0], /0\.3\.0 is available: ggd update/);
  assert.deepEqual(newer.json.ggd, { version: "0.2.8", updateAvailable: true, latest: "0.3.0" });
  assert.equal("ggd" in buildStatus(input).json, false);
});

test("a joiner whose ggd is older than the studio's is told to run ggd update", () => {
  const door = 'The studio needs a terminal. In Rex: rex split -b "$REX_BLOCK" --split=right --ratio 60 -- ggd studio\nGlassGames studio 0.3.0\n';
  assert.match(studioNewerNote(door, "0.2.8")!, /studio runs GlassGames 0\.3\.0 and this ggd is 0\.2\.8: run ggd update/);
  assert.equal(studioNewerNote(door, "0.3.0"), undefined);
  assert.equal(studioNewerNote(door, "0.3.1"), undefined);
  assert.equal(studioNewerNote("The studio needs a terminal.\n", "0.1.0"), undefined, "an older studio says nothing");
});

test("the bridge service restarts the way each platform restarts it", () => {
  const calls: string[][] = [];
  const exec = (cmd: string, args: string[]) => (calls.push([path.win32.basename(cmd), ...args]), "Ready");
  const env = { SystemRoot: "C:\\Windows" };
  assert.equal(restart({ platform: "linux", exec: (c, a) => (calls.push([c, ...a]), "active\n") }), "restarted");
  assert.deepEqual(calls.at(-1), ["systemctl", "--user", "restart", "glassgames-bridge.service"]);
  assert.equal(restart({ platform: "win32", exec, env, sleep: () => undefined }), "restarted");
  assert.deepEqual(calls.at(-1)!.slice(0, 3), ["schtasks.exe", "/Run", "/TN"]);
  const home = tmp();
  assert.equal(restart({ platform: "darwin", home, exec }), "not installed");
  fs.mkdirSync(path.join(home, "Library", "LaunchAgents"), { recursive: true });
  fs.writeFileSync(path.join(home, "Library", "LaunchAgents", "dev.glassgames.bridge.plist"), "x");
  assert.equal(restart({ platform: "darwin", home, exec }), "restarted");
  assert.deepEqual(calls.at(-1)!.slice(0, 3), ["launchctl", "kickstart", "-k"]);
  fs.rmSync(home, { recursive: true, force: true });
});

// ---------- review fixes ----------

import { noteSeen, proofDir, readRollbackMarker } from "../src/update.ts";
import { parsePresenceReport, PRESENCE_SCRIPT, safeWinPath, upgradeLine } from "../src/update_cmd.ts";

const WINENV = { SystemRoot: "C:\\Windows" };

test("rollback: a planted previous and a planted previous.json are refused, and never run (Linux needs the signed list)", async () => {
  const r = await rig();
  try {
    const sentinel = path.join(r.root, "ran");
    const dirs = r.deps.dirs!;
    fs.mkdirSync(path.join(dirs.state, "previous"), { recursive: true });
    const evil = script("0.2.8", `touch "${sentinel}"\n`);
    fs.writeFileSync(path.join(dirs.state, "previous", "ggd"), evil, { mode: 0o755 });
    fs.writeFileSync(path.join(dirs.state, "previous", "previous.json"), JSON.stringify({ version: "0.2.8", sha256: sha(evil), savedAt: 1 }));
    const before = sha(fs.readFileSync(r.exe));
    assert.equal(await updateCommand(["--rollback"], r.deps), 1);
    assert.match(r.say(), /no signed record of the kept earlier ggd/);
    assert.ok(!fs.existsSync(sentinel), "the planted file was run");
    untouched(r, before);
  } finally {
    cleanup(r);
  }
});

test("rollback: a kept file that doesn't match its signed list is refused unrun, even with a matching previous.json", async () => {
  const r = await rig();
  try {
    makeRelease(path.join(r.rel, "v0.2.8"), { version: "0.2.8" });
    makeRelease(r.rel, { version: "0.3.0" });
    assert.equal(await updateCommand(["--yes"], r.deps), 0);
    r.deps.current = "0.3.0";
    const sentinel = path.join(r.root, "ran");
    const dirs = r.deps.dirs!;
    const evil = script("0.2.8", `touch "${sentinel}"\n`);
    fs.writeFileSync(path.join(dirs.state, "previous", "ggd"), evil, { mode: 0o755 });
    fs.writeFileSync(path.join(dirs.state, "previous", "previous.json"), JSON.stringify({ version: "0.2.8", sha256: sha(evil), savedAt: 1 }));
    assert.equal(await updateCommand(["--rollback"], r.deps), 1);
    assert.match(r.say(), /doesn't match the signed list kept for it|no signed record/);
    assert.ok(!fs.existsSync(sentinel));
    assert.equal(version(r.exe), "0.3.0");
  } finally {
    cleanup(r);
  }
});

test("rollback: on a Mac the kept ggd must pass the Developer ID check before it is run, and the check sees the file that would be installed", async () => {
  const r = await rig({ platform: "darwin" });
  try {
    (r.deps as { arch: "arm64" | "x64" }).arch = "arm64";
    const sentinel = path.join(r.root, "ran");
    r.deps.check = macCheck(TRUST, fakeMac(() => false).exec);
    fs.writeFileSync(r.exe, script("0.2.8", `touch "${sentinel}"\n`), { mode: 0o755 });
    makeRelease(path.join(r.rel, "v0.2.8"), { version: "0.2.8", assets: { "ggd-darwin-arm64": script("0.2.8", `touch "${sentinel}"\n`) } });
    makeRelease(r.rel, { version: "0.3.0", assets: { "ggd-darwin-arm64": script("0.3.0") } });
    assert.equal(await updateCommand(["--yes"], r.deps), 0, r.say());
    r.deps.current = "0.3.0";
    fs.rmSync(sentinel, { force: true });
    const seen: string[] = [];
    const bad = fakeMac((_c, a) => (seen.push(a.at(-1)!), a.some((x) => x.startsWith("--test-requirement"))));
    r.deps.check = macCheck(TRUST, bad.exec);
    assert.equal(await updateCommand(["--rollback"], r.deps), 1);
    assert.match(r.say(), /isn't signed by Drycraf's Developer ID/);
    assert.ok(!fs.existsSync(sentinel), "an unverified kept ggd was run");
    assert.ok(seen.every((f) => path.basename(f).startsWith(".ggd.new.")), `checked ${seen.join(", ")}`);
    assert.equal(version(r.exe), "0.3.0");
  } finally {
    cleanup(r);
  }
});

test("rollback leaves a marker the apps read, and a new update clears it", async () => {
  const r = await rig();
  try {
    makeRelease(path.join(r.rel, "v0.2.8"), { version: "0.2.8" });
    makeRelease(r.rel, { version: "0.3.0" });
    await updateCommand(["--yes"], r.deps);
    r.deps.current = "0.3.0";
    assert.equal(readRollbackMarker(r.deps.dirs!), undefined);
    assert.equal(await updateCommand(["--rollback"], r.deps), 0, r.say());
    assert.deepEqual([readRollbackMarker(r.deps.dirs!)?.from, readRollbackMarker(r.deps.dirs!)?.to], ["0.3.0", "0.2.8"]);
    r.deps.current = "0.2.8";
    assert.equal(await updateCommand(["--yes"], r.deps), 0, r.say());
    assert.equal(readRollbackMarker(r.deps.dirs!), undefined);
  } finally {
    cleanup(r);
  }
});

test("the new ggd is downloaded to the file that is renamed into place, made new: a planted link there is never written through", async () => {
  const r = await rig();
  try {
    makeRelease(r.rel, { version: "0.3.0" });
    const victim = path.join(r.root, "victim");
    fs.writeFileSync(victim, "keep me");
    fs.symlinkSync(victim, path.join(r.bin, `.ggd.new.${process.pid}`));
    assert.equal(await updateCommand(["--yes"], r.deps), 1);
    assert.equal(fs.readFileSync(victim, "utf8"), "keep me");
    assert.equal(version(r.exe), "0.2.8");
    // What the platform check and the version look were given is that same staged file.
    const seen: string[] = [];
    const r2 = await rig();
    try {
      makeRelease(r2.rel, { version: "0.3.0" });
      r2.deps.check = async (f) => void seen.push(f);
      const orig = r2.deps.versionOf;
      r2.deps.versionOf = async (f) => (seen.push(f), orig(f));
      assert.equal(await updateCommand(["--yes"], r2.deps), 0);
      assert.equal(seen.length, 2);
      assert.ok(seen.every((f) => path.dirname(f) === r2.bin && path.basename(f).startsWith(".ggd.new.")), seen.join(", "));
    } finally {
      cleanup(r2);
    }
  } finally {
    cleanup(r);
  }
});

test("a replayed older signed list is refused once a newer one has been seen", async () => {
  const r = await rig();
  try {
    const dirs = r.deps.dirs!;
    const env = { trust: TRUST, base: r.server.base, net: r.deps.net, tmpRoot: r.deps.tmpRoot };
    const ask = () => availability({ env, dirs, current: "0.2.8", settings: readSettings(dirs), process: {}, now: r.deps.now(), force: true });
    makeRelease(r.rel, { version: "0.3.0", published: "2026-12-20T00:00:00Z" });
    assert.equal((await ask()).latest?.version, "0.3.0");
    makeRelease(r.rel, { version: "0.2.9", published: "2026-12-01T00:00:00Z" });
    await assert.rejects(ask(), /older than 0\.3\.0.*replayed/);
    assert.equal(readCache(dirs)!.highest!.version, "0.3.0");
    assert.throws(() => noteSeen({ version: "0.3.0", published: "2026-12-20T00:00:00Z" }, { version: "0.3.0", tag: "v0.3.0", notes: "", notesUrl: "", published: "2026-12-10T00:00:00Z" }), /replayed/);
    // The installing path checks it too.
    assert.equal(await updateCommand(["--yes"], r.deps), 1);
    assert.match(r.say(), /replayed/);
  } finally {
    cleanup(r);
  }
});

test("release.json carries a signed published time, which survives validation", async () => {
  const { validRelease } = await import("../src/update.ts");
  assert.equal(validRelease({ version: "0.3.0", tag: "v0.3.0", published: "2026-12-20T10:00:00Z" }).published, "2026-12-20T10:00:00.000Z");
  assert.equal(validRelease({ version: "0.3.0", tag: "v0.3.0", published: "yesterday" }).published, undefined);
});

test("signer: an escaped comma can't smuggle an organization, one O is required, and an issuer or thumbprint can be pinned", async () => {
  assert.equal(signerMatches("CN=Evil\\, O=Drycraf Inc., O=Evil LLC", "Drycraf Inc."), false);
  assert.deepEqual(subjectAttributes("CN=Evil\\, O=Drycraf Inc., O=Evil LLC"), [["CN", "Evil, O=Drycraf Inc."], ["O", "Evil LLC"]]);
  assert.equal(signerMatches('CN=Evil, O="Drycraf Inc.", O=Evil LLC', "Drycraf Inc."), false, "two organizations");
  assert.equal(signerMatches("CN=Drycraf Inc., C=US", "Drycraf Inc."), false, "a common name alone is not the organization");
  assert.equal(signerMatches('CN=Anything, O="Drycraf, Inc.", C=US', "Drycraf Inc."), true);
  const answer = (subject: string, issuer: string, thumbprint: string): Exec => async () => ({ code: 0, out: JSON.stringify({ status: "Valid", subject, issuer, thumbprint }), err: "" });
  const subject = "CN=Drycraf Inc., O=Drycraf Inc.";
  const pinned: Trust = { ...TRUST, winIssuers: ["Signing Service CA"], winThumbprints: ["AABB"] };
  const run = (t: Trust, issuer: string, tp: string) => winCheck(t, answer(subject, issuer, tp), WINENV)("C:\\a\\x.exe", "binary");
  await run(pinned, "CN=Root, O=Signing Service CA", "aabb");
  await assert.rejects(run(pinned, "CN=Root, O=Other CA", "AABB"), /not a trusted issuer/);
  await assert.rejects(run(pinned, "CN=Root\\, O=Signing Service CA, O=Other CA", "AABB"), /not a trusted issuer/);
  await assert.rejects(run(pinned, "CN=Root, O=Signing Service CA", "CCDD"), /isn't one of the trusted ones/);
});

test("presence: read against the container's clock, so a host clock that is off changes nothing", () => {
  const cont = 1_900_000_000_000;
  const report = (clock: number) => `clock:${clock}\npresence:ok\n${JSON.stringify({ name: "Ana", at: cont - 5000 })}\n${JSON.stringify({ name: "Bo", at: cont - 60_000 })}\n`;
  assert.deepEqual(parsePresenceReport(report(cont)), ["Ana"]);
  // The host's own Date.now() is minutes away from the container's: the report still reads right (it never looks at it).
  assert.notEqual(Date.now(), cont);
  assert.deepEqual(parsePresenceReport(report(cont + 40_000)), [], "the same files are stale by a later container clock");
  assert.ok(PRESENCE_SCRIPT.includes("date +%s%3N"), "the script reads the container's clock");
});

test("presence: nothing, no clock, a failed find, or a missing folder with studio processes is 'can't tell'; only plain absence is nobody", () => {
  const cont = 1_900_000_000_000;
  assert.equal(parsePresenceReport(""), undefined);
  assert.equal(parsePresenceReport("presence:ok\n"), undefined, "no clock");
  assert.equal(parsePresenceReport(`clock:${cont}\n`), undefined, "no folder line");
  assert.equal(parsePresenceReport(`clock:${cont}\npresence:error\n`), undefined, "find failed");
  assert.equal(parsePresenceReport(`clock:${cont}\npresence:none\nsessions:2\n`), undefined);
  assert.equal(parsePresenceReport(`clock:${cont}\npresence:none\nsessions:x\n`), undefined);
  assert.deepEqual(parsePresenceReport(`clock:${cont}\npresence:none\nsessions:0\n`), []);
  assert.deepEqual(parsePresenceReport(`clock:${cont}\npresence:ok\n`), [], "a readable folder with nobody fresh in it");
});

test("a stale read doesn't decide: presence is read again right before the rebuild and before an automatic bridge restart", async () => {
  // Before the download nobody is there; by the rebuild, Ana is.
  let r = await rig({ hosting: true, connectedSeq: [[], ["Ana"]] });
  try {
    makeRelease(r.rel, { version: "0.3.0" });
    assert.equal(await updateCommand([], r.deps), 0, r.say());
    assert.ok(!r.calls.includes("studio-up"), "rebuilt on a stale read");
    assert.match(r.say(), /still runs the older code \(Ana connected\)/);
    assert.ok(r.reads.length >= 2);
  } finally {
    cleanup(r);
  }
  r = await rig({ hosting: true, connectedSeq: [[], ["Ana"]] });
  try {
    makeRelease(r.rel, { version: "0.3.0" });
    writeSettings(r.deps.dirs!, { autoCheck: true, autoInstall: true });
    assert.equal(await updateCommand(["--auto", "--json"], r.deps), 0, r.say());
    assert.equal(version(r.exe), "0.3.0");
    assert.deepEqual(r.calls, [], "an automatic run restarted the bridge or the studio with someone in it");
    assert.equal(JSON.parse(r.out.at(-1)!).bridge, "deferred");
  } finally {
    cleanup(r);
  }
  // Can't tell at the last look: the same.
  r = await rig({ hosting: true, connectedSeq: [[], undefined] });
  try {
    makeRelease(r.rel, { version: "0.3.0" });
    writeSettings(r.deps.dirs!, { autoCheck: true, autoInstall: true });
    await updateCommand(["--auto", "--json"], r.deps);
    assert.deepEqual(r.calls, []);
  } finally {
    cleanup(r);
  }
});

test("the app's --auto update re-checks presence after the download, and holds back if someone has come in", async () => {
  const r = await rig({ platform: "win32", hosting: true, connectedSeq: [[], ["Ana"]], exec: psAnswer("Valid", "CN=Drycraf Inc., O=Drycraf Inc.") });
  try {
    r.deps.env.SystemRoot = "C:\\Windows";
    makeRelease(r.rel, { version: "0.3.0", assets: { [WIN]: "x", "ggd-win-x64.msi": Buffer.from("m") } });
    writeSettings(r.deps.dirs!, { autoCheck: true, autoInstall: true });
    assert.equal(await updateCommand(["app", "--auto", "--install", "--json"], r.deps), 0, r.say());
    const j = JSON.parse(r.out.at(-1)!);
    assert.deepEqual([j.staged, j.installing, j.reason], [null, false, "people are connected"]);
    assert.deepEqual(r.calls.filter((c) => c.startsWith("launch:")), []);
  } finally {
    cleanup(r);
  }
});

test("Windows --install: ggd verifies the MSI (twice, at the path msiexec opens) and starts the installer itself; the app only quits", async () => {
  let checks = 0;
  const r = await rig({ platform: "win32", exec: async (cmd, args, o) => (checks++, psAnswer("Valid", "CN=Drycraf Inc., O=Drycraf Inc.")(cmd, args, o)) });
  try {
    r.deps.env.SystemRoot = "C:\\Windows";
    r.deps.fsx = { ...realFsx, exists: (p) => /GlassGames\.exe$/.test(p) || fs.existsSync(p) };
    makeRelease(r.rel, { version: "0.3.0", assets: { [WIN]: "x", "ggd-win-x64.msi": Buffer.from("msi bytes") } });
    assert.equal(await updateCommand(["app", "--install", "--json"], r.deps), 0, r.say());
    const j = JSON.parse(r.out.at(-1)!);
    assert.deepEqual([j.installing, j.staged], [true, null]);
    assert.ok(checks >= 3, `Authenticode was read ${checks} times`);
    const launch = r.calls.find((c) => c.startsWith("launch:"))!;
    assert.match(launch, /^launch:C:\\Windows\\System32\\cmd\.exe\|\/d \/c "start "" \/wait "C:\\Windows\\System32\\msiexec\.exe" \/i ".*ggd-win-x64\.msi" \/qn \/norestart & ".*ggd" bridge restart --if-idle & start "" ".*GlassGames\.exe""$/);
    assert.ok(launch.includes(path.join(r.deps.dirs!.state, "staged")), "run from ggd's own staging folder");
  } finally {
    cleanup(r);
  }
  // A wrong signer: nothing is started. Not a Windows app (no GlassGames.exe): refused. Not Windows: refused.
  const bad = await rig({ platform: "win32", exec: psAnswer("Valid", "CN=Evil, O=Evil") });
  try {
    bad.deps.env.SystemRoot = "C:\\Windows";
    makeRelease(bad.rel, { version: "0.3.0", assets: { [WIN]: "x", "ggd-win-x64.msi": Buffer.from("m") } });
    assert.equal(await updateCommand(["app", "--install", "--json"], bad.deps), 1);
    assert.deepEqual(bad.calls.filter((c) => c.startsWith("launch:")), []);
  } finally {
    cleanup(bad);
  }
  const noapp = await rig({ platform: "win32", exec: psAnswer("Valid", "CN=Drycraf Inc., O=Drycraf Inc.") });
  try {
    noapp.deps.env.SystemRoot = "C:\\Windows";
    makeRelease(noapp.rel, { version: "0.3.0", assets: { [WIN]: "x", "ggd-win-x64.msi": Buffer.from("m") } });
    assert.equal(await updateCommand(["app", "--install", "--json"], noapp.deps), 1);
    assert.match(noapp.say(), /no GlassGames\.exe beside it/);
  } finally {
    cleanup(noapp);
  }
  const mac = await rig({ platform: "darwin" });
  try {
    assert.equal(await updateCommand(["app", "--install", "--json"], mac.deps), 1);
    assert.match(mac.say(), /is for Windows/);
  } finally {
    cleanup(mac);
  }
});

test("the installer line refuses any path with a character cmd would act on", () => {
  const ok = { cmd: "C:\\Windows\\System32\\cmd.exe", msiexec: "C:\\Windows\\System32\\msiexec.exe", msi: "C:\\u\\staged\\ggd-win-x64.msi", app: "C:\\p\\GlassGames.exe", ggd: "C:\\p\\ggd.exe" };
  assert.ok(upgradeLine(ok));
  for (const bad of ["C:\\a&calc.msi", "C:\\a%PATH%.msi", 'C:\\a"b.msi', "C:\\a^b.msi", "C:\\a\\..\\b.msi", "C:\\a|b.msi"]) assert.equal(upgradeLine({ ...ok, msi: bad }), undefined, bad);
  assert.equal(upgradeLine({ ...ok, msi: "C:\\a\\b.exe" }), undefined);
  assert.equal(upgradeLine({ ...ok, cmd: "cmd.exe" }), undefined);
  assert.ok(safeWinPath("C:\\x\\y"));
});

test("ggd bridge restart --if-idle is part of the app installers' line and exists in the CLI", () => {
  const src = fs.readFileSync(path.join(ROOT, "src", "cli.ts"), "utf8");
  assert.ok(src.includes('"if-idle" in opt'));
});
