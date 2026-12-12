import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import zlib from "node:zlib";
import { MANIFEST_FORMAT, validateManifest } from "../src/manifest.ts";
import { RunError, forceRemove, runCapped } from "../src/run.ts";
import { Sources } from "../src/sources.ts";

const node = process.execPath;
const pack = (bytes: number[]) => zlib.deflateRawSync(Buffer.from(bytes)).toString("base64");
const frame = (w: number, h: number, px: number[]) => ({ w, h, ax: 0, ay: 0, px: pack(px) });
const good = () => ({
  format: MANIFEST_FORMAT,
  name: "t",
  palette: ["#000000", "#ffffff"],
  groups: [{ id: "g", name: "G", variants: ["a"], anims: [{ id: "x", name: "x", secs: 0.1, loop: true, frames: [[frame(2, 1, [0, 255])]] }] }],
  scenes: [{ id: "s", name: "S", w: 2, h: 1, fps: 20, frames: 2, delta: "xor", pixels: pack([0, 1, 1, 0]) }],
});

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test("a command that ignores SIGTERM and hangs is killed with its whole group at the deadline", async () => {
  const pidFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "hub-pid-")), "pid");
  const t0 = Date.now();
  const script = `process.on('SIGTERM',()=>{}); const g=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'inherit'}); require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(g.pid)); setInterval(()=>{},1000)`;
  await assert.rejects(runCapped([node, "-e", script], os.tmpdir(), { timeoutMs: 600, maxBytes: 1000 }), (e: RunError) => e.message === "the command took too long");
  assert.ok(Date.now() - t0 < 3000);
  const grandchild = Number(fs.readFileSync(pidFile, "utf8"));
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(alive(grandchild), false, "the grandchild holding stdout is gone too");
});

test("a command that passes leaves nothing running behind it", async () => {
  const pidFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "hub-pid-")), "pid");
  const script = `const g=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'}); require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(g.pid)); process.stdout.write('done'); process.exit(0)`;
  assert.equal(await runCapped([node, "-e", script], os.tmpdir(), { timeoutMs: 5000, maxBytes: 1000 }), "done");
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(alive(Number(fs.readFileSync(pidFile, "utf8"))), false);
});

test("a command gets none of the hub's environment", async () => {
  process.env.HUB_SECRET_FOR_TEST = "s3cret";
  try {
    const out = await runCapped([node, "-e", "process.stdout.write(JSON.stringify(process.env))"], os.tmpdir(), { timeoutMs: 5000, maxBytes: 1 << 20 });
    const env = JSON.parse(out);
    assert.equal(env.HUB_SECRET_FOR_TEST, undefined);
    const allowed = new Set(["GIT_TERMINAL_PROMPT", "HOME", "LANG", "PATH", "TMPDIR", "__CF_USER_TEXT_ENCODING"]);
    assert.deepEqual(Object.keys(env).filter((k) => !allowed.has(k)), []);
  } finally {
    delete process.env.HUB_SECRET_FOR_TEST;
  }
});

test("a command that prints too much is stopped", async () => {
  await assert.rejects(runCapped([node, "-e", "process.stdout.write('x'.repeat(100000))"], os.tmpdir(), { timeoutMs: 5000, maxBytes: 1000 }), /printed too much/);
});

test("a well-formed manifest passes its checks", () => {
  assert.doesNotThrow(() => validateManifest(good()));
});

test("manifests with bad colors, wrong sizes, packing bombs or stray colors are refused", () => {
  const cases: [string, (m: ReturnType<typeof good>) => void, RegExp][] = [
    ["palette color", (m) => (m.palette[0] = "red"), /palette\[0\]/],
    ["frame size", (m) => (m.groups[0].anims[0].frames[0][0] = frame(3, 1, [0, 0])), /unpacks to 2 bytes, not 3/],
    ["bomb", (m) => (m.groups[0].anims[0].frames[0][0] = { w: 2, h: 2, ax: 0, ay: 0, px: zlib.deflateRawSync(Buffer.alloc(10_000_000)).toString("base64") }), /more than its stated size/],
    ["stray color", (m) => (m.groups[0].anims[0].frames[0][0] = frame(2, 1, [0, 7])), /color 7/],
    ["huge side", (m) => (m.scenes[0].w = 100_000), /scenes\[0\]\.w/],
    ["variants mismatch", (m) => (m.groups[0].variants = ["a", "b"]), /frames/],
    ["format", (m) => ((m as { format: string }).format = "other"), /format/],
  ];
  for (const [name, spoil, msg] of cases) {
    const m = good();
    spoil(m);
    assert.throws(() => validateManifest(m), msg, name);
  }
});

