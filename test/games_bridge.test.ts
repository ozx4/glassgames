// A studio with two games: the bridge keeps each game's tasks, ideas and estimates apart, and the door opens the game asked for.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { test } from "node:test";
import os from "node:os";
import { BridgeClient, BridgeWork, bridgeGamesOf, createGamesBridge, type BridgeDeps } from "../src/bridge.ts";
import { gameForDoor } from "../src/studio/session.ts";
import { parseConfig } from "../src/config.ts";
import { containerConfig } from "../src/host_core.ts";
import { gamesOf, withGame } from "../src/games.ts";
import { tree, type Ion, type State, type WorkProvider } from "../src/project/provider.ts";
import { paneArgv } from "../src/workspace/layouts.ts";

const ID = (n: number) => `ion:01M9FS${String(n).padStart(20, "0")}`;
const ion = (n: number, refs: string[]): Ion => ({ id: ID(n), title: `task ${n}`, state: "ready", nextAction: "", updatedAt: "2026-12-10T00:00:00Z", holders: [], refs, files: [], cards: [], children: [], });

/** One owner's memory holding both games' tasks, recording who did what. */
const ions = [ion(1, ["repo:alpha"]), ion(2, ["repo:alpha", "kind:feature"]), ion(3, ["repo:beta"]), ion(4, ["repo:beta", "kind:feature"])];
function owners() {
  const did: string[] = [];
  const work = (person: string): WorkProvider => ({
    holder: `person:${person}`,
    list: async (refs) => tree(ions.filter((i) => i.refs.some((r) => refs.includes(r)))),
    claim: async (id) => void did.push(`${person} claim ${id}`),
    release: async (id) => void did.push(`${person} release ${id}`),
    move: async (id, state: State) => void did.push(`${person} move ${id} ${state}`),
    open: async (title, refs) => (did.push(`${person} open ${title} ${refs.join(",")}`), ID(99)),
  });
  return { did, work };
}

async function twoGames() {
  const o = owners();
  const knocks: string[] = [];
  const deps = (refs: string[]): BridgeDeps => ({ refs, token: "t0ken", work: o.work, join: (k) => (knocks.push(k.machine ?? "?"), { status: "waiting", role: "dev", request: { check: "ABCD" } } as never) });
  const server = createGamesBridge("t0ken", [{ id: "alpha", deps: deps(["repo:alpha"]) }, { id: "beta", deps: deps(["repo:beta"]) }]);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { ...o, knocks, server, client: (game?: string, person = "jordan@github", token = "t0ken") => new BridgeClient(url, token, person, game) };
}

