import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";
import type { Loaded } from "../src/core/load.ts";
import { parseConfig, type HubConfig } from "../src/config.ts";
import { assetThumbs, cardOf, ensureThumb, initialsOf, pickHero, placeholderCard, THUMB_H, THUMB_W, thumbNow } from "../src/game_thumb.ts";
import { addGame, chooseGame, effectiveSettings, findGame, gamesOf, gameSettingsPath, loadGameSettings, lastGame, noteOpened, removeGame, renameGame, setGameSetting, withGame } from "../src/games.ts";
import { gameOptions, gamesCommand, type GamesDeps } from "../src/games_cmd.ts";
import { pickStart } from "../src/studio/start.ts";
import { paneInit, withoutAutoStart } from "../src/workspace/pane.ts";
import { choices } from "../src/workspace/agents.ts";
import { containerConfig, mirrorGames, runArgs, type RunSettings } from "../src/host_core.ts";
import { MANIFEST_FORMAT, validateManifest } from "../src/manifest.ts";
import { AGENT_SETTABLE, gameTool, GAME_TOOLS } from "../src/mcp.ts";
import { THEME_NAMES, applyTheme, PALETTES } from "../src/studio/palettes.ts";
import { decodePng as decodeSync } from "../src/view/draw.ts";
import { loadAssets } from "../src/view/model.ts";
import { hubMcpConfig } from "../src/workspace/agents.ts";
import { paneArgv } from "../src/workspace/layouts.ts";
import { loadSettings, saveSettings, STUDIO_TABS } from "../src/workspace/saved.ts";
import { realSetupRun } from "../src/setup_run.ts";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "gg-games-"));
const pack = (b: number[]) => zlib.deflateRawSync(Buffer.from(b)).toString("base64");

/** A 4x3 sprite and a 8x4 two-frame scene, drawn in two colors. */
const manifest = (o: { scenes?: boolean; anims?: boolean } = {}) =>
  validateManifest({
    format: MANIFEST_FORMAT,
    name: "Fake",
    palette: ["#ff0000", "#00ff00"],
    groups: o.anims === false ? [] : [{ id: "hero", name: "Hero", variants: ["a"], anims: [{ id: "run", name: "run", secs: 0.1, loop: true, frames: [[{ w: 4, h: 3, ax: 0, ay: 0, px: pack(new Array(12).fill(0)) }]] }, { id: "idle", name: "idle", secs: 0.1, loop: true, frames: [[{ w: 4, h: 3, ax: 0, ay: 0, px: pack(new Array(12).fill(1)) }]] }] }],
    scenes: o.scenes === false ? [] : [{ id: "intro", name: "Intro", w: 8, h: 4, fps: 20, frames: 2, delta: "xor", pixels: pack([...new Array(32).fill(1), ...new Array(32).fill(0)]) }],
  });
const loaded = (o: Parameters<typeof manifest>[0] = {}, commit = "c1"): Loaded => {
  const m = manifest(o);
  return { built: { commit } as Loaded["built"], manifest: m, assets: loadAssets(m) };
};

const hubJson = (dir: string, extra: Record<string, unknown> = {}) => {
  const file = path.join(dir, "hub.json");
  fs.writeFileSync(file, JSON.stringify({ name: "Studio", localOwner: true, people: {}, dataDir: path.join(dir, "data"), sources: [{ id: "drake", name: "Drake", repo: "/g/drake", command: ["tool", "{repo}"] }], project: { name: "Drake", refs: ["repo:drake"], phases: [], repo: "/g/drake" }, github: "example-org/drake", ...extra }, null, 2));
  return file;
};

// ---------- the model and its migration ----------

test("a studio with no games list is a list of one, with everything it had", () => {
  const cfg = parseConfig({ name: "S", people: {}, sources: [{ id: "a", repo: "/g/a", command: ["t"] }, { id: "b", repo: "/g/b", command: ["t"] }], project: { name: "Ember Drake", refs: ["repo:ed"], phases: [], repo: "/g/a" }, github: "o/ed" }, "/");
  const games = gamesOf(cfg);
  assert.equal(games.length, 1);
  assert.deepEqual({ id: games[0].id, name: games[0].name, github: games[0].github, repo: games[0].repo, sources: games[0].sources }, { id: "ember-drake", name: "Ember Drake", github: "o/ed", repo: "/g/a", sources: ["a", "b"] });
  // Seen as that game, the config is the config it was (the games list aside).
  const same = withGame(cfg, "ember-drake");
  assert.deepEqual(same.project, cfg.project);
  assert.equal(same.github, cfg.github);
  assert.deepEqual(same.sources, cfg.sources);
  assert.equal(parseConfig({ name: "S", sources: [] }, "/").games, undefined);
});

test("a game's own project, GitHub repo and sources; the first game stays the studio's project and github", () => {
  const cfg = parseConfig(
    {
      name: "S",
      sources: [{ id: "a", repo: "/g/a", command: ["t"] }, { id: "b", repo: "/g/b", command: ["t"] }],
      games: [
        { id: "alpha", name: "Alpha", github: "o/alpha", sources: ["a"], project: { name: "Alpha", refs: ["repo:alpha"], phases: [], repo: "/g/a" } },
        { id: "beta", name: "Beta", sources: ["b"], project: { name: "Beta", refs: ["repo:beta"], phases: [], repo: "/g/b" } },
      ],
    },
    "/",
  );
  assert.equal(cfg.project?.name, "Alpha");
  assert.equal(cfg.github, "o/alpha");
  const beta = withGame(cfg, "Beta");
  assert.equal(beta.project?.name, "Beta");
  assert.equal(beta.github, undefined);
  assert.deepEqual(beta.sources.map((s) => s.id), ["b"]);
  assert.equal(beta.games, undefined);
  assert.equal(findGame(gamesOf(cfg), "o/alpha").id, "alpha");
  assert.equal(findGame(gamesOf(cfg), "be").id, "beta", "an unambiguous start of an id");
  assert.throws(() => findGame(gamesOf(cfg), "gamma"), /No game "gamma".*alpha, beta/);
});

