// The hub's own task list: list, claim, release, move, open, sub-tasks, leases that lapse, and writes from several
// processes at once.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { parseConfig } from "../src/config.ts";
import { LocalWork, takeStale } from "../src/project/local.ts";
import { Unavailable } from "../src/project/provider.ts";
import { FeatureDump, FileFeedback } from "../src/project/features.ts";
import { workProvider, workRefs } from "../src/project/work.ts";
import { BuildTime } from "../src/project/buildtime.ts";
import { GlassWitnessCli } from "../src/project/provider.ts";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "hub-local-"));
const REFS = ["repo:game"];

test("open, list, move: tasks keep their state, next action and refs", async () => {
  const dir = tmp();
  const w = new LocalWork(dir, "ana");
  const id = await w.open("Draw the slime", [...REFS, "phase:1", "file:art/slime.ts"], "ready", "start with the idle");
  assert.match(id, /^task:[0-9A-HJKMNP-TV-Z]{26}$/);
  const [t] = await w.list(REFS);
  assert.deepEqual({ title: t.title, state: t.state, next: t.nextAction, phase: t.phase, files: t.files }, { title: "Draw the slime", state: "ready", next: "start with the idle", phase: "1", files: ["art/slime.ts"] });
  await w.move(id, "active", "idle done, now hop");
  const [m] = await w.list(REFS);
  assert.deepEqual([m.state, m.nextAction], ["active", "idle done, now hop"]);
  await w.move(id, "done");
  assert.equal((await w.list(REFS))[0].nextAction, "idle done, now hop", "moving without a next action keeps it");
  assert.deepEqual(await w.list(["repo:other"]), [], "only tasks carrying the asked refs");
  assert.equal((await w.list([])).length, 1, "no refs asks for everything");
  await assert.rejects(w.move(id, "gone" as never), /not a state/);
  await assert.rejects(w.move("task:" + "0".repeat(26), "done"), /no such task/);
  await assert.rejects(w.move("../../etc/passwd", "done"), /not a task id/);
  await assert.rejects(w.open("   ", REFS), /needs a title/);
  await assert.rejects(w.open("x", ["--all"]), /refs/);
  await assert.rejects(w.list(["bad ref"]), /not a ref/);
});

test("text with control characters is cleaned, and the file is private", async () => {
  const dir = tmp();
  const w = new LocalWork(dir, "ana");
  await w.open("Fix\u001b[31m the\u0007 slime‮", REFS, "ready", "a\nb");
  const [t] = await w.list(REFS);
  assert.equal(t.title, "Fix [31m the  slime");
  assert.equal(t.nextAction, "a b");
  assert.equal(fs.statSync(path.join(dir, "tasks.json")).mode & 0o777, 0o600);
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
});

test("a sub-task hangs under its parent, and the parent must be a task here", async () => {
  const w = new LocalWork(tmp(), "ana");
  const parent = await w.open("Slime", REFS);
  const child = await w.open("Hop animation", [...REFS, `parent:${parent}`]);
  const tree = await w.list(REFS);
  assert.equal(tree.length, 1);
  assert.deepEqual(tree[0].children.map((c) => c.id), [child]);
  assert.equal(tree[0].children[0].parent, parent);
  await assert.rejects(w.open("Orphan", [...REFS, `parent:task:${"0".repeat(26)}`]), /no such parent/);
  await assert.rejects(w.open("Two", [...REFS, `parent:${parent}`, `parent:${child}`]), /one parent/);
  await assert.rejects(w.open("Wrong kind", [...REFS, "parent:ion:" + "A".repeat(26)]), /no such parent/);
});

