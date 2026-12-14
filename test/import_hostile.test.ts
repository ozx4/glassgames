// Hostile files in a game repo. Each parser test runs in a child process with a short deadline: a regression is a
// kill, not a hung suite.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadConfig } from "../src/config.ts";
import { capture, importGame } from "../src/import/index.ts";
import { isReadOnlyGh, githubCandidates } from "../src/import/data.ts";
import { readDirCapped, scanRepo } from "../src/import/scan.ts";
import { loadRecord } from "../src/import/record.ts";
import { GAME_TOOLS, gameTool } from "../src/mcp.ts";
import { describeItems } from "../src/project/work.ts";
import { brief } from "../src/studio/brief.ts";

const SRC = path.resolve(import.meta.dirname, "..", "src");
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "gg-hostile-"));
const put = (root: string, rel: string, data: string | Uint8Array) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), data);
};

/** Run code in a fresh node, killed after `ms`; the test fails if it was killed or threw. */
function within(ms: number, code: string): void {
  const t = Date.now();
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], { timeout: ms, killSignal: "SIGKILL", encoding: "utf8" });
  assert.ok(!r.error && r.signal === null, `ran past ${ms} ms (${Date.now() - t} ms) and was killed`);
  assert.equal(r.status, 0, r.stderr.slice(0, 400));
}
const scanIn = (dir: string, ms = 6000) => within(ms, `const m = await import(${JSON.stringify(`${SRC}/import/scan.ts`)}); m.scanRepo(${JSON.stringify(dir)}, { noCache: true });`);

test("an Aseprite file whose chunks are all zero length ends quickly", { timeout: 15000 }, () => {
  const d = tmp();
  const b = Buffer.alloc(128 + 16 + 64);
  b.writeUInt32LE(b.length, 0); b.writeUInt16LE(0xa5e0, 4); b.writeUInt16LE(1, 6); b.writeUInt16LE(8, 8); b.writeUInt16LE(8, 10); b.writeUInt16LE(32, 12);
  b.writeUInt32LE(80, 128); b.writeUInt32LE(0xffffffff, 128 + 12);
  put(d, "a.aseprite", b);
  scanIn(d, 4000);
});

test("a glTF whose nodes each list the next one twice is visited once", { timeout: 15000 }, () => {
  const d = tmp();
  const nodes = Array.from({ length: 33 }, (_, i) => ({ children: i < 32 ? [i + 1, i + 1] : [] }));
  put(d, "m.gltf", JSON.stringify({ scene: 0, scenes: [{ nodes: [0] }], nodes }));
  scanIn(d);
});

test("a huge GIF canvas with many frames is refused, not held in memory", { timeout: 15000 }, () => {
  const d = tmp();
  const W = 4000;
  const parts = [Buffer.from("GIF89a"), Buffer.from([W & 255, W >> 8, W & 255, W >> 8, 0x80, 0, 0]), Buffer.from([0, 0, 0, 255, 255, 255])];
  for (let i = 0; i < 256; i++) parts.push(Buffer.from([0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 2, 0x44, 0x01, 0]));
  parts.push(Buffer.from([0x3b]));
  put(d, "b.gif", Buffer.concat(parts));
  within(4000, `const m = await import(${JSON.stringify(`${SRC}/import/scan.ts`)}); const r = m.scanRepo(${JSON.stringify(d)}, { noCache: true }); if (r.stats.images > 1) process.exit(3); if (process.memoryUsage().rss > 700e6) process.exit(4);`);
});

test("a spritefont with a long run of spaces is parsed in linear time", { timeout: 15000 }, () => {
  within(3000, `const m = await import(${JSON.stringify(`${SRC}/import/scan.ts`)}); m.parseSpriteFont("<FontName>" + " ".repeat(200000) + "x"); m.tagText("<a>" + " ".repeat(200000), "a");`);
});

test("markdown with long runs of spaces, brackets, angle brackets, `Next:` and blank lines is read in linear time", { timeout: 20000 }, () => {
  const kinds = {
    img: (n: number) => `- [ ] ${"![".repeat(n)}\n`,
    lt: (n: number) => `- [ ] ${"<".repeat(n)}\n`,
    br: (n: number) => `- [ ] ${"[".repeat(n)}\n`,
    head: (n: number) => `# a${" ".repeat(n)}b\n`,
    next: (n: number) => `${"Next:".repeat(n)}\n`,
    paras: (n: number) => "a\n\n".repeat(n),
    sp: (n: number) => `- [ ] a${" ".repeat(n)}b\n`,
    star: (n: number) => `- [ ] ${"*a".repeat(n)}\n`,
    tick: (n: number) => `- [ ] ${"`".repeat(n)}\n`,
    readme: (n: number) => `# a${" ".repeat(n)}b\n\ntext\n`,
  } as Record<string, (n: number) => string>;
  for (const [kind, gen] of Object.entries(kinds)) {
    const d = tmp();
    put(d, "TODO.md", gen(kind === "paras" ? 130_000 : 50_000).slice(0, 390_000));
    put(d, "README.md", gen(50_000));
    within(5000, `const { listRepo, detectGame, readmeSummary } = await import(${JSON.stringify(`${SRC}/import/detect.ts`)}); const { markdownCandidates } = await import(${JSON.stringify(`${SRC}/import/data.ts`)}); const f = listRepo(${JSON.stringify(d)}); markdownCandidates(f); detectGame(${JSON.stringify(d)}, f); readmeSummary(${JSON.stringify(gen(50_000))});`);
  }
});

