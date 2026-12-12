// What the second independent review found (round two: the studio, and the round-one fixes), each pinned by a test.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import zlib from "node:zlib";
import { parseLive } from "../src/live/protocol.ts";
import { MANIFEST_FORMAT, validateManifest } from "../src/manifest.ts";
import { bar } from "../src/project/charts.ts";
import { GlassWitnessCli, parseIon } from "../src/project/provider.ts";
import { RunError } from "../src/run.ts";
import { Sources } from "../src/sources.ts";
import { outline } from "../src/studio/code.ts";
import { clean, fit, parseKeys, visible } from "../src/studio/term.ts";

const pack = (bytes: number[]) => zlib.deflateRawSync(Buffer.from(bytes)).toString("base64");
const manifest = (ax = 0) => ({
  format: MANIFEST_FORMAT,
  name: "t",
  palette: ["#000000", "#ffffff"],
  groups: [{ id: "g", name: "G", variants: ["a"], anims: [{ id: "x", name: "x", secs: 0.1, loop: true, frames: [[{ w: 2, h: 1, ax, ay: 0, px: pack([0, 1]) }]] }] }],
  scenes: [],
});

test("text from Ions, files and games can't send the terminal escape sequences; colors still work", () => {
  const osc52 = "\x1b]52;c;aGk=\x07task";
  assert.ok(!clean(osc52).includes("\x1b]"), "the clipboard write is gone");
  assert.ok(!fit(osc52, 40).includes("\x1b]"));
  assert.equal(visible(fit(osc52, 40)), 40);
  assert.ok(!fit("\x1b[2J\x1b[21tclear", 20).includes("\x1b[2J"), "no screen clear, no query");
  assert.ok(fit("\x1b[31mred\x1b[0m", 10).includes("\x1b[31m"), "our own colors pass");
  const i = parseIon({ id: "ion:01M9ES40000000000000000001", title: "a\x1b]0;pwned\x07b", nextAction: "\u202eevil", state: "ready", refs: ["repo:x"], claims: [{ holderId: "person:\x1b[2Jx", expiresAt: new Date(Date.now() + 60_000).toISOString(), sessionId: "s" }] })!;
  assert.ok(!/[\x1b\x07\u202e]/.test(i.title + i.nextAction + i.holders[0].holder));
});

test("a terminal's replies and keys we don't use are swallowed whole, never typed as commands", () => {
  // Delete, F5, a cursor-position report, a window-size reply: none may leave digits behind that switch tabs.
  const keys = parseKeys("\x1b[3~\x1b[15~\x1b[12;40R\x1b[8;50;120t");
  assert.deepEqual(keys, []);
  assert.deepEqual(parseKeys("\x1b[A").map((k) => k.name), ["up"]);
});

test("a bar is exactly as wide as asked, with no cell for a state that has none", () => {
  const strip = (s: string) => s.replace(/\x1b\[[\d;]*m/g, "");
  for (const counts of [{ done: 1, active: 1, ready: 1, blocked: 1 }, { done: 3 }, { done: 1, backlog: 2 }, { ready: 7, blocked: 1 }]) {
    for (const width of [1, 5, 10, 33]) assert.equal(strip(bar(counts, width)).length, width, `${JSON.stringify(counts)} at ${width}`);
  }
  assert.ok(!bar({ done: 1, active: 1, ready: 1, blocked: 1 }, 10).includes("#7a7f8c"), "no backlog cells");
});

test("the C# outline takes no time on a hostile line, and still finds methods", () => {
  const t0 = performance.now();
  outline("A.cs", ["public " + " ".repeat(50_000) + "x", "public " + "a ".repeat(4000) + "(", "    public static int Count(int n) {"]);
  assert.ok(performance.now() - t0 < 200, `${Math.round(performance.now() - t0)} ms`);
  assert.deepEqual(outline("A.cs", ["    public static int Count(int n) {"]).map((s) => s.name), ["Count"]);
});

test("a value that looks like a flag is never passed to the CLI as one", async () => {
  const calls: string[][] = [];
  const cli = new GlassWitnessCli(async (args) => (calls.push(args), args[1] === "open" ? JSON.stringify({ ion: { id: "ion:01M9ES40000000000000000009" } }) : "{}"), "alex");
  await cli.move("ion:01M9ES40000000000000000001", "active", "--help");
  await cli.open("--state=done", ["repo:example-game"]);
  for (const args of calls) for (const a of args.slice(2)) assert.ok(!/^--(help|state=done)/.test(a), `${a} reached the CLI as a flag`);
});

test("a game's stream can't put escapes on the screen, and its state is capped", () => {
  const hello = parseLive(JSON.stringify({ type: "hello", format: "glassgames/live@1", name: "g\x1b]52;c;x\x07", w: 4, h: 4, fps: 30, palette: ["#000000"] }));
  assert.ok(hello.type === "hello" && !hello.name.includes("\x1b"));
  const ev = parseLive(JSON.stringify({ type: "event", tick: 1, text: "boom\x1b[2J" }));
  assert.ok(ev.type === "event" && !ev.text.includes("\x1b"));
  const state = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`k${i}`, "v".repeat(10_000)]));
  const fr = parseLive(JSON.stringify({ type: "frame", tick: 1, px: "", state }));
  assert.ok(fr.type === "frame" && fr.state && Object.keys(fr.state).length <= 16 && JSON.stringify(fr.state).length < 4000);
});