test("a claim is a lease: held until it lapses, renewed by its holder, refused to others while live", async () => {
  const dir = tmp();
  let now = Date.parse("2026-12-10T10:00:00Z");
  const clock = () => now;
  const ana = new LocalWork(dir, "ana", clock);
  const bo = new LocalWork(dir, "bo", clock);
  const id = await ana.open("Crate", REFS);
  await ana.claim(id, 30);
  const [held] = await bo.list(REFS);
  assert.deepEqual(held.holders.map((h) => [h.holder, h.until]), [["person:ana", "2026-12-10T10:30:00.000Z"]]);
  await assert.rejects(bo.claim(id), /held by person:ana until/);
  now += 10 * 60_000;
  await ana.claim(id, 30); // renewed
  assert.equal((await ana.list(REFS))[0].holders[0].until, "2026-12-10T10:40:00.000Z");
  await bo.release(id); // not theirs: changes nothing
  assert.equal((await ana.list(REFS))[0].holders.length, 1);
  now += 31 * 60_000; // lapsed
  assert.deepEqual((await bo.list(REFS))[0].holders, []);
  await bo.claim(id, 5);
  assert.deepEqual((await ana.list(REFS))[0].holders.map((h) => h.holder), ["person:bo"]);
  await bo.release(id);
  assert.deepEqual((await ana.list(REFS))[0].holders, []);
  await ana.claim(id);
  await ana.move(id, "done");
  assert.deepEqual((await ana.list(REFS))[0].holders, [], "finished work isn't held");
});

test("two logins that look alike hold under different names", async () => {
  const dir = tmp();
  const a = new LocalWork(dir, "a b");
  const b = new LocalWork(dir, "a%20b");
  assert.notEqual(a.holder, b.holder);
});

test("several processes writing at once lose nothing and never leave a half-written file", async () => {
  const dir = tmp();
  const writer = path.join(import.meta.dirname, "fixtures/local_writer.ts");
  const run = promisify(execFile);
  await Promise.all(["a", "b", "c", "d"].map((who) => run(process.execPath, [writer, dir, who, "12"])));
  const w = new LocalWork(dir, "reader");
  const all = await w.list([]);
  assert.equal(all.length, 48);
  assert.equal(new Set(all.map((t) => t.id)).size, 48);
  assert.deepEqual(fs.readdirSync(dir).sort(), ["tasks.json"], "no lock or temp file is left behind");
  JSON.parse(fs.readFileSync(path.join(dir, "tasks.json"), "utf8"));
});

test("writes from one process at once are serialized too", async () => {
  const dir = tmp();
  const ws = [new LocalWork(dir, "a"), new LocalWork(dir, "b")];
  await Promise.all(Array.from({ length: 30 }, (_, i) => ws[i % 2].open(`t${i}`, REFS)));
  assert.equal((await ws[0].list(REFS)).length, 30);
});

test("a lock left by a process that died is taken over, and a damaged file is reported, not overwritten", async () => {
  const dir = tmp();
  const w = new LocalWork(dir, "ana");
  await w.open("one", REFS);
  const lock = path.join(dir, "tasks.json.lock");
  fs.writeFileSync(lock, "dead.process");
  const old = new Date(Date.now() - 120_000);
  fs.utimesSync(lock, old, old);
  await w.open("two", REFS);
  assert.equal((await w.list(REFS)).length, 2);
  fs.writeFileSync(path.join(dir, "tasks.json"), "{ not json");
  await assert.rejects(w.list(REFS), /damaged .*not JSON/);
  await assert.rejects(w.open("three", REFS), /damaged/);
  assert.equal(fs.readFileSync(path.join(dir, "tasks.json"), "utf8"), "{ not json", "left as it was");
  fs.writeFileSync(path.join(dir, "tasks.json"), JSON.stringify({ version: 1, tasks: [{ id: "../x", title: "t", state: "ready" }] }));
  await assert.rejects(w.list(REFS), /damaged .*no valid id/);
});

test("the Feature Dump works on the hub's own list, and a feature's feedback file is named for its id", async () => {
  const dir = tmp();
  const cfg = parseConfig({ dataDir: dir, project: { refs: REFS, phases: [] } }, ".");
  const work = workProvider(cfg, "ana");
  assert.ok(work instanceof LocalWork);
  const dump = new FeatureDump(work, new FileFeedback(path.join(dir, "features")), REFS);
  const id = await dump.add("A weapon crafting system", "ana", "combine parts");
  assert.match(id, /^task:/);
  await dump.vote(id, "bo", -1);
  await dump.comment(id, "bo", "too big");
  const [f] = await dump.list("ana");
  assert.deepEqual([f.id, f.title, f.likes, f.dislikes, f.comments.length, f.state], [id, "A weapon crafting system", 1, 1, 1, "backlog"]);
  assert.ok(fs.existsSync(path.join(dir, "features", `task_${id.slice(5)}.jsonl`)));
  await assert.rejects(dump.vote("task:" + "0".repeat(26), "bo", 1), /no such feature/);
  await assert.rejects(dump.vote("../../x", "bo", 1), /not a feature id/);
  // An idea moves into the plan with the same move as any task.
  await work.move(id, "ready");
  assert.equal((await dump.list("ana"))[0].state, "ready");
  assert.equal((await work.list(["kind:feature"])).length, 1);
});