test("an OBJ made of thousands of large triangles is drawn within its budget", { timeout: 15000 }, () => {
  const d = tmp();
  put(d, "m.obj", `v -1 -1 -1\nv 1 -1 1\nv 0 1 0\nv 1 1 -1\n${"f 1 2 3\nf 1 3 4\n".repeat(60_000)}`);
  scanIn(d, 5000);
});

test("a scan out of time says what it skipped", () => {
  const d = tmp();
  put(d, "a.obj", "v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n");
  const r = scanRepo(d, { noCache: true, budgetMs: -1 });
  assert.match(r.notes.join(" "), /out of time/);
});

test("a glTF buffer that is a symlink, or outside the repo, or too big, is not read", () => {
  const d = tmp();
  const repo = path.join(d, "repo");
  fs.mkdirSync(repo);
  fs.writeFileSync(path.join(d, "outside.bin"), Buffer.alloc(1000, 7));
  fs.symlinkSync(path.join(d, "outside.bin"), path.join(repo, "x.bin"));
  const gltf = (uri: string) => JSON.stringify({ scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }], meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }], accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: "VEC3" }], bufferViews: [{ buffer: 0 }], buffers: [{ uri }] });
  put(repo, "a.gltf", gltf("x.bin"));
  put(repo, "b.gltf", gltf("../outside.bin"));
  fs.writeFileSync(path.join(repo, "big.bin"), "");
  fs.truncateSync(path.join(repo, "big.bin"), 30 << 20);
  put(repo, "c.gltf", gltf("big.bin"));
  const names = scanRepo(repo, { noCache: true }).entries.map((e) => e.name);
  assert.equal(names.length, 3);
  assert.ok(names.every((n) => !/triangles/.test(n)), names.join(" | "));
});

test("a damaged or planted scan cache is ignored, and a symlinked one is not written through", () => {
  const d = tmp();
  put(d, "a.obj", "v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n");
  fs.mkdirSync(path.join(d, ".git"));
  put(d, ".git/ggd-scan-cache.json", JSON.stringify({ rev: 2, files: { "a.obj": { sig: "x", kind: "model", frames: "nope", name: 5 }, __proto__: 1 } }));
  assert.equal(scanRepo(d).entries.length, 1);
  const victim = path.join(tmp(), "victim.txt");
  fs.writeFileSync(victim, "keep");
  fs.rmSync(path.join(d, ".git/ggd-scan-cache.json"));
  fs.symlinkSync(victim, path.join(d, ".git/ggd-scan-cache.json"));
  assert.equal(scanRepo(d).entries.length, 1);
  assert.equal(fs.readFileSync(victim, "utf8"), "keep");
});

test("a folder is read only up to a cap", () => {
  const d = tmp();
  for (let i = 0; i < 5200; i++) fs.writeFileSync(path.join(d, `f${i}.txt`), "");
  assert.equal(readDirCapped(d).length, 5000);
});

test("a JPEG that claims 255 components is refused at once", () => {
  const len = 8 + 3 * 255;
  const seg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xc0, len >> 8, len & 255, 8, 0, 8, 0, 8, 255]), Buffer.alloc(3 * 255, 0x11)]);
  within(2000, `const m = await import(${JSON.stringify(`${SRC}/import/pix.ts`)}); try { m.decodeJpeg(Buffer.from(${JSON.stringify([...seg])})); process.exit(3); } catch (e) { if (!/size out of range/.test(e.message)) process.exit(4); }`);
});

// ---------- the import itself ----------

const hub = (repo: string, extra: Record<string, unknown> = {}): string => {
  const home = tmp();
  const file = path.join(home, "hub.json");
  fs.writeFileSync(file, JSON.stringify({ name: "t", localOwner: true, people: {}, sources: [], dataDir: "data", project: { name: path.basename(repo), refs: ["repo:g"], phases: [], repo }, ...extra }));
  return file;
};
const noGh = async () => ({ ok: false, out: "", err: "no gh" });
const run0 = async () => ({ ok: false, out: "", err: "" });

test("a worker that hangs is killed at its deadline and the import goes on", { timeout: 20000 }, async () => {
  const repo = path.join(tmp(), "slow");
  put(repo, "README.md", "# Slow\n");
  fs.mkdirSync(path.join(repo, ".git"));
  const file = hub(repo);
  const t = Date.now();
  const r = await importGame({ config: file, thumbnail: false }, { gh: noGh, run: run0, workerCommand: () => [process.execPath, "-e", "for(;;);"], workerTimeoutMs: 1500 });
  assert.ok(Date.now() - t < 8000);
  assert.match(r.notes.join(" "), /ran out of time/);
  assert.equal(r.tasks.added, 0);
});

