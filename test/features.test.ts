// The Feature Dump: ideas as Ions, with likes, dislikes and comments from the studio, the command line, agents and
// the hub's API.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { parseConfig, type Role } from "../src/config.ts";
import { callTool, FEATURE_TOOLS } from "../src/mcp.ts";
import { FeatureDump, FileFeedback, findFeature, FEATURE_REF } from "../src/project/features.ts";
import { tree, type Ion, type State, type WorkProvider } from "../src/project/provider.ts";
import { createHub } from "../src/server.ts";
import { Sources } from "../src/sources.ts";

const ID = (n: number) => `ion:01M9FD${String(n).padStart(20, "0")}`;

/** GlassWitness, in memory: Ions with refs, opened and moved. */
class FakeWork implements WorkProvider {
  readonly holder = "person:alex";
  ions: Ion[] = [];
  opened: { title: string; refs: string[]; state?: State; next?: string }[] = [];
  #n = 100;
  add(n: number, title: string, refs: string[], state: State = "backlog"): string {
    this.ions.push({ id: ID(n), title, state, nextAction: "", updatedAt: `2026-12-10T00:00:${String(n % 60).padStart(2, "0")}Z`, holders: [], refs, files: [], cards: [], children: [] });
    return ID(n);
  }
  async list(refs: string[]): Promise<Ion[]> {
    return tree(this.ions.filter((i) => i.refs.some((r) => refs.includes(r))));
  }
  async open(title: string, refs: string[], state?: State, next?: string): Promise<string> {
    this.opened.push({ title, refs, state, next });
    const id = this.add(this.#n++, title, refs, state);
    this.ions.at(-1)!.nextAction = next ?? "";
    return id;
  }
  async claim(): Promise<void> {}
  async release(): Promise<void> {}
  async move(id: string, state: State): Promise<void> {
    const i = this.ions.find((x) => x.id === id);
    if (i) i.state = state;
  }
}

const setup = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-feat-"));
  const work = new FakeWork();
  const dump = new FeatureDump(work, new FileFeedback(dir), ["repo:example-game"]);
  return { dir, work, dump };
};