test("with no work section the hub's own list is the default; refs fall back to the project's", () => {
  const cfg = parseConfig({ dataDir: "/x/d", project: { refs: REFS, phases: [] } }, ".");
  assert.ok(workProvider(cfg) instanceof LocalWork);
  assert.deepEqual(workRefs(cfg), REFS);
  assert.deepEqual(workRefs(parseConfig({ work: { kind: "local", refs: ["repo:b"] }, project: { refs: REFS, phases: [] } }, ".")), ["repo:b"]);
  assert.deepEqual(workRefs(parseConfig({}, ".")), []);
});

test("work.kind: local by default, glasswitness-local for the owner's own memory, connector with its settings", () => {
  assert.equal(parseConfig({ work: {} }, ".").work?.kind, "local");
  assert.throws(() => parseConfig({ work: { kind: "jira" } }, "."), /work.kind must be local, glasswitness-local or connector/);
  assert.throws(() => parseConfig({ work: { kind: "local", refs: ["--all"] } }, "."), /work.refs/);
  assert.throws(() => parseConfig({ work: { kind: "local", connector: {} } }, "."), /only for kind connector/);
  assert.throws(() => parseConfig({ work: { kind: "glasswitness-local", refs: [] }, localOwner: true }, "."), /work.refs/);
  assert.throws(() => parseConfig({ work: { kind: "connector" } }, "."), /work.connector/);
  assert.throws(() => parseConfig({ work: { kind: "connector", connector: { dir: "c", extra: 1 } } }, "."), /work.connector.extra/);
  assert.throws(() => parseConfig({ work: { kind: "connector", connector: { dir: "c", credentials: { token: { value: "s3cret" } } } } }, "."), /credentials.token must be/);
  assert.throws(() => parseConfig({ work: { kind: "connector", connector: { dir: "c", credentials: { token: { file: "relative" } } } } }, "."), /credentials.token must be/);
  assert.throws(() => parseConfig({ work: { kind: "connector", connector: { dir: "c", credentials: { token: { env: "lower" } } } } }, "."), /credentials.token must be/);
  assert.throws(() => parseConfig({ work: { kind: "connector", connector: { dir: "c", pathDirs: ["bin"] } } }, "."), /pathDirs/);
  const cfg = parseConfig({ work: { kind: "connector", refs: ["repo:g"], connector: { dir: "c", config: { repo: "o/n" }, credentials: { token: { env: "GH_TOKEN_FOR_HUB" }, key: { file: "/run/k" } }, pathDirs: ["/opt/bin"] } } }, "/hub");
  const got = cfg.work!.connector!;
  assert.deepEqual({ ...got, credentials: { ...got.credentials } }, { dir: "/hub/c", config: { repo: "o/n" }, credentials: { token: { env: "GH_TOKEN_FOR_HUB" }, key: { file: "/run/k" } }, pathDirs: ["/opt/bin"] });
});