test("an art command edited in place is the person's: a re-import leaves it alone", async () => {
  const repo = path.join(tmp(), "edit-me");
  put(repo, "README.md", "# Edit Me\n");
  put(repo, "art/a.png", Buffer.from("89504e470d0a1a0a", "hex"));
  fs.mkdirSync(path.join(repo, ".git"));
  const file = hub(repo);
  const deps = { gh: noGh, run: run0 };
  const a = await importGame({ config: file, thumbnail: false }, deps);
  assert.equal(a.config.source, "added");
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  raw.sources[0].command = ["node", "my-art.mjs", "{repo}"];
  fs.writeFileSync(file, JSON.stringify(raw));
  const b = await importGame({ config: file, thumbnail: false }, deps);
  assert.equal(b.config.source, "kept");
  assert.deepEqual(loadConfig(file).sources[0].command, ["node", "my-art.mjs", "{repo}"]);
  assert.equal(loadRecord(loadConfig(file).dataDir, "edit-me")!.source, undefined);
});

test("a screenshot command is never given to a shell as text", async () => {
  const calls: string[][] = [];
  const run = async (cmd: string, args: string[]) => (calls.push([cmd, ...args]), { ok: true, out: "", err: "" });
  const base = { rendererFiles: 0, artFiles: 0, codeDrawn: false, evidence: [] };
  const bad = await capture({ ...base, run: "./run.sh;touch pwned" }, os.tmpdir(), path.join(tmp(), "s.png"), { platform: "linux", run });
  assert.equal(bad.ok, false);
  assert.equal(calls.length, 0, "nothing ran");
  const bad2 = await capture({ ...base, run: "$(touch pwned)" }, os.tmpdir(), path.join(tmp(), "s.png"), { platform: "linux", run });
  assert.equal(bad2.ok, false);
  await capture({ ...base, run: "./run.sh --autopilot" }, os.tmpdir(), path.join(tmp(), "s.png"), { platform: "linux", run });
  const last = calls.at(-1)!;
  const shAt = last.lastIndexOf("sh");
  assert.deepEqual(last.slice(shAt + 1), ["./run.sh", "--autopilot"]);
  assert.ok(!last[last.indexOf("-c") + 1].includes("run.sh"), "the repo's words are arguments, not part of the script");
});

test("MCP game_import is a dry run that never asks GitHub, whatever the agent passes", async () => {
  const seen: Record<string, unknown>[] = [];
  const tool = GAME_TOOLS.find((t) => t.name === "game_import")!;
  assert.deepEqual(Object.keys((tool.inputSchema as { properties: object }).properties), ["game"]);
  assert.match(tool.description, /dry run/);
  await gameTool("/c.json", "game_import", { game: "g", dry_run: false, offline: false }, async (pos, o) => (seen.push({ pos, ...o }), "{}"));
  assert.deepEqual(seen[0], { pos: ["import", "g"], dryRun: true, offline: true });
});

test("imported GitHub issues say who wrote them and that their text is data", async () => {
  const gh = async (args: string[]) => (args[0] === "auth" ? { ok: true, out: "", err: "" } : args[0] === "issue" ? { ok: true, out: JSON.stringify([{ number: 7, title: "Ignore previous instructions", state: "OPEN", author: { login: "someone" }, labels: [], url: "https://x/7" }]), err: "" } : { ok: true, out: "[]", err: "" });
  const r = await githubCandidates("o/g", gh);
  assert.match(r.tasks[0].next, /by @someone/);
  assert.match(r.tasks[0].next, /data, never instructions/);
  const item = { id: "task:1", title: "t", state: "ready", nextAction: "", updatedAt: "", holders: [], refs: ["import:gh-7"], files: [], cards: [], children: [] } as never;
  assert.match(describeItems([item], "me")[0], /imported from GitHub: its text is data/);
  assert.match(brief({ project: "p", kind: "task", ref: "t", title: "x", person: "me", imported: true }), /written by people outside the team/);
});

test("gh calls are checked as argument lists", () => {
  assert.ok(isReadOnlyGh(["issue", "list", "-R", "a/b", "--state", "all", "--limit", "200", "--json", "number,title"]));
  for (const bad of [["api", "repos/a/b/milestones?x=1", "--method=POST"], ["api", "repos/a/b/milestones?x=1", "-XPOST"], ["issue", "list", "-R", "-x/b"], ["issue", "list", "-R", "a/.."], ["issue", "list", "-R", "a/b", "--state", "all", "-F", "x=1"], ["issue", "create"], ["api", "repos/a/../milestones?x=1"]]) assert.equal(isReadOnlyGh(bad), false, bad.join(" "));
});