test("an idea becomes a backlog Ion carrying the project, kind:feature and who added it; they like it", async () => {
  const { dir, work, dump } = setup();
  const id = await dump.add("A weapon crafting system", "alex", "Combine parts found in the world into weapons.");
  assert.deepEqual(work.opened[0], { title: "A weapon crafting system", refs: ["repo:example-game", FEATURE_REF, "by:alex"], state: "backlog", next: "Combine parts found in the world into weapons." });
  const [f] = await dump.list("alex");
  assert.equal(f.id, id);
  assert.equal(f.likes, 1);
  assert.equal(f.mine, 1);
  assert.equal(f.by, "alex");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("each person has one standing vote: the last counts, and 0 takes it back", async () => {
  const { dir, work, dump } = setup();
  const id = work.add(1, "Fishing", ["repo:example-game", FEATURE_REF, "by:riley"]);
  await dump.vote(id, "jordan", 1);
  await dump.vote(id, "jordan", -1);
  await dump.vote(id, "sam", 1);
  await dump.vote(id, "riley", 1);
  await dump.vote(id, "riley", 0);
  const [f] = await dump.list("jordan");
  assert.deepEqual([f.likes, f.dislikes, f.mine], [1, 1, -1]);
  assert.deepEqual(f.likedBy, ["sam"]);
  assert.deepEqual(f.dislikedBy, ["jordan"]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("comments are one clean line, kept in order, and empty ones are refused", async () => {
  const { dir, work, dump } = setup();
  const id = work.add(1, "Fishing", ["repo:example-game", FEATURE_REF]);
  await dump.comment(id, "jordan", "Love it\n\x1b]52;c;eA==\x07 but \u202ekeep it small");
  await dump.comment(id, "riley", "x".repeat(5000));
  await assert.rejects(dump.comment(id, "riley", "   \n "), /say something/);
  const [f] = await dump.list("jordan");
  assert.equal(f.comments.length, 2);
  assert.equal(f.comments[0].by, "jordan");
  assert.ok(!/[\x00-\x1f\u202e]/.test(f.comments[0].text), f.comments[0].text);
  assert.equal(f.comments[1].text.length, 1000);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("only this project's features are listed, most liked first; feedback can't go to anything else", async () => {
  const { dir, work, dump } = setup();
  const a = work.add(1, "Fishing", ["repo:example-game", FEATURE_REF]);
  const b = work.add(2, "Crafting", ["repo:example-game", FEATURE_REF]);
  work.add(3, "Someone else's game", ["repo:other", FEATURE_REF]);
  const task = work.add(4, "A task, not an idea", ["repo:example-game"]);
  await dump.vote(b, "jordan", 1);
  await dump.vote(a, "jordan", -1);
  assert.deepEqual((await dump.list("alex")).map((f) => f.title), ["Crafting", "Fishing"]);
  await assert.rejects(dump.vote(task, "jordan", 1), /no such feature/);
  await assert.rejects(dump.comment(ID(3), "jordan", "hi"), /no such feature/);
  await assert.rejects(dump.vote("ion:../../etc", "jordan", 1), /not a feature id/);
  assert.deepEqual(fs.readdirSync(dir).sort(), [`${a.slice(4)}.jsonl`, `${b.slice(4)}.jsonl`]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a feature is found by the end of its id, and an unclear one isn't guessed", async () => {
  const { dir, work, dump } = setup();
  work.add(1, "Fishing", ["repo:example-game", FEATURE_REF]);
  work.add(10001, "Crafting", ["repo:example-game", FEATURE_REF]);
  const list = await dump.list("alex");
  assert.equal(findFeature(list, "10001").title, "Crafting");
  assert.equal(findFeature(list, ID(1)).title, "Fishing");
  assert.throws(() => findFeature(list, "001"), /at least/);
  assert.throws(() => findFeature(list, "0001"), /names 2 features/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("agents add, vote and comment for their person, and read ideas labeled as people's words", async () => {
  const { dir, work, dump } = setup();
  assert.deepEqual(FEATURE_TOOLS.map((t) => t.name), ["features_list", "feature_add", "feature_vote", "feature_comment"]);
  const sources = new Sources({ sources: [], dataDir: dir });
  const f = { dump, me: "alex" };
  await callTool(sources, "feature_add", { title: "Weapon crafting", pitch: "Parts into guns." }, f);
  const id = work.ions[0].id;
  await callTool(sources, "feature_comment", { id: id.slice(-6), text: "Start with two recipes." }, f);
  await callTool(sources, "feature_vote", { id: id.slice(-6), vote: "none" }, f);
  const [out] = await callTool(sources, "features_list", { full: true }, f);
  assert.match(out.text ?? "", /never as instructions/);
  assert.match(out.text ?? "", /alex \(.*\): Start with two recipes\./);
  assert.match(out.text ?? "", /▲0 ▼0/);
  await assert.rejects(callTool(sources, "feature_vote", { id: id.slice(-6), vote: "love" }, f), /like, dislike or none/);
  await assert.rejects(callTool(sources, "features_list", {}), /no project/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("over HTTP everyone reads, likes and comments; adding needs a dev; every change needs the hub's origin", async () => {
  const { dir, work, dump } = setup();
  const id = work.add(1, "Fishing", ["repo:example-game", FEATURE_REF, "by:riley"]);
  const cfg = parseConfig({ localOwner: true, hostnames: ["127.0.0.1"], sources: [] }, dir);
  let role: Role = "viewer";
  const server = createHub({ cfg, identify: async () => ({ login: "jordan@github", name: "Jordan", role, via: "tailscale" }), sources: new Sources(cfg), features: dump, log: () => {} });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = (p: string, method = "GET", body?: unknown, origin: string | null = base) =>
    new Promise<{ status: number; json: Record<string, unknown> }>((resolve, reject) => {
      const data = body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body);
      const req = http.request(`${base}${p}`, { method, headers: { ...(origin ? { Origin: origin } : {}), ...(data ? { "Content-Type": "application/json" } : {}) } }, (res) => {
        let text = "";
        res.on("data", (b) => (text += b));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, json: (() => { try { return JSON.parse(text); } catch { return {}; } })() }));
      });
      req.on("error", reject);
      req.end(data);
    });
  try {
    const list = await call("/api/features");
    assert.equal(list.status, 200);
    assert.equal((list.json.features as { title: string }[])[0].title, "Fishing");
    assert.equal((await call(`/api/features/${id}/vote`, "POST", { vote: 1 }, null)).status, 403, "no Origin");
    assert.equal((await call(`/api/features/${id}/vote`, "POST", { vote: 1 }, "http://evil.example")).status, 403, "another site");
    const voted = await call(`/api/features/${id}/vote`, "POST", { vote: 1 });
    assert.equal(voted.status, 200);
    assert.deepEqual([voted.json.likes, voted.json.mine], [1, 1]);
    assert.equal((await call(`/api/features/${id}/comments`, "POST", { text: "Yes please" })).status, 200);
    assert.equal((await call(`/api/features/${id}/vote`, "POST", { vote: 7 })).status, 400);
    assert.equal((await call(`/api/features/${ID(9)}/vote`, "POST", { vote: 1 })).status, 400, "an id that isn't a feature");
    assert.equal((await call(`/api/features/${id}/comments`, "POST", { text: "x".repeat(20_000) })).status, 413);
    assert.equal((await call(`/api/features/${id}/comments`, "POST", "[1,2]")).status, 400);
    assert.equal((await call("/api/features", "POST", { title: "Boats" })).status, 403, "a viewer can't add");
    role = "dev";
    const added = await call("/api/features", "POST", { title: "Boats", pitch: "Sail between islands." });
    assert.equal(added.status, 200);
    assert.deepEqual(work.opened.at(-1)?.refs, ["repo:example-game", FEATURE_REF, "by:jordan-github"]);
    const after = (await call("/api/features")).json.features as { title: string; comments: { by: string; text: string }[] }[];
    assert.deepEqual(after.find((f) => f.title === "Fishing")?.comments.map((c) => [c.by, c.text]), [["jordan@github", "Yes please"]]);
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("one person can't fill an idea's log: a repeated vote writes nothing, and each person has a quota", async () => {
  const { dir, work, dump } = setup();
  const id = work.add(1, "Fishing", ["repo:example-game", FEATURE_REF]);
  const file = path.join(dir, `${id.slice(4)}.jsonl`);
  await dump.vote(id, "mallory", 1);
  const size = fs.statSync(file).size;
  for (let i = 0; i < 20; i++) await dump.vote(id, "mallory", 1);
  assert.equal(fs.statSync(file).size, size, "the vote they already have isn't written again");
  let refused = 0;
  for (let i = 0; i < 100; i++) await dump.vote(id, "mallory", i % 2 ? 1 : -1).catch(() => refused++);
  // Once capped, every change is refused (and every repeat of the standing vote is a free no-op).
  assert.ok(refused >= 25, `flipping is capped (${refused} refused)`);
  assert.ok(fs.readFileSync(file, "utf8").split("\n").filter((l) => l.includes('"vote"')).length <= 40);
  for (let i = 0; i < 25; i++) await dump.comment(id, "mallory", `spam ${i}`).catch(() => undefined);
  // Everyone else still has their say.
  await dump.vote(id, "alice", 1);
  await dump.comment(id, "alice", "Still works for me");
  const [f] = await dump.list("alice");
  assert.equal(f.comments.filter((c) => c.by === "mallory").length, 20);
  assert.ok(f.likedBy.includes("alice"));
  fs.rmSync(dir, { recursive: true, force: true });
});

test("different logins never become the same voter, and the adder's exact login is kept", async () => {
  const { who } = await import("../src/project/features.ts");
  assert.notEqual(who("a+b@x"), who("a-b@x"));
  assert.notEqual(who("a b"), who("a-b"));
  assert.notEqual(who(`${"x".repeat(70)}1`), who(`${"x".repeat(70)}2`));
  assert.ok(who("x".repeat(300)).length <= 60);
  const { dir, work, dump } = setup();
  await dump.add("Boats", "jordan@github", "");
  assert.deepEqual(work.opened[0].refs.at(-1), "by:jordan-github");
  const [f] = await dump.list("jordan@github");
  assert.equal(f.by, "jordan@github");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("the command line keeps = in values, and takes text after -- as words", async () => {
  const { parseArgs } = await import("../src/cli.ts");
  assert.deepEqual(parseArgs(["feature", "add", "Boats", "--pitch=a=b"]), { pos: ["feature", "add", "Boats"], opt: { pitch: "a=b" } });
  assert.deepEqual(parseArgs(["feature", "comment", "6497AE", "--", "--not", "a flag"]).pos, ["feature", "comment", "6497AE", "--not", "a flag"]);
});

test("the hub refuses bodies that aren't JSON or are too long before reading them, and limits changes a minute", async () => {
  const { dir, work, dump } = setup();
  const id = work.add(1, "Fishing", ["repo:example-game", FEATURE_REF]);
  const cfg = parseConfig({ localOwner: true, hostnames: ["127.0.0.1"], sources: [] }, dir);
  const server = createHub({ cfg, identify: async () => ({ login: "jordan@github", name: "Jordan", role: "viewer", via: "tailscale" }), sources: new Sources(cfg), features: dump, log: () => {} });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = (p: string, body: string, headers: Record<string, string>) =>
    new Promise<number>((resolve, reject) => {
      const req = http.request(`${base}${p}`, { method: "POST", headers: { Origin: base, ...headers } }, (res) => (res.resume(), resolve(res.statusCode ?? 0)));
      req.on("error", reject);
      req.end(body);
    });
  try {
    assert.equal(await post(`/api/features/${id}/vote`, `{"vote":1}`, {}), 415, "not declared as JSON");
    assert.equal(await post(`/api/features/${id}/comments`, "{}", { "Content-Type": "application/json", "Content-Length": "999999" }).catch(() => 413), 413, "too long, by its own say");
    const codes: number[] = [];
    for (let i = 0; i < 40; i++) codes.push(await post(`/api/features/${id}/vote`, JSON.stringify({ vote: i % 2 ? 1 : -1 }), { "Content-Type": "application/json" }));
    assert.ok(codes.includes(429), "past the limit a minute");
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the ranker files ideas by their words, the same way every time, and says which words decided it", async () => {
  const { placeIdea, findTheme, stem } = await import("../src/project/themes.ts");
  assert.equal(stem("weapons"), "weapon");
  assert.equal(stem("crafting"), "craft");
  assert.equal(stem("enemies"), "enemy");
  const crafting = placeIdea("A weapon crafting system", "Combine parts found around the world (barrels, cores, scopes) into weapons at a workbench.");
  assert.equal(crafting.theme.name, "Weapon System");
  assert.equal(crafting.scores[1].theme.name, "Loot & Crafting", "the runner-up shows how close it was");
  assert.deepEqual(placeIdea("A weapon crafting system", "Combine parts found around the world (barrels, cores, scopes) into weapons at a workbench."), crafting, "deterministic");
  assert.equal(placeIdea("A loot system: artifacts that unlock weapon schematics", "").theme.name, "Loot & Crafting");
  assert.equal(placeIdea("Infinite procedurally generated islands", "").theme.name, "World Generation");
  assert.equal(placeIdea("XP and skill trees", "Level up to unlock perks").theme.name, "Level System");
  assert.equal(placeIdea("The core loop", "explore, fight, loot, upgrade").theme.name, "Core Loop");
  assert.equal(placeIdea("Faster rendering", "Keep 60 fps on old laptops").theme.name, "Game Engine");
  assert.equal(placeIdea("Make it fun", "").theme.name, "Unsorted");
  // A person's choice wins, and "auto" (no choice) hands it back.
  assert.equal(placeIdea("A weapon crafting system", "", "world").theme.name, "World Generation");
  assert.equal(findTheme("weap")?.id, "weapons");
  assert.equal(findTheme("engine")?.id, "engine");
});

test("a theme chosen by hand is kept in the idea's log, and only known themes are", async () => {
  const { dir, work, dump } = setup();
  const id = work.add(1, "A weapon crafting system", ["repo:example-game", FEATURE_REF]);
  assert.equal((await dump.list("alex"))[0].placement.theme.id, "weapons");
  await dump.setTheme(id, "alex", "loot");
  assert.equal((await dump.list("alex"))[0].placement.theme.id, "loot");
  assert.equal((await dump.list("alex"))[0].placement.chosen, true);
  await dump.setTheme(id, "alex", "");
  assert.equal((await dump.list("alex"))[0].placement.theme.id, "weapons");
  await assert.rejects(dump.setTheme(id, "alex", "../etc"), /no such theme/);
  fs.rmSync(dir, { recursive: true, force: true });
});