test("games are checked: ids, duplicates and sources that exist", () => {
  const base = { sources: [{ id: "a", repo: "/g/a", command: ["t"] }] };
  assert.throws(() => parseConfig({ ...base, games: [{ id: "Bad Id", name: "x" }] }, "/"), /games\[0\]\.id/);
  assert.throws(() => parseConfig({ ...base, games: [{ id: "x", name: "x" }, { id: "x", name: "y" }] }, "/"), /twice/);
  assert.throws(() => parseConfig({ ...base, games: [{ id: "x", name: "x", sources: ["nope"] }] }, "/"), /sources/);
  assert.throws(() => parseConfig({ ...base, games: [{ id: "x", name: "x", github: "not a repo" }] }, "/"), /github/);
});

test("adding a game to a one-game hub.json makes a list of two and changes nothing about the first", () => {
  const dir = tmp();
  const file = hubJson(dir);
  const before = parseConfig(JSON.parse(fs.readFileSync(file, "utf8")), dir);
  const added = addGame(file, { name: "Moon Base", repo: "/g/moon", github: "example-org/moon", assetCommand: ["tool", "{repo}"] });
  assert.equal(added.id, "moon-base");
  const after = parseConfig(JSON.parse(fs.readFileSync(file, "utf8")), dir);
  const [first, second] = gamesOf(after);
  assert.deepEqual({ id: first.id, name: first.name, sources: first.sources, github: first.github }, { id: "drake", name: "Drake", sources: ["drake"], github: "example-org/drake" });
  assert.deepEqual(second.sources, ["moon-base"]);
  assert.deepEqual(after.project, before.project, "the studio's own project is still the first game's");
  assert.equal(after.github, before.github);
  assert.deepEqual(withGame(after, "drake").sources.map((s) => s.id), ["drake"], "the first game doesn't pick up the new game's art");
  assert.equal(fs.statSync(file).mode & 0o077, 0, "hub.json names people: 0600");
  assert.throws(() => addGame(file, { name: "moon base", repo: "/g/other" }), /already a game named/);
  assert.throws(() => addGame(file, { name: "Other", repo: "/g/moon" }), /already one of the games/);
  assert.throws(() => addGame(file, { name: "Rel", repo: "rel/path" }), /full path/);
  // The same name in another case of folder gets its own id.
  assert.equal(addGame(file, { name: "Moon-Base!", repo: "/g/moon2" }).id, "moon-base-2");
});

test("remove and rename: the first game's place is taken by the next, the last game stays, an id never changes", () => {
  const dir = tmp();
  const file = hubJson(dir);
  addGame(file, { name: "Moon Base", repo: "/g/moon", assetCommand: ["tool"] });
  assert.equal(renameGame(file, "moon-base", "Lunar Base").id, "moon-base");
  assert.equal(gamesOf(parseConfig(JSON.parse(fs.readFileSync(file, "utf8")), dir))[1].name, "Lunar Base");
  assert.throws(() => renameGame(file, "drake", "lunar base"), /already a game named/);
  renameGame(file, "drake", "Ember Rising");
  assert.equal(parseConfig(JSON.parse(fs.readFileSync(file, "utf8")), dir).project?.name, "Ember Rising");
  removeGame(file, "drake");
  const left = parseConfig(JSON.parse(fs.readFileSync(file, "utf8")), dir);
  assert.equal(left.project?.name, "Lunar Base");
  assert.equal(left.github, undefined, "the removed game's GitHub repo went with it");
  assert.deepEqual(left.sources.map((s) => s.id), ["moon-base"], "its art source went with it");
  assert.throws(() => removeGame(file, "moon-base"), /only game/);
});

// ---------- each person's settings per game ----------