test("a co-dev who opens game B sees and claims game B's tasks and ideas, never game A's", async () => {
  const b = await twoGames();
  try {
    const a = new BridgeWork(b.client("alpha"));
    const beta = new BridgeWork(b.client("beta"));
    assert.deepEqual((await a.list(["repo:alpha"])).map((i) => i.id), [ID(1), ID(2)]);
    assert.deepEqual((await beta.list(["repo:beta"])).map((i) => i.id), [ID(3), ID(4)]);
    assert.deepEqual((await beta.list(["kind:feature"])).map((i) => i.id), [ID(4)], "game B's ideas are B's alone");
    assert.deepEqual((await a.list(["kind:feature"])).map((i) => i.id), [ID(2)]);
    // Another game's refs are refused, not answered.
    await assert.rejects(beta.list(["repo:alpha"]), /only the project's refs/);
    await beta.claim(ID(3));
    await assert.rejects(beta.claim(ID(1)), /not one of the project's tasks/);
    await assert.rejects(a.claim(ID(3)), /not one of the project's tasks/);
    await beta.open("Boats", ["repo:beta"]);
    await assert.rejects(beta.open("Wrong game", ["repo:alpha"]), /project's refs/);
    assert.deepEqual(b.did, [`jordan@github claim ${ID(3)}`, "jordan@github open Boats repo:beta"]);
  } finally {
    b.server.close();
  }
});

test("a request that names no game is the first game's; a game the studio doesn't hold is refused, never answered with another's tasks", async () => {
  const b = await twoGames();
  try {
    assert.deepEqual((await new BridgeWork(b.client()).list(["repo:alpha"])).map((i) => i.id), [ID(1), ID(2)]);
    await assert.rejects(b.client("gamma").call("/work/list", { refs: ["repo:alpha"] }), /no such game/);
    await assert.rejects(b.client("gamma", "jordan@github", "wrong").call("/work/list", { refs: ["repo:alpha"] }), /who are you/, "the token is checked before anything is said about games");
    await assert.rejects(b.client("alpha", "jordan@github", "wrong").call("/work/list", { refs: ["repo:alpha"] }), /who are you/);
  } finally {
    b.server.close();
  }
});

test("invites and join requests stay studio-wide: a knock is answered whichever game's route it comes on", async () => {
  const b = await twoGames();
  try {
    const knock = { token: "A".repeat(26), from: "100.64.0.9", machine: "laptop" };
    await b.client("alpha", "door").call("/join/knock", knock);
    await b.client("beta", "door").call("/join/knock", knock);
    await b.client(undefined, "door").call("/join/knock", knock);
    assert.deepEqual(b.knocks, ["laptop", "laptop", "laptop"]);
  } finally {
    b.server.close();
  }
});

const cfg = () =>
  parseConfig(
    {
      name: "S",
      localOwner: true,
      sources: [{ id: "a", repo: "/g/alpha", command: ["t"] }, { id: "b", repo: "/g/beta", command: ["t"] }],
      games: [
        { id: "alpha", name: "Alpha", github: "o/alpha", sources: ["a"], project: { name: "Alpha", refs: ["repo:alpha"], phases: [{ id: "1", name: "Start" }], repo: "/g/alpha" } },
        { id: "beta", name: "Beta", github: "o/beta", sources: ["b"], project: { name: "Beta", refs: ["repo:beta"], phases: [], repo: "/g/beta" } },
      ],
    },
    "/",
  );

test("the container's config gives each game its own project and GitHub repo, so the shared studio asks the bridge about the game it shows", () => {
  const out = containerConfig(cfg(), { people: {}, hostname: "g", platform: "darwin", port: 8791 });
  const inside = parseConfig({ ...(out as object), dataDir: "/data" } as never, "/");
  assert.equal(inside.project?.name, "Alpha");
  const beta = withGame(inside, "beta");
  assert.deepEqual([beta.project?.name, beta.project?.refs, beta.github], ["Beta", ["repo:beta"], "o/beta"], "game B's studio has B's project, not A's");
  assert.equal(gamesOf(inside).length, 2);
});

test("the bridge always starts from the studio's first game, even when it has no project: that game's tasks are refused, the later games keep their places", () => {
  const c = parseConfig({ sources: [], games: [{ id: "first", name: "First", github: "o/first" }, { id: "noproj", name: "No Project" }, { id: "second", name: "Second", project: { name: "Second", refs: ["repo:second"], phases: [] } }] }, "/");
  const games = bridgeGamesOf(c);
  assert.deepEqual(games.map((g) => [g.id, g.refs]), [["first", []], ["second", ["repo:second"]]], "the first stays first (no refs: every task route refuses); a later game with no project has nothing to serve");
  assert.equal(games[0].github, "o/first", "its GitHub repo stays with it");
  // Served: a request naming no game gets the first game's refusal, never the second game's tasks.
  const withProject = parseConfig({ sources: [], games: [{ id: "a", name: "A", project: { name: "A", refs: ["repo:a"], phases: [] } }, { id: "b", name: "B", project: { name: "B", refs: ["repo:b"], phases: [], buildtime: { language: "csharp" } } }] }, "/");
  assert.deepEqual(bridgeGamesOf(withProject).map((g) => g.id), ["a", "b"]);
  assert.deepEqual(bridgeGamesOf(withProject)[1].buildtime, { language: "csharp" });
});

test("a first game with no project answers every task request with a refusal, and the second game's tasks are only for a request that names it", async () => {
  const o = owners();
  const first: BridgeDeps = { refs: [], token: "t0ken", work: o.work };
  const second: BridgeDeps = { refs: ["repo:beta"], token: "t0ken", work: o.work };
  const server = createGamesBridge("t0ken", [{ id: "first", deps: first }, { id: "second", deps: second }]);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    await assert.rejects(new BridgeWork(new BridgeClient(url, "t0ken", "jordan@github")).list(["repo:beta"]), /only the project's refs/);
    await assert.rejects(new BridgeWork(new BridgeClient(url, "t0ken", "jordan@github", "first")).claim(ID(3)), /not one of the project's tasks/);
    assert.deepEqual((await new BridgeWork(new BridgeClient(url, "t0ken", "jordan@github", "second")).list(["repo:beta"])).map((i) => i.id), [ID(3), ID(4)]);
  } finally {
    server.close();
  }
});

test("one rate limit for a person across the games: their writes a minute count together", async () => {
  const b = await twoGames();
  try {
    const a = new BridgeWork(b.client("alpha"));
    const beta = new BridgeWork(b.client("beta"));
    for (let i = 0; i < 30; i++) await a.claim(ID(1));
    for (let i = 0; i < 30; i++) await beta.claim(ID(3));
    await assert.rejects(a.claim(ID(1)), /too many requests/, "the 61st write is refused, whichever game it is in");
    await assert.rejects(beta.claim(ID(3)), /too many requests/);
    await new BridgeWork(b.client("alpha", "someone-else@github")).claim(ID(1));
  } finally {
    b.server.close();
  }
});

test("the door: `pane VIEW GAME` and `game GAME` hand the studio a plain game id; a malformed one is said so, never turned into the first game", () => {
  const text = fs.readFileSync(path.join(import.meta.dirname, "../bin/studio-shell"), "utf8");
  assert.ok(!/\$@|\$\*|eval|\$\(/.test(text));
  // The whole script, with the program it runs swapped for env, which prints what the studio would be given.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gg-shell-"));
  const script = path.join(dir, "studio-shell");
  fs.writeFileSync(script, text.replace("/usr/local/bin/node /app/src/studio/session.ts", "/usr/bin/env"), { mode: 0o755 });
  const given = (...args: string[]) => {
    const out = spawnSync("/bin/sh", [script, ...args], { encoding: "utf8", env: { PATH: "/usr/bin:/bin" } }).stdout;
    const v = (k: string) => new RegExp(`^${k}=(.*)$`, "m").exec(out)?.[1] ?? "";
    return { view: v("STUDIO_VIEW"), game: v("STUDIO_GAME"), bad: v("STUDIO_GAME_BAD") };
  };
  assert.deepEqual(given("-c", "pane tasks beta"), { view: "tasks", game: "beta", bad: "" });
  assert.deepEqual(given("-c", "game beta-2"), { view: "", game: "beta-2", bad: "" });
  assert.deepEqual(given("-c", "pane tasks"), { view: "tasks", game: "", bad: "" });
  assert.deepEqual(given(), { view: "", game: "", bad: "" });
  for (const bad of ["pane tasks Beta", "pane tasks be;ta", "pane tasks $(id)", "pane tasks -x", "game Beta", "game b/c", "game", "game ", `game ${"a".repeat(41)}`, "pane tasks beta gamma"]) {
    const r = given("-c", bad);
    assert.deepEqual([r.game, r.bad], ["", "1"], bad);
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

test("the door tells a co-dev when the game isn't one of the studio's, or isn't an id, and says nothing when none was asked for", () => {
  const games = [{ id: "alpha" }, { id: "beta" }];
  assert.deepEqual(gameForDoor({ STUDIO_GAME: "beta" }, games), { id: "beta" });
  assert.equal(gameForDoor({}, games), undefined);
  assert.equal(gameForDoor({ STUDIO_GAME: "" }, games), undefined);
  assert.match(gameForDoor({ STUDIO_GAME: "gamma" }, games) as string, /no game "gamma": alpha, beta/);
  assert.match(gameForDoor({ STUDIO_GAME_BAD: "1" }, games) as string, /isn't a game id/);
  assert.match(gameForDoor({ STUDIO_GAME_BAD: "1", STUDIO_GAME: "beta" }, games) as string, /isn't a game id/);
});

test("a co-dev's workspace asks the shared studio for a game by id, over ssh", () => {
  const o = { remote: "studio@glassgames", node: "node", cli: "/c.ts" };
  assert.deepEqual(paneArgv({ label: "tasks", kind: "studio", view: "tasks" }, { ...o, game: "beta" }), ["ssh", "-t", "--", "studio@glassgames", "pane", "tasks", "beta"]);
  assert.deepEqual(paneArgv({ label: "studio", kind: "studio" }, { ...o, game: "beta" }), ["ssh", "-t", "--", "studio@glassgames", "game", "beta"]);
  assert.deepEqual(paneArgv({ label: "studio", kind: "studio" }, o), ["ssh", "-t", "--", "studio@glassgames"]);
  assert.throws(() => paneArgv({ label: "studio", kind: "studio" }, { ...o, game: "Be; rm" }), /isn't a game id/);
});