test("anchors far outside any picture are refused, so a tiny frame can't ask for a giant one", () => {
  validateManifest(manifest(100));
  assert.throws(() => validateManifest(manifest(60_000)));
});

test("a stream of saves costs two builds, and the second builds the newest state", async () => {
  let key = 0;
  let runs = 0;
  // The first build holds until every save has landed, whatever the machine's speed.
  let open: () => void = () => undefined;
  const gate = new Promise<void>((r) => (open = r));
  const sources = new Sources(
    { sources: [{ id: "s", name: "S", repo: ".", command: ["x"] }], dataDir: "/nonexistent-for-tests" },
    {
      run: async () => {
        runs++;
        if (runs === 1) await gate;
        return JSON.stringify(manifest());
      },
      state: async () => ({ key: `k${key}`, commit: `c${key}` }),
      now: () => 0,
    },
  );
  const asks: Promise<{ commit: string }>[] = [];
  // Each save lands while the first build runs, and each check of the repo settles before the next save.
  for (key = 1; key <= 10; key++) {
    asks.push(sources.manifest("s", { fresh: true }));
    await new Promise((r) => setTimeout(r, 1));
  }
  key = 10; // the last save
  open();
  const got = await Promise.all(asks);
  assert.equal(runs, 2, `${runs} builds for 10 saves`);
  assert.equal(got.at(-1)!.commit, "c10", "the waiting build read the state when its turn came");
});
test("a viewer reads commits already built and may cause only the current HEAD's build; older commits need a dev", async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "hub-r2-"));
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { stdio: "pipe", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } }).toString().trim();
  git("init", "-q");
  fs.writeFileSync(path.join(repo, "a.txt"), "one");
  git("add", "a.txt");
  git("commit", "-qm", "one");
  const first = git("rev-parse", "HEAD");
  fs.writeFileSync(path.join(repo, "a.txt"), "two");
  git("commit", "-qam", "two");
  const data = fs.mkdtempSync(path.join(os.tmpdir(), "hub-r2d-"));
  let runs = 0;
  const sources = new Sources({ sources: [{ id: "s", name: "S", repo, command: ["x"] }], dataDir: data }, { run: async () => (runs++, JSON.stringify(manifest())), state: async () => ({ key: "k", commit: "c" }), now: () => 0 });
  try {
    await assert.rejects(sources.manifestAt("s", first), (e: RunError) => e.status === 403, "no build without saying so");
    assert.equal(runs, 0);
    await sources.manifestAt("s", first, { build: true });
    assert.equal(runs, 1, "a dev builds it");
    await sources.manifestAt("s", first);
    assert.equal(runs, 1, "then a viewer reads it");
    // The working copy's build never stands in for a commit's: its own build runs, even for HEAD.
    await sources.manifest("s");
    assert.equal(runs, 2);
    await sources.manifestAt("s", "HEAD");
    assert.equal(runs, 3, "HEAD is built from its own files, and a viewer may cause that");
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(data, { recursive: true, force: true });
  }
});

test("a terminal reply cut short can't eat the keys after it; F1-F4 still parse as nothing", () => {
  assert.deepEqual(parseKeys("a\x1b]52;c;xx jjj").filter((k) => k.name === "char" && k.ch === "j").length, 3);
  assert.deepEqual(parseKeys("\x1bOP"), []);
  assert.ok(!clean("a\nb\tc\u2060d").includes("\n"), "one line, no tabs or invisible joiners");
});

test("a rebuild asked for while a build waits isn't answered from the cache", async () => {
  let runs = 0;
  let release: () => void = () => undefined;
  const sources = new Sources(
    { sources: [{ id: "s", name: "S", repo: ".", command: ["x"] }], dataDir: "/nonexistent-for-tests" },
    {
      run: async () => {
        runs++;
        if (runs === 1) await new Promise<void>((r) => (release = r));
        return JSON.stringify(manifest());
      },
      state: async () => ({ key: runs < 1 ? "a" : "b", commit: "c" }),
      now: () => 0,
    },
  );
  const first = sources.manifest("s");
  await new Promise((r) => setTimeout(r, 5));
  const second = sources.manifest("s", { fresh: true });
  const forced = sources.manifest("s", { force: true });
  release();
  await Promise.all([first, second, forced]);
  assert.equal(runs, 2, "the waiting build ran, as a rebuild");
});