test("a failed build is remembered for a while, a rebuild tries again, and old manifests are pruned", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-src-"));
  let clock = 1_000_000;
  let runs = 0;
  let key = 0;
  let fail = true;
  const sources = new Sources(
    { sources: [{ id: "s", name: "S", repo: dir, command: ["x"] }], dataDir: dir },
    {
      run: async () => {
        runs++;
        if (fail) throw new RunError("the command failed", "detail");
        return JSON.stringify(good());
      },
      state: async () => ({ key: `k${key}`, commit: "c" }),
      now: () => clock,
    },
  );
  await assert.rejects(sources.manifest("s"));
  await assert.rejects(sources.manifest("s"));
  assert.equal(runs, 1, "the failure is remembered");
  fail = false;
  await sources.manifest("s", { force: true });
  assert.equal(runs, 2, "a rebuild tries at once");
  for (let i = 1; i <= 24; i++) {
    key = i;
    clock += 5000;
    await sources.manifest("s");
  }
  const kept = fs.readdirSync(path.join(dir, "manifests", "s")).filter((f) => f.endsWith(".json.gz"));
  assert.equal(kept.length, 20);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a source printing an invalid manifest fails with a reason", async () => {
  const sources = new Sources(
    { sources: [{ id: "s", name: "S", repo: ".", command: ["x"] }], dataDir: "/nonexistent-for-tests" },
    { run: async () => JSON.stringify({ format: MANIFEST_FORMAT, name: "t", palette: ["nope"], groups: [], scenes: [] }), state: async () => ({ key: "k", commit: "c" }) },
  );
  await assert.rejects(sources.manifest("s"), (e: RunError) => e.message === "the source's manifest failed its checks" && /palette\[0\]/.test(e.detail));
});

test("sources whose names share a prefix keep their own manifests", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-src-"));
  let key = 0;
  const mk = (id: string) =>
    new Sources({ sources: [{ id, name: id, repo: dir, command: ["x"] }], dataDir: dir }, { run: async () => JSON.stringify(good()), state: async () => ({ key: `k${key}`, commit: "c" }), now: () => key * 10_000 });
  const art = mk("game-art");
  await art.manifest("game-art");
  const game = mk("game");
  for (key = 1; key <= 8; key++) await game.manifest("game");
  assert.equal(fs.readdirSync(path.join(dir, "manifests", "game-art")).filter((f) => f.endsWith(".json.gz")).length, 1);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("concurrent requests share one state check, however long it takes", async () => {
  let checks = 0;
  let clock = 0;
  const sources = new Sources(
    { sources: [{ id: "s", name: "S", repo: ".", command: ["x"] }], dataDir: "/nonexistent-for-tests" },
    {
      run: async () => JSON.stringify(good()),
      state: async () => {
        checks++;
        clock += 5000; // a slow check, longer than the few seconds an answer is trusted
        await new Promise((r) => setTimeout(r, 20));
        return { key: "k", commit: "c" };
      },
      now: () => clock,
    },
  );
  await Promise.all(Array.from({ length: 10 }, () => sources.manifest("s")));
  // One check for the requests, one more after the build to make sure the repo didn't change under it.
  assert.ok(checks <= 2, `${checks} checks`);
});

test("a build whose repo changed while it ran is handed back but not kept", async () => {
  let key = "a";
  let runs = 0;
  const sources = new Sources(
    { sources: [{ id: "s", name: "S", repo: ".", command: ["x"] }], dataDir: "/nonexistent-for-tests" },
    {
      run: async () => {
        runs++;
        key = "b"; // someone saved a file mid-build
        return JSON.stringify(good());
      },
      state: async () => ({ key, commit: key }),
      now: () => 0,
    },
  );
  await sources.manifest("s");
  key = "a";
  await sources.manifest("s", { force: true });
  assert.equal(runs, 2, "the first answer wasn't kept under key a");
});

test("manifests saved by an older hub are not served", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-src-"));
  fs.mkdirSync(path.join(dir, "manifests"), { recursive: true });
  // The old layout: one folder, no version in the name.
  fs.writeFileSync(path.join(dir, "manifests", "s-k.json.gz"), zlib.gzipSync("{}"));
  fs.writeFileSync(path.join(dir, "manifests", "s-k.json.gz.meta"), JSON.stringify({ commit: "old", builtAt: "x" }));
  let runs = 0;
  const sources = new Sources({ sources: [{ id: "s", name: "S", repo: dir, command: ["x"] }], dataDir: dir }, { run: async () => (runs++, JSON.stringify(good())), state: async () => ({ key: "k", commit: "new" }), now: () => 0 });
  const built = await sources.manifest("s");
  assert.equal(runs, 1);
  assert.equal(built.commit, "new");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a scratch folder a program left read-only is still removed, and removal never throws", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-ro-"));
  fs.mkdirSync(path.join(dir, "d"));
  fs.writeFileSync(path.join(dir, "d", "f"), "x");
  fs.chmodSync(path.join(dir, "d"), 0o500);
  assert.doesNotThrow(() => forceRemove(dir));
  assert.equal(fs.existsSync(dir), false);
  assert.doesNotThrow(() => forceRemove(path.join(dir, "never-existed")));
});

test("manifests with repeated ids or control characters in their text are refused", () => {
  const twice = good();
  twice.groups.push({ ...twice.groups[0] });
  assert.throws(() => validateManifest(twice), /repeats "g"/);
  const named = good();
  named.groups[0].name = "G\u202Eevil";
  assert.throws(() => validateManifest(named), /control characters/);
  const sceneGroup = good();
  sceneGroup.groups[0].id = "scene";
  assert.throws(() => validateManifest(sceneGroup), /not "scene"/);
});