test("game settings are personal and per game, over the workspace's own, and validated", () => {
  const dir = tmp();
  const file = path.join(dir, "workspace.json");
  saveSettings({ layout: "standard", window: "half", agent: "claude" }, file);
  setGameSetting("alpha", "layout", "verbose", file);
  setGameSetting("alpha", "theme", "ember", file);
  setGameSetting("alpha", "tab", "claims", file);
  setGameSetting("alpha", "bypass", "on", file);
  setGameSetting("alpha", "hero", "scene/intro", file);
  setGameSetting("beta", "window", "full", file);
  assert.deepEqual(effectiveSettings("alpha", file), { layout: "verbose", window: "half", agent: "claude", theme: "ember", tab: "claims", bypass: true }, "the game's over the workspace's; the hero is for the thumbnail, not the launch");
  assert.equal(effectiveSettings("beta", file).layout, "standard");
  assert.equal(effectiveSettings("beta", file).window, "full");
  assert.equal(effectiveSettings(undefined, file).layout, "standard");
  assert.deepEqual(loadSettings(file), { layout: "standard", window: "half", agent: "claude" }, "the workspace's own file is untouched");
  assert.equal(path.dirname(gameSettingsPath("alpha", file)), path.join(dir, "games"));
  assert.equal(fs.statSync(gameSettingsPath("alpha", file)).mode & 0o077, 0);
  setGameSetting("alpha", "theme", undefined, file);
  assert.equal(loadGameSettings("alpha", file).theme, undefined);
  assert.equal(loadGameSettings("alpha", file).tab, "claims", "unset takes back one setting only");
  assert.throws(() => setGameSetting("alpha", "theme", "neon", file), /theme is one of slate, midnight, ember, moss/);
  assert.throws(() => setGameSetting("alpha", "tab", "nowhere", file), /tab is one of/);
  assert.throws(() => setGameSetting("alpha", "layout", "huge", file), /layout is one of/);
  assert.throws(() => setGameSetting("alpha", "agent", "nobody", file), /No agent/);
  assert.throws(() => setGameSetting("alpha", "bypass", "maybe", file), /true or false/);
  assert.throws(() => setGameSetting("alpha", "colour", "x", file), /No game setting/);
  assert.throws(() => setGameSetting("../evil", "layout", "minimal", file), /isn't a game id/);
});

test("the last game opened is the one the studio opens on; a game never opened loses to one that was", () => {
  const dir = tmp();
  const file = path.join(dir, "workspace.json");
  const cfg = parseConfig({ sources: [], games: [{ id: "a", name: "A" }, { id: "b", name: "B" }, { id: "c", name: "C" }] }, "/");
  const games = gamesOf(cfg);
  assert.equal(lastGame(games, file).id, "a");
  noteOpened("b", 1000, file);
  noteOpened("c", 500, file);
  assert.equal(lastGame(games, file).id, "b");
  assert.equal(chooseGame(cfg, undefined, file).id, "b");
  assert.equal(chooseGame(cfg, "c", file).id, "c");
  assert.equal(loadGameSettings("b", file).openedAt, 1000);
});

test("the themes are the studio's own default plus alternatives, and applying one twice is the same as once; slate restores", () => {
  assert.deepEqual([...THEME_NAMES], ["slate", "midnight", "ember", "moss"]);
  const colors = { ink: "#E8ECF4", muted: "#A3ABBA", dim: "#6A7384", panel: "#171A22", well: "#22262F", accent: "#7792C6", sel: "#283C64", red: "#FF93A4" };
  const tabs = { overview: { color: "#7792C6" }, claims: { color: "#EECB6A" } };
  const slate = JSON.stringify({ colors, tabs });
  applyTheme("ember", colors, tabs);
  assert.equal(colors.panel, PALETTES.ember.base.panel);
  assert.equal(colors.red, "#FF93A4", "a color a theme leaves out keeps slate's");
  assert.notEqual(tabs.claims.color, "#EECB6A");
  const once = JSON.stringify({ colors, tabs });
  applyTheme("ember", colors, tabs);
  assert.equal(JSON.stringify({ colors, tabs }), once);
  applyTheme("slate", colors, tabs);
  assert.equal(JSON.stringify({ colors, tabs }), slate);
});

test("the studio opens on a game's theme and tab; flags win over the tab; the shared studio never notes or reads a person's own settings", () => {
  const dir = tmp();
  const file = path.join(dir, "workspace.json");
  const cfg = parseConfig({ sources: [], games: [{ id: "a", name: "A" }, { id: "b", name: "B" }] }, "/");
  setGameSetting("b", "theme", "moss", file);
  setGameSetting("b", "tab", "claims", file);
  const one = pickStart(cfg, { game: "b", shared: false, settingsFile: file });
  assert.deepEqual([one.game?.id, one.index, one.theme, one.tab, one.cfg.games], ["b", 1, "moss", "claims", undefined]);
  assert.ok(loadGameSettings("b", file).openedAt, "opening notes the game");
  // --mode, --open and a pane's own view keep their say over the default tab.
  assert.equal(pickStart(cfg, { game: "b", shared: false, mode: "assets", settingsFile: file }).tab, undefined);
  assert.equal(pickStart(cfg, { game: "b", shared: false, open: "x/y", settingsFile: file }).tab, undefined);
  assert.equal(pickStart(cfg, { game: "b", shared: false, pane: true, settingsFile: file }).tab, undefined);
  // No --game: the one opened last.
  assert.equal(pickStart(cfg, { shared: false, settingsFile: file }).game?.id, "b");
  // Shared: the game asked for, else the first; nothing read from, or written to, the host's own settings.
  const other = path.join(dir, "shared", "workspace.json");
  const shared = pickStart(cfg, { shared: true, settingsFile: other });
  assert.deepEqual([shared.game?.id, shared.theme, shared.tab], ["a", undefined, undefined]);
  assert.equal(pickStart(cfg, { game: "b", shared: true, settingsFile: other }).game?.id, "b");
  assert.equal(fs.existsSync(path.join(dir, "shared")), false, "a shared studio writes no 'last opened'");
  assert.throws(() => pickStart(cfg, { game: "c", shared: true, settingsFile: other }), /No game "c"/);
  // A one-game studio is the studio, as ever.
  const single = parseConfig({ sources: [], project: { name: "P", refs: ["repo:p"], phases: [] } }, "/");
  const s1 = pickStart(single, { shared: false, settingsFile: file });
  assert.deepEqual([s1.game, s1.cfg === single, s1.all.length], [undefined, true, 1]);
});

test("unsetting a game setting replaces the file whole (a temp file renamed over it), and leaves nothing behind", () => {
  const dir = tmp();
  const file = path.join(dir, "workspace.json");
  setGameSetting("a", "theme", "ember", file);
  setGameSetting("a", "tab", "claims", file);
  const gfile = gameSettingsPath("a", file);
  const before = fs.statSync(gfile).ino;
  setGameSetting("a", "theme", undefined, file);
  assert.notEqual(fs.statSync(gfile).ino, before, "a new file took its place");
  assert.deepEqual(fs.readdirSync(path.dirname(gfile)), ["a.json"]);
  assert.deepEqual(loadGameSettings("a", file), { tab: "claims" });
  assert.equal(fs.statSync(gfile).mode & 0o077, 0);
});

// ---------- thumbnails ----------

test("the hero is the thumbnail; the default is the first scene, else the first animation, else nothing to draw", () => {
  const both = loaded().assets;
  assert.deepEqual(pickHero(both), { key: "scene/intro", kind: "scene" });
  assert.deepEqual(pickHero(both, "hero/idle"), { key: "hero/idle", kind: "hero" });
  assert.deepEqual(pickHero(both, "scene:intro"), { key: "scene/intro", kind: "hero" });
  assert.deepEqual(pickHero(both, "hero/gone"), { key: "scene/intro", kind: "scene" }, "a hero that left the art gives way to the default");
  assert.deepEqual(pickHero(loaded({ scenes: false }).assets), { key: "hero/run", kind: "animation" });
  assert.equal(pickHero(loaded({ scenes: false, anims: false }).assets), undefined);
});

test("a thumbnail is a PNG of the card's size: pixels scaled in whole multiples, centered, nearest neighbor", () => {
  const pic = { w: 2, h: 1, rgb: new Uint8Array([255, 0, 0, 0, 255, 0]) };
  const png = cardOf(pic, 40, 20);
  assert.deepEqual([...png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  const d = decodeSync(png);
  assert.equal(d.w, 40);
  assert.equal(d.h, 20);
  // 40 * .92 / 2 = 18.4 and 20 * .92 / 1 = 18.4: a 18x scale, so each source pixel is an 18 px block.
  const at = (x: number, y: number) => [...d.data.subarray((y * d.w + x) * d.channels, (y * d.w + x) * d.channels + 3)];
  assert.deepEqual(at(20 - 18 + 1, 10), [255, 0, 0]);
  assert.deepEqual(at(20 + 17, 10), [0, 255, 0]);
  assert.deepEqual(at(0, 0), [13, 15, 21], "graphite round it");
  // Bigger than the card: scaled down, still centered.
  const big = cardOf({ w: 100, h: 50, rgb: new Uint8Array(100 * 50 * 3).fill(200) }, 40, 20);
  assert.equal(decodeSync(big).w, 40);
});

test("the placeholder is never blank, is the same for the same name, and shows the initials", () => {
  assert.equal(initialsOf("Ember Drake"), "ED");
  assert.equal(initialsOf("moon"), "MO");
  assert.equal(initialsOf("  !! "), "GG");
  assert.equal(initialsOf("a"), "A");
  const a = placeholderCard("Ember Drake");
  assert.ok(a.equals(placeholderCard("Ember Drake")));
  assert.ok(!a.equals(placeholderCard("Moon Base")));
  const d = decodeSync(a);
  assert.equal(d.w, THUMB_W);
  assert.equal(d.h, THUMB_H);
  const colors = new Set<string>();
  for (let i = 0; i < d.data.length; i += d.channels * 997) colors.add(`${d.data[i]},${d.data[i + 1]},${d.data[i + 2]}`);
  assert.ok(colors.size >= 2, "more than one color: not a blank card");
});

test("ensureThumb: the hero, else the default, else the placeholder; kept until the art or the hero changes", async () => {
  const dir = tmp();
  const cfg = parseConfig({ dataDir: dir, sources: [{ id: "a", repo: "/g/a", command: ["t"] }], games: [{ id: "alpha", name: "Alpha Game", sources: ["a"] }, { id: "empty", name: "Empty One", sources: [] }] }, "/");
  const [alpha, empty] = gamesOf(cfg);
  let calls = 0;
  let art = loaded({}, "c1");
  const deps = { loadArt: async () => (calls++, art) };
  // Without building: nothing kept yet, so the placeholder, and no art was read.
  const first = await ensureThumb(cfg, alpha, { build: false }, deps);
  assert.equal(first.kind, "placeholder");
  assert.equal(calls, 0);
  const t1 = await ensureThumb(cfg, alpha, {}, deps);
  assert.equal(t1.kind, "scene");
  assert.equal(t1.asset, "scene/intro");
  assert.equal(t1.cached, false);
  assert.ok(fs.existsSync(t1.path));
  assert.equal(decodeSync(fs.readFileSync(t1.path)).w, THUMB_W);
  const t2 = await ensureThumb(cfg, alpha, {}, deps);
  assert.equal(t2.cached, true, "the same art and hero: kept");
  assert.equal((await ensureThumb(cfg, alpha, { build: false }, deps)).kind, "scene", "a list uses what is kept");
  const hero = await ensureThumb(cfg, alpha, { hero: "hero/idle" }, deps);
  assert.deepEqual([hero.kind, hero.asset, hero.cached], ["hero", "hero/idle", false], "a new hero draws again");
  art = loaded({}, "c2");
  assert.equal((await ensureThumb(cfg, alpha, { hero: "hero/idle" }, deps)).cached, false, "new art draws again");
  assert.equal(thumbNow(cfg, "alpha")?.key.startsWith("c2|"), true);
  // No source, or art that won't build: the placeholder, not an error.
  assert.equal((await ensureThumb(cfg, empty, {}, deps)).kind, "placeholder");
  const broken = await ensureThumb(cfg, { ...alpha, id: "alpha2" }, {}, { loadArt: async () => { throw new Error("build failed"); } });
  assert.equal(broken.kind, "placeholder");
  assert.ok(fs.statSync(broken.path).size > 100);
  // Art that built before, then fails: the picture kept stands.
  const kept = await ensureThumb(cfg, alpha, {}, { loadArt: async () => { throw new Error("build failed"); } });
  assert.equal(kept.kind, "hero");
});

test("the hero picker's small pictures: one for each asset, redrawn when the art changes", async () => {
  const dir = tmp();
  const cfg = parseConfig({ dataDir: dir, sources: [{ id: "a", repo: "/g/a", command: ["t"] }], games: [{ id: "alpha", name: "Alpha", sources: ["a"] }] }, "/");
  const alpha = gamesOf(cfg)[0];
  const list = await assetThumbs(cfg, alpha, {}, { loadArt: async () => loaded() });
  assert.deepEqual(list.map((a) => [a.key, a.kind]), [["hero/run", "animation"], ["hero/idle", "animation"], ["scene/intro", "scene"]]);
  for (const a of list) assert.equal(decodeSync(fs.readFileSync(a.path)).w, 128);
  assert.equal((await assetThumbs(cfg, alpha, { limit: 1 }, { loadArt: async () => loaded() })).length, 1);
  assert.deepEqual(await assetThumbs(cfg, alpha, {}, { loadArt: async () => { throw new Error("x"); } }), []);
});

// ---------- the commands ----------

function rig(extra: Record<string, unknown> = {}) {
  const dir = tmp();
  const file = hubJson(dir, extra);
  const settingsFile = path.join(dir, "cfg", "workspace.json");
  const lines: string[] = [];
  const d: GamesDeps = { config: file, settingsFile, out: (l) => lines.push(l), loadArt: async () => loaded() };
  const run = async (args: string[], o: Parameters<typeof gamesCommand>[1] = { json: true }, over: Partial<GamesDeps> = {}) => {
    lines.length = 0;
    const code = await gamesCommand(args, o, { ...d, ...over });
    return { code, lines: [...lines], json: o.json && lines.length ? JSON.parse(lines.at(-1)!) : undefined };
  };
  return { dir, file, settingsFile, run };
}

test("ggd games list --json: every game with name, repo, last activity and a thumbnail that exists", async () => {
  const r = rig();
  const repo = path.join(r.dir, "moon");
  fs.mkdirSync(repo);
  spawnSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "first"], { cwd: repo });
  addGame(r.file, { name: "Moon", repo });
  const out = await r.run(["list"]);
  assert.equal(out.code, 0);
  assert.equal(out.json.games.length, 2);
  const [drake, moon] = out.json.games;
  assert.deepEqual({ id: drake.id, name: drake.name, repo: drake.repo, github: drake.github, local: drake.local }, { id: "drake", name: "Drake", repo: "/g/drake", github: "example-org/drake", local: false });
  assert.equal(moon.local, true);
  assert.match(moon.lastActivity, /^\d{4}-\d\d-\d\dT/, "the newest commit's time");
  assert.equal(drake.lastActivity, null, "no folder here, no activity");
  for (const g of out.json.games) {
    assert.equal(g.thumbnailKind, "placeholder", "a list answers at once with what is kept, else the placeholder");
    assert.ok(fs.existsSync(g.thumbnail));
  }
  assert.equal(out.json.current, "drake");
  // --refresh draws the art's own.
  const fresh = await r.run(["list"], { json: true, refresh: true });
  assert.deepEqual(fresh.json.games.map((g: { thumbnailKind: string }) => g.thumbnailKind), ["scene", "placeholder"], "the fake art has a scene; a game with no art source keeps the placeholder");
  // The plain list is one line a game.
  const plain = await r.run(["list"], {});
  assert.match(plain.lines[0], /^\* drake\s+Drake\s+example-org\/drake/);
});

test("ggd games settings: set, unset and read back as JSON with the options a sheet offers", async () => {
  const r = rig();
  const set = await r.run(["settings", "drake", "set", "theme", "midnight"]);
  assert.equal(set.json.settings.theme, "midnight");
  await r.run(["settings", "drake", "set", "tab", "claims"]);
  const read = await r.run(["settings", "Drake"]);
  assert.deepEqual(read.json.settings, { theme: "midnight", tab: "claims" });
  assert.deepEqual(read.json.options.themes.map((t: { id: string }) => t.id), ["slate", "midnight", "ember", "moss"]);
  assert.equal(read.json.options.themes[1].swatch.length, 3);
  assert.deepEqual(read.json.options.layouts, ["minimal", "standard", "verbose"]);
  assert.ok(read.json.options.tabs.some((t: { id: string }) => t.id === "overview"));
  assert.ok(read.json.options.agents.some((a: { id: string }) => a.id === "none"));
  const un = await r.run(["settings", "drake", "unset", "theme"]);
  assert.deepEqual(un.json.settings, { tab: "claims" });
  await assert.rejects(() => r.run(["settings", "drake", "set", "theme", "neon"]), /theme is one of/);
  await assert.rejects(() => r.run(["settings", "drake", "frob"]), /ggd games settings GAME/);
  await assert.rejects(() => r.run(["settings", "nobody"]), /No game "nobody"/);
  assert.equal(gameOptions().layouts instanceof Array, true);
});

test("ggd games hero: the chosen asset is the thumbnail; none goes back to the default; a name that isn't in the art is refused", async () => {
  const r = rig();
  const set = await r.run(["hero", "drake", "hero/idle"]);
  assert.equal(set.json.hero, "hero/idle");
  assert.equal(set.json.thumbnailKind, "hero");
  assert.equal(JSON.parse(fs.readFileSync(path.join(r.dir, "data", "thumbs", "drake.json"), "utf8")).asset, "hero/idle");
  const list = await r.run(["list"]);
  assert.equal(list.json.games[0].hero, "hero/idle");
  await assert.rejects(() => r.run(["hero", "drake", "hero/nothing"]), /No asset/);
  const none = await r.run(["hero", "drake", "none"]);
  assert.equal(none.json.hero, null);
  assert.equal(none.json.thumbnailKind, "scene");
  const assets = await r.run(["assets", "drake"]);
  assert.equal(assets.json.assets.length, 3);
});

test("ggd games thumb draws the thumbnails again only when the art changed", async () => {
  const r = rig();
  const one = await r.run(["thumb", "drake"]);
  assert.equal(one.json.thumbnails[0].redrawn, true);
  assert.equal((await r.run(["thumb"])).json.thumbnails[0].redrawn, false);
  assert.equal((await r.run(["thumb"], { json: true, refresh: true })).json.thumbnails[0].redrawn, true);
});

test("ggd games add: a folder, a new local workspace, or a GitHub repo, with setup's own tools", async () => {
  const r = rig();
  const home = path.join(r.dir, "home");
  fs.mkdirSync(home);
  const calls: string[] = [];
  const ctx = async () => ({
    d: { run: async (cmd: string, args: string[], o?: { timeoutMs?: number }) => (calls.push(`${cmd} ${args.join(" ")}`), cmd === "gh" ? { ok: false, out: "", err: "no gh" } : realSetupRun(cmd, args, o)), home } as never,
    say: () => undefined,
  });
  // A new local workspace.
  const made = await r.run(["add"], { json: true, newGame: true, name: "Sky Fort" }, { ctx });
  assert.equal(made.json.added, "sky-fort");
  assert.ok(fs.existsSync(path.join(home, "GlassGames", "Sky-Fort", ".git")));
  const cfg = parseConfig(JSON.parse(fs.readFileSync(r.file, "utf8")), r.dir);
  assert.equal(gamesOf(cfg).length, 2);
  assert.equal(findGame(gamesOf(cfg), "sky-fort").repo, path.join(home, "GlassGames", "Sky-Fort"));
  // A folder: it has to be a git checkout.
  const plain = path.join(r.dir, "plain");
  fs.mkdirSync(plain);
  await assert.rejects(() => r.run(["add"], { json: true, folder: plain }, { ctx }), /isn't a git checkout/);
  await assert.rejects(() => r.run(["add"], { json: true, folder: path.join(r.dir, "missing") }, { ctx }), /isn't a folder/);
  spawnSync("git", ["init", "-q", "-b", "main"], { cwd: plain });
  spawnSync("git", ["remote", "add", "origin", "https://github.com/example-org/plain-game.git"], { cwd: plain });
  const folder = await r.run(["add"], { json: true, folder: plain, assetCommand: 'node "tools/export.ts" {repo}' }, { ctx });
  assert.equal(folder.json.added, "plain-game", "named for its GitHub repo");
  assert.equal(folder.json.github, "example-org/plain-game", "its GitHub repo is read from its origin");
  const after = parseConfig(JSON.parse(fs.readFileSync(r.file, "utf8")), r.dir);
  assert.deepEqual(after.sources.find((s) => s.id === "plain-game")?.command, ["node", "tools/export.ts", "{repo}"]);
  // GitHub: cloned through setup's own path (here with no clone possible, so the failure is setup's own).
  await assert.rejects(() => r.run(["add"], { json: true, github: "example-org/gone-game" }, { ctx }), /Couldn't clone example-org\/gone-game/);
  assert.ok(calls.some((c) => c.startsWith("git clone")));
  await assert.rejects(() => r.run(["add"], { json: true, github: "not a repo" }, { ctx }), /OWNER\/NAME/);
  await assert.rejects(() => r.run(["add"], { json: true }, { ctx }), /needs one of/);
  // Remove and rename.
  assert.equal((await r.run(["rename", "plain-game", "Plain", "Game"])).json.name, "Plain Game");
  assert.equal((await r.run(["remove", "plain-game"])).json.removed, "plain-game");
  assert.ok(fs.existsSync(plain), "a game's folder is never removed");
});

test("ggd games open hands the game's id to the opener; without one it says so", async () => {
  const r = rig();
  let opened = "";
  const o = await r.run(["open", "Drake"], { json: true }, { open: async (id) => ((opened = id), 0) });
  assert.equal(o.code, 0);
  assert.equal(opened, "drake");
  await assert.rejects(() => r.run(["open", "drake"]), /runs from the ggd command/);
  await assert.rejects(() => r.run(["open"], { json: true }, { open: async () => 0 }), /ggd games open GAME/);
});

// ---------- agents: MCP tools ----------

test("MCP: games_list, game_open and game_settings, with the JSON the app gets", async () => {
  const names = GAME_TOOLS.map((t) => t.name);
  assert.deepEqual(names, ["games_list", "game_open", "game_settings", "game_import"]);
  const seen: string[][] = [];
  const run = async (pos: string[], o: { terminal?: string }) => (seen.push([...pos, ...(o.terminal ? [`terminal=${o.terminal}`] : [])]), "{\"ok\":true}");
  assert.equal((await gameTool("/c.json", "games_list", {}, run))[0].text, "{\"ok\":true}");
  await gameTool("/c.json", "game_open", { game: "drake", terminal: "tmux" }, run);
  await gameTool("/c.json", "game_settings", { game: "drake" }, run);
  await gameTool("/c.json", "game_settings", { game: "drake", key: "theme", value: "moss" }, run);
  await gameTool("/c.json", "game_settings", { game: "drake", key: "theme", value: "unset" }, run);
  await gameTool("/c.json", "game_settings", { game: "drake", key: "hero", value: "scene/dome" }, run);
  await gameTool("/c.json", "game_settings", { game: "drake", key: "hero", value: "unset" }, run);
  assert.deepEqual(seen, [["list"], ["open", "drake", "terminal=tmux"], ["settings", "drake"], ["settings", "drake", "set", "theme", "moss"], ["settings", "drake", "unset", "theme"], ["hero", "drake", "scene/dome"], ["hero", "drake", "none"]]);
  await assert.rejects(() => gameTool("/c.json", "game_open", {}, run), /needs the game/);
  await assert.rejects(() => gameTool("/c.json", "game_settings", { game: "d", key: "theme" }, run), /needs a value/);
});

test("MCP: an agent can't change what runs or with which permissions (agent, bypass, default, ownWindows), set or unset, and the tool says so", async () => {
  const seen: string[][] = [];
  const run = async (pos: string[]) => (seen.push(pos), "{}");
  for (const key of ["agent", "bypass", "default", "ownWindows", "nonsense"]) {
    for (const value of ["true", "claude", "unset"]) await assert.rejects(() => gameTool("/c.json", "game_settings", { game: "drake", key, value }, run), /only the person|changes only/, `${key}=${value}`);
  }
  assert.deepEqual(seen, [], "nothing was run");
  const tool = GAME_TOOLS.find((t) => t.name === "game_settings")!;
  assert.deepEqual((tool.inputSchema.properties.key as { enum: string[] }).enum, ["layout", "window", "tab", "theme", "hero"]);
  assert.match(tool.description, /only the person changes them/);
  assert.match(GAME_TOOLS.find((t) => t.name === "game_open")!.description, /never starts an agent by itself/);
  assert.deepEqual([...AGENT_SETTABLE], ["layout", "window", "tab", "theme", "hero"]);
});

test("MCP game_open opens the workspace without starting the saved agent, even one saved with bypass; the person's own open does start it", async () => {
  const r = rig();
  setGameSetting("drake", "agent", "claude", r.settingsFile);
  setGameSetting("drake", "default", "on", r.settingsFile);
  setGameSetting("drake", "bypass", "on", r.settingsFile);
  const calls: string[][] = [];
  const deps = {
    exec: (cmd: string, args: string[]) => (calls.push([cmd, ...args]), args[0] === "has-session" ? { ok: false, out: "", err: "no" } : { ok: true, out: "%1\n", err: "" }),
    which: (c: string) => (c === "tmux" ? "/opt/homebrew/bin/tmux" : undefined),
    exists: () => false, sleep: async () => {}, writeScript: () => {}, home: r.dir, platform: "darwin" as const, shell: "/bin/sh", newId: () => "0123456789abcdef", saveRecord: () => {},
  };
  const { openGame } = await import("../src/games_open.ts");
  const text = (cs: string[][]) => cs.map((c) => c.join(" ")).join("\n");
  calls.length = 0;
  const viaAgent = await openGame(r.file, "drake", { terminal: "tmux", quiet: true, noAutoStart: true, settingsFile: r.settingsFile }, deps);
  assert.equal(viaAgent.opened, "tmux");
  assert.match(text(calls), /agent-pane[^\n]*--no-auto-start/);
  calls.length = 0;
  await openGame(r.file, "drake", { terminal: "tmux", quiet: true, settingsFile: r.settingsFile }, deps);
  assert.doesNotMatch(text(calls), /--no-auto-start/, "the person's own open is as it was");
  // And the pane honors it: the saved default isn't started, and its bypass isn't ticked.
  const saved = loadGameSettings("drake", r.settingsFile);
  assert.deepEqual([saved.agent, saved.default, saved.bypass], ["claude", true, true]);
  const list = choices(() => true);
  assert.equal(paneInit(list, saved).action?.kind, "run", "as saved, it starts by itself");
  assert.equal(paneInit(list, saved).action && (paneInit(list, saved).action as { bypass: boolean }).bypass, true);
  const calm = paneInit(list, withoutAutoStart(saved));
  assert.equal(calm.action, undefined, "opened by an agent, it waits on the selector");
  assert.equal(calm.state.phase, "select");
  assert.equal(calm.state.sel.bypass, false);
  assert.deepEqual(saved, loadGameSettings("drake", r.settingsFile), "nothing saved was changed");
});

test("MCP games_list through the real command lists the games as JSON", async () => {
  const r = rig();
  const c = await gameTool(r.file, "games_list", {});
  const j = JSON.parse(c[0].text!);
  assert.equal(j.games[0].id, "drake");
});

// ---------- the host mirrors every game; the panes carry the game ----------

const SETTINGS: RunSettings = { image: "glassgames:0.1.0", platform: "darwin", hostname: "glassgames", tags: [], port: 8791, mirrorRoot: "/m/hub-mirror", mirrorNames: ["a", "b"], hubJson: "/h/hub.json", tokenFile: "/d/bridge.token" };

function twoGames(): HubConfig {
  return parseConfig(
    {
      name: "S",
      localOwner: true,
      sources: [{ id: "a", repo: "/g/alpha", command: ["tool", "{repo}"] }, { id: "b", repo: "/g/beta", command: ["tool", "{repo}"] }, { id: "c", repo: "/g/none", command: ["tool"] }],
      games: [
        { id: "alpha", name: "Alpha", github: "o/alpha", sources: ["a"], project: { name: "Alpha", refs: ["repo:alpha"], phases: [], repo: "/g/alpha" } },
        { id: "beta", name: "Beta", sources: ["b"], project: { name: "Beta", refs: ["repo:beta"], phases: [], repo: "/g/beta" } },
        { id: "nowhere", name: "Nowhere", sources: ["c"] },
      ],
    },
    "/",
  );
}

test("the host container mirrors every game that names a repo, and each game's art points at its own copy", () => {
  const cfg = twoGames();
  assert.deepEqual(mirrorGames(cfg).map((m) => m.game.name), ["alpha", "beta"], "a game with no repo has nothing to mirror");
  const out = containerConfig(cfg, { people: {}, hostname: "g", platform: "darwin", port: 8791 }) as { sources: { id: string; repo: string }[]; games: { id: string; sources: string[] }[]; project: { name: string } };
  assert.deepEqual(out.sources.map((s) => [s.id, s.repo]), [["a", "/var/lib/hub/src/alpha"], ["b", "/var/lib/hub/src/beta"]]);
  assert.deepEqual(out.games, [
    { id: "alpha", name: "Alpha", sources: ["a"], project: { name: "Alpha", refs: ["repo:alpha"], phases: [] }, github: "o/alpha" },
    { id: "beta", name: "Beta", sources: ["b"], project: { name: "Beta", refs: ["repo:beta"], phases: [] } },
  ]);
  assert.equal(out.project.name, "Alpha", "the first game is the studio's own project; the others carry theirs in games");
  // The container's own config parses, and its second game shows the art only.
  const inside = parseConfig({ ...out, dataDir: "/data", shared: undefined }, "/");
  assert.deepEqual(withGame(inside, "beta").sources.map((s) => s.id), ["b"]);
  const run = runArgs({ ...SETTINGS, mirrorNames: mirrorGames(cfg).map((m) => m.game.name) });
  assert.ok(run.includes("HUB_SYNC=alpha beta"));
});

test("a one-game studio's container config is what it always was: no games list", () => {
  const cfg = parseConfig({ name: "S", localOwner: true, sources: [{ id: "a", repo: "/g/alpha", command: ["tool"] }], project: { name: "Alpha", refs: ["repo:alpha"], phases: [] }, github: "o/alpha" }, "/");
  const out = containerConfig(cfg, { people: {}, hostname: "g", platform: "darwin", port: 8791 });
  assert.equal("games" in out, false);
  assert.deepEqual(mirrorGames(cfg).map((m) => m.game.name), ["alpha"]);
});

test("a pane's command carries the game, for the studio and the agent alike", () => {
  const argv = (kind: "agent" | "studio") => paneArgv({ label: kind, kind }, { config: "/h/hub.json", game: "moon-base", node: "node", cli: "/c.ts" });
  assert.deepEqual(argv("studio"), ["node", "/c.ts", "studio", "--config", "/h/hub.json", "--game", "moon-base"]);
  assert.deepEqual(argv("agent"), ["node", "/c.ts", "workspace", "agent-pane", "--config", "/h/hub.json", "--game", "moon-base"]);
  assert.deepEqual(paneArgv({ label: "studio", kind: "studio" }, { config: "/h/hub.json", node: "node", cli: "/c.ts" }), ["node", "/c.ts", "studio", "--config", "/h/hub.json"], "no game, as before");
  assert.deepEqual(JSON.parse(hubMcpConfig("node", "/c.ts", "/h/hub.json", "moon-base")).mcpServers.glassgames.args, ["/c.ts", "mcp", "--config", "/h/hub.json", "--game", "moon-base"]);
});

test("openGame: the game's layout reaches the launcher, the game is noted as opened, and no terminal app here is said plainly", async () => {
  const { openGame } = await import("../src/games_open.ts");
  const r = rig();
  setGameSetting("drake", "layout", "verbose", r.settingsFile);
  const execs: string[][] = [];
  const deps = {
    exec: (cmd: string, args: string[]) => (execs.push([cmd, ...args]), { ok: false, out: "", err: "none" }),
    which: () => undefined,
    exists: () => false,
    sleep: async () => {},
    writeScript: () => {},
    home: r.dir,
    platform: "linux" as const,
    shell: "/bin/sh",
    newId: () => "0123456789abcdef",
    saveRecord: () => {},
  };
  const opened = await openGame(r.file, "Drake", { settingsFile: r.settingsFile }, deps);
  assert.deepEqual([opened.game, opened.layout, opened.opened], ["drake", "verbose", undefined]);
  assert.ok(opened.notes.length === 0 || Array.isArray(opened.notes));
  assert.ok(loadGameSettings("drake", r.settingsFile).openedAt! > 0, "opening notes the time: it is the game the studio opens on next");
  await assert.rejects(() => openGame(r.file, "drake", { terminal: "vim", settingsFile: r.settingsFile }, deps), /--terminal is one of/);
  await assert.rejects(() => openGame(r.file, "nobody", { settingsFile: r.settingsFile }, deps), /No game "nobody"/);
});

test("a later game whose repo name can't be a mirror folder (a leading dot) is left out with a warning; the host still starts with the rest", () => {
  const cfg = parseConfig({ sources: [], games: [{ id: "a", name: "A", github: "o/alpha" }, { id: "dot", name: "Dot", github: "o/.hidden" }, { id: "c", name: "C", github: "o/gamma" }] }, "/");
  const warned: string[] = [];
  assert.deepEqual(mirrorGames(cfg, (l) => warned.push(l)).map((m) => m.game.name), ["alpha", "gamma"]);
  assert.equal(warned.length, 1);
  assert.match(warned[0], /Not mirroring Dot: ".hidden"/);
  const names = mirrorGames(cfg, () => undefined).map((m) => m.game.name);
  assert.doesNotThrow(() => runArgs({ ...SETTINGS, mirrorNames: names }), "the container's arguments accept what is left");
});

test("ggd games add --new-github makes the repo through setup's own path: a game started here, then gh repo create, private unless --public, with a description", async () => {
  const r = rig();
  const home = path.join(r.dir, "home");
  fs.mkdirSync(home);
  const gh: string[][] = [];
  let taken = false;
  const ctx = async () => ({
    d: {
      run: async (cmd: string, args: string[], o?: { timeoutMs?: number }) => {
        if (cmd !== "gh") return realSetupRun(cmd, args, o);
        gh.push(args);
        if (args[0] === "auth") return { ok: true, out: "", err: "" };
        if (args[0] === "repo" && args[1] === "view") return taken ? { ok: true, out: "{}", err: "" } : { ok: false, out: "", err: "Could not resolve to a Repository" };
        return { ok: true, out: "", err: "" };
      },
      home,
    } as never,
    say: () => undefined,
  });
  const made = await r.run(["add"], { json: true, newGithub: "example-org/star-fall", description: "A small platformer" }, { ctx });
  assert.deepEqual([made.json.added, made.json.github], ["star-fall", "example-org/star-fall"]);
  const create = gh.find((a) => a[1] === "create")!;
  assert.deepEqual(create.slice(0, 5), ["repo", "create", "example-org/star-fall", "--private", "--description"]);
  assert.equal(create[5], "A small platformer");
  assert.ok(fs.existsSync(path.join(home, "GlassGames", "star-fall", ".git")), "the game is started in its folder first");
  const cfg = parseConfig(JSON.parse(fs.readFileSync(r.file, "utf8")), r.dir);
  assert.equal(findGame(gamesOf(cfg), "star-fall").github, "example-org/star-fall");
  // Public on request.
  gh.length = 0;
  await r.run(["add"], { json: true, newGithub: "example-org/sky-pier", public: true }, { ctx });
  assert.ok(gh.find((a) => a[1] === "create")!.includes("--public"));
  assert.ok(!gh.find((a) => a[1] === "create")!.includes("--description"));
  // A name that is taken on GitHub is refused, in words.
  taken = true;
  await assert.rejects(() => r.run(["add"], { json: true, newGithub: "example-org/old-one" }, { ctx }), /already on GitHub/);
  await assert.rejects(() => r.run(["add"], { json: true, newGithub: "not a repo" }, { ctx }), /--new-github is OWNER\/NAME/);
  await assert.rejects(() => r.run(["add"], { json: true, newGithub: "a/b", github: "c/d" }, { ctx }), /needs one of/);
});

test("ggd games default: the named game becomes the one that opens by default, without being opened", async () => {
  const r = rig();
  addGame(r.file, { name: "Moon", repo: "/g/moon" });
  assert.equal((await r.run(["list"])).json.current, "drake");
  const out = await r.run(["default", "Moon"]);
  assert.deepEqual(out.json, { default: "moon", name: "Moon" });
  assert.equal((await r.run(["list"])).json.current, "moon");
  await assert.rejects(() => r.run(["default"]), /ggd games default GAME/);
});

test("ggd games add --json: stdout is the one JSON answer, and setup's progress lines go to stderr", async () => {
  // Found in review (2026-12-14): the apps read ggd's answer as JSON, and a "Started a new local workspace" line on stdout
  // before it made a game that was added look failed.
  const r = rig();
  const home = path.join(r.dir, "home");
  fs.mkdirSync(home);
  const err: string[] = [];
  const ctx = async (progress: (line: string) => void) => ({
    d: { run: async (cmd: string, args: string[], o?: { timeoutMs?: number }) => (cmd === "gh" ? { ok: false, out: "", err: "no gh" } : realSetupRun(cmd, args, o)), home } as never,
    say: progress,
  });
  const made = await r.run(["add"], { json: true, newGame: true, name: "Sky Fort" }, { ctx, err: (l) => err.push(l) });
  assert.equal(made.lines.length, 1, `stdout: ${JSON.stringify(made.lines)}`);
  assert.equal(JSON.parse(made.lines[0]).added, "sky-fort");
  assert.ok(err.length > 0, "setup's progress reached stderr");
  // Without --json the same lines are the answer, on stdout.
  const human = await r.run(["add"], { json: false, newGame: true, name: "Moon Base" }, { ctx, err: (l) => err.push(l) });
  assert.ok(human.lines.length > 1, `stdout: ${JSON.stringify(human.lines)}`);
});