test("without GlassWitness installed, its provider says so in a line instead of failing", async () => {
  const was = process.env.GLASSWITNESS_BIN;
  process.env.GLASSWITNESS_BIN = path.join(tmp(), "no-such-glasswitness");
  try {
    const gw = new GlassWitnessCli(undefined, "ana");
    await assert.rejects(gw.list(REFS), (e: Error) => e instanceof Unavailable && !e.message.includes("\n") && /isn't installed/.test(e.message));
    await assert.rejects(gw.claim("ion:" + "A".repeat(26)), Unavailable);
  } finally {
    if (was === undefined) delete process.env.GLASSWITNESS_BIN;
    else process.env.GLASSWITNESS_BIN = was;
  }
});

test("without BuildTime installed, estimates are simply absent, with a hint, and it isn't asked again at once", async () => {
  const was = process.env.BUILDTIME_BIN;
  process.env.BUILDTIME_BIN = path.join(tmp(), "no-such-buildtime");
  try {
    const bt = new BuildTime();
    await assert.rejects(bt.estimate({ title: "x", parts: [] }), (e: Error) => e instanceof Unavailable && /No estimates: BuildTime isn't installed/.test(e.message));
    // The second answer comes without starting anything: point it at something that would be noticed if it ran.
    process.env.BUILDTIME_BIN = "/bin/false";
    await assert.rejects(bt.estimate({ title: "y", parts: [] }), Unavailable);
    assert.equal(bt.cached({ title: "x", parts: [] }), undefined);
  } finally {
    if (was === undefined) delete process.env.BUILDTIME_BIN;
    else process.env.BUILDTIME_BIN = was;
  }
});

test("the web board and the feature routes work with any provider, and say plainly when one isn't set up", async () => {
  const { createHub } = await import("../src/server.ts");
  const { Sources } = await import("../src/sources.ts");
  const http = await import("node:http");
  const dir = tmp();
  const cfg = parseConfig({ localOwner: true, hostnames: ["127.0.0.1"], dataDir: dir, sources: [], project: { refs: REFS, phases: [] } }, ".");
  const local = new LocalWork(path.join(dir, "work"), "ana");
  const sub = await local.open("Slime", REFS);
  await local.open("Hop", [...REFS, `parent:${sub}`, "phase:1"]);
  const idea = await new FeatureDump(local, new FileFeedback(path.join(dir, "features")), REFS).add("Crafting", "ana");
  const broken = { ...local, holder: "x", list: async () => Promise.reject(new Unavailable("GlassWitness isn't installed here")) } as never;
  const ask = async (work: unknown, p: string, method = "GET", body?: unknown) => {
    const server = createHub({ cfg, identify: async () => ({ login: "ana", name: "Ana", role: "dev", via: "tailscale" }), sources: new Sources(cfg), work: work as never, features: new FeatureDump(work as never, new FileFeedback(path.join(dir, "features")), REFS), log: () => {} });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const port = (server.address() as import("node:net").AddressInfo).port;
      return await new Promise<{ status: number; json: Record<string, unknown> }>((resolve, reject) => {
        const req = http.request({ host: "127.0.0.1", port, path: p, method, headers: { host: `127.0.0.1:${port}`, origin: `http://127.0.0.1:${port}`, "content-type": "application/json" } }, (res) => {
          let t = "";
          res.on("data", (c) => (t += c));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, json: JSON.parse(t || "{}") }));
        });
        req.on("error", reject);
        req.end(body ? JSON.stringify(body) : undefined);
      });
    } finally {
      server.close();
    }
  };
  const board = await ask(local, "/api/work");
  assert.equal(board.status, 200);
  assert.equal(board.json.from, "this hub's task list");
  assert.deepEqual((board.json.ions as { title: string }[]).map((i) => i.title).sort(), ["Crafting", "Hop", "Slime"], "sub-tasks are on the board too");
  assert.equal((await ask(broken, "/api/work")).status, 503);
  assert.equal((await ask(broken, "/api/features")).status, 503);
  assert.equal((await ask(local, `/api/features/${idea}/vote`, "POST", { vote: -1 })).status, 200);
  assert.equal((await ask(local, "/api/features/..%2F..%2Fx/vote", "POST", { vote: 1 })).status, 404);
  assert.equal((await ask(local, "/api/features/task:abc/vote", "POST", { vote: 1 })).status, 404);
});

test("a change that would make the list too big to read is turned down, and the list stays readable", async () => {
  const dir = tmp();
  const w = new LocalWork(dir, "ana", Date.now, 4096);
  let refused: Error | undefined;
  for (let n = 0; n < 40 && !refused; n++) await w.open(`task ${n} ${"x".repeat(150)}`, REFS).catch((e: Error) => (refused = e));
  assert.match(String(refused?.message), /task list is full/);
  assert.ok(fs.statSync(path.join(dir, "tasks.json")).size <= 4096);
  assert.ok((await w.list(REFS)).length > 0, "what was written still reads");
});

test("a lock judged stale a moment ago but taken by someone else since is put back, not removed", () => {
  const dir = tmp();
  const lock = path.join(dir, "tasks.json.lock");
  fs.writeFileSync(lock, "live.holder");
  takeStale(lock);
  assert.equal(fs.readFileSync(lock, "utf8"), "live.holder", "the live holder's lock is back");
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith(".stale")), [], "nothing left aside");
  const old = new Date(Date.now() - 120_000);
  fs.utimesSync(lock, old, old);
  takeStale(lock);
  assert.ok(!fs.existsSync(lock), "a stale one goes");
});
