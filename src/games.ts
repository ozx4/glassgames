// A studio holds many games. This is the model (a list of games, read from hub.json, which is a list of one for a
// studio that has none), the edits (add, remove and rename a game), and each person's own settings per game.
//
// The first game is the studio's own `project` and `github` in hub.json, so everything that reads those keeps working;
// `games` adds the others (config.ts: GameConfig). Game settings are personal and stay on the person's machine, in
// ~/.config/glassgames/games/ID.json, one file per game, shaped like the workspace's own settings file.
import fs from "node:fs";
import path from "node:path";
import { GAME_ID, parseConfig, type GameConfig, type HubConfig, type ProjectConfig } from "./config.ts";
import { THEME_NAMES } from "./studio/palettes.ts";
import { LAYOUT_NAMES, loadSettings, saveSettings, settingsPath, STUDIO_TABS, WINDOW_MODES, type Settings } from "./workspace/saved.ts";
import { findSpec } from "./workspace/agents.ts";

/** A game as the studio uses it: its parts resolved. */
export interface Game {
  id: string;
  name: string;
  project?: ProjectConfig;
  github?: string;
  /** Ids of the art sources it uses. */
  sources: string[];
  /** The game's checkout (or shared repo's working folder) on this computer, when it has one. */
  repo?: string;
  /** A game without GitHub: its shared repo. */
  shared?: string;
}

/** An id from a name: lowercase letters, digits and dashes. */
export const slugId = (name: string): string => name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "game";

function resolve(cfg: HubConfig, g: GameConfig | undefined, legacy: { id: string; name: string }): Game {
  const project = g ? g.project : cfg.project;
  const github = g ? g.github : cfg.github;
  const sources = g?.sources ?? cfg.sources.map((s) => s.id);
  const repo = project?.repo ?? cfg.sources.find((s) => sources.includes(s.id))?.repo;
  return { id: g?.id ?? legacy.id, name: g?.name ?? legacy.name, ...(project ? { project } : {}), ...(github ? { github } : {}), sources, ...(repo ? { repo } : {}), ...(project?.shared ? { shared: project.shared } : {}) };
}

/**
 * The studio's games. A studio with no `games` list is one game (its project, github and every source): the list of one
 * that it has always been, which is why a studio from before this changes in nothing.
 */
export function gamesOf(cfg: HubConfig): Game[] {
  if (cfg.games?.length) return cfg.games.map((g, i) => resolve(cfg, i === 0 ? { ...g, project: g.project ?? cfg.project, github: g.github ?? cfg.github } : g, { id: g.id, name: g.name }));
  const name = cfg.project?.name ?? (cfg.github ? cfg.github.split("/")[1] : undefined) ?? cfg.sources[0]?.name ?? cfg.name;
  return [resolve(cfg, undefined, { id: slugId(name), name })];
}

/** One game by id, or by its name, GitHub repo or folder name (without case), or by an unambiguous start of its id. */
export function findGame(games: Game[], key: string): Game {
  const k = key.trim().toLowerCase();
  const hit = games.find((g) => g.id === k) ?? games.find((g) => g.name.toLowerCase() === k || g.github?.toLowerCase() === k || (g.repo && path.basename(g.repo).toLowerCase() === k));
  if (hit) return hit;
  const near = k ? games.filter((g) => g.id.startsWith(k)) : [];
  if (near.length === 1) return near[0];
  throw new Error(`No game "${key.slice(0, 40)}". The games here: ${games.map((g) => g.id).join(", ")} (ggd games list)`);
}

/**
 * The config as one game sees it: its project, GitHub repo and art sources are the studio's own, so the studio, the
 * workspace and the thumbnails read it with no idea there are other games.
 */
export function withGame(cfg: HubConfig, id: string): HubConfig {
  const games = gamesOf(cfg);
  const g = findGame(games, id);
  const { project: _p, github: _g, games: _gs, ...rest } = cfg;
  return {
    ...rest,
    sources: cfg.sources.filter((s) => g.sources.includes(s.id)),
    ...(g.project ? { project: g.project } : {}),
    ...(g.github ? { github: g.github } : {}),
    // Tasks from GlassWitness name the project's refs: the game's own.
    ...(cfg.work && g.project && cfg.work.kind === "glasswitness-local" ? { work: { ...cfg.work, refs: g.project.refs } } : cfg.work ? { work: cfg.work } : {}),
  };
}

// ---------- each person's settings for a game ----------

export const GAME_KEYS = ["layout", "window", "tab", "theme", "agent", "bypass", "default", "hero", "ownWindows"] as const;
export type GameKey = (typeof GAME_KEYS)[number];

export const gamesDir = (settingsFile = settingsPath()): string => path.join(path.dirname(settingsFile), "games");
export const gameSettingsPath = (id: string, settingsFile = settingsPath()): string => {
  if (!GAME_ID.test(id)) throw new Error(`"${id.slice(0, 40)}" isn't a game id`);
  return path.join(gamesDir(settingsFile), `${id}.json`);
};

/** What the person set for this game; nothing else (the workspace's own settings are the fallback). */
export const loadGameSettings = (id: string, settingsFile = settingsPath()): Settings => loadSettings(gameSettingsPath(id, settingsFile));

/** The settings a game opens with: the workspace's own, with this game's over them. */
export function effectiveSettings(id: string | undefined, settingsFile = settingsPath()): Settings {
  const base = loadSettings(settingsFile);
  if (!id) return base;
  const { openedAt: _o, hero: _h, ...own } = loadGameSettings(id, settingsFile);
  return { ...base, ...own };
}

/** `ggd games settings ID [set KEY VALUE | unset KEY]`'s change. Throws a plain sentence for a bad key or value. */
export function setGameSetting(id: string, key: string, value: string | undefined, settingsFile = settingsPath()): Settings {
  if (!(GAME_KEYS as readonly string[]).includes(key)) throw new Error(`No game setting "${key.slice(0, 30)}": ${GAME_KEYS.join(", ")}`);
  const file = gameSettingsPath(id, settingsFile);
  if (value === undefined) {
    // Unset: back to the workspace's own.
    const cur = loadSettings(file) as Record<string, unknown>;
    delete cur[key];
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(cur, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, file);
    return loadSettings(file);
  }
  const bool = (v: string): boolean => {
    if (["true", "on", "yes"].includes(v)) return true;
    if (["false", "off", "no"].includes(v)) return false;
    throw new Error(`${key} is true or false`);
  };
  const oneOf = (list: readonly string[], what: string) => {
    if (!list.includes(value)) throw new Error(`${key} is one of ${list.join(", ")}${what}`);
  };
  if (key === "layout") oneOf(LAYOUT_NAMES, "");
  if (key === "window") oneOf(WINDOW_MODES, " (half: beside you, full: its own window)");
  if (key === "tab") oneOf(STUDIO_TABS, " (the studio's tabs)");
  if (key === "theme") oneOf(THEME_NAMES, "");
  if (key === "agent" && !findSpec(value)) throw new Error(`No agent "${value.slice(0, 30)}"`);
  const change: Settings = key === "bypass" || key === "default" || key === "ownWindows" ? { [key]: bool(value) } : { [key]: value };
  const saved = saveSettings(change, file);
  if (saved[key as GameKey] === undefined) throw new Error(`"${value.slice(0, 40)}" isn't a value for ${key}`);
  return saved;
}

/** Note that a game was opened now (the studio's "last game", and its card's "last opened"). */
export function noteOpened(id: string, now = Date.now(), settingsFile = settingsPath()): void {
  saveSettings({ openedAt: now }, gameSettingsPath(id, settingsFile));
}

/** The game opened most recently by this person, else the studio's first. */
export function lastGame(games: Game[], settingsFile = settingsPath()): Game {
  let best = games[0];
  let at = -1;
  for (const g of games) {
    const t = loadGameSettings(g.id, settingsFile).openedAt ?? 0;
    if (t > at) (best = g), (at = t);
  }
  return best;
}

/** The game a studio or workspace opens on: --game, else GLASSGAMES_GAME, else the last one opened. */
export function chooseGame(cfg: HubConfig, wanted: string | undefined, settingsFile = settingsPath()): Game {
  const games = gamesOf(cfg);
  return wanted ? findGame(games, wanted) : lastGame(games, settingsFile);
}

// ---------- editing hub.json ----------

export type Raw = Record<string, unknown> & { games?: Record<string, unknown>[]; sources?: Record<string, unknown>[]; project?: Record<string, unknown>; github?: string };

export function readRaw(file: string): Raw {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    throw new Error(`Can't read ${file}: ${(e as Error).message}`);
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`${file} isn't a hub config`);
  return raw as Raw;
}

/** Checked with the same parser every command uses, then written (it names people: 0600). */
export function writeRaw(file: string, raw: Raw): void {
  parseConfig(raw, path.dirname(file));
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(raw, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** The raw `games` list, made from the one-game config when there is none yet (the migration). */
function rawGames(raw: Raw): Record<string, unknown>[] {
  if (Array.isArray(raw.games) && raw.games.length) return raw.games;
  const cfg = parseConfig(raw, path.dirname("/")); // names only: paths aren't read here
  const g = gamesOf(cfg)[0];
  return [{ id: g.id, name: g.name, ...(raw.project ? { project: raw.project } : {}), ...(raw.github ? { github: raw.github } : {}), sources: (raw.sources ?? []).map((s) => s.id) }];
}

export interface AddGame {
  name: string;
  /** The game's folder on this computer. */
  repo: string;
  github?: string;
  /** A shared repo (a bare repo beside the folder), for a local game its co-devs share. */
  shared?: string;
  /** The command that prints its asset manifest ("{repo}" becomes the folder); none means no art yet. */
  assetCommand?: string[];
  /** Phases, for the game's own plan. */
  id?: string;
}

/** Add a game to hub.json. Returns its id. A one-game config becomes a list of two. */
export function addGame(file: string, a: AddGame): Game {
  const raw = readRaw(file);
  const games = rawGames(raw);
  const taken = new Set(games.map((g) => String(g.id)));
  const wanted = a.id ?? slugId(a.name);
  if (a.id !== undefined && !GAME_ID.test(a.id)) throw new Error(`"${a.id.slice(0, 40)}" isn't a game id: lowercase letters, digits and dashes`);
  if (a.id !== undefined && taken.has(a.id)) throw new Error(`There is already a game with the id ${a.id}`);
  let id = wanted;
  for (let n = 2; taken.has(id); n++) id = `${wanted.slice(0, 36)}-${n}`;
  const name = a.name.trim().slice(0, 80);
  if (!name) throw new Error("A game needs a name");
  if (games.some((g) => String(g.name).toLowerCase() === name.toLowerCase())) throw new Error(`There is already a game named ${name}`);
  if (!path.isAbsolute(a.repo)) throw new Error("The game's folder must be a full path");
  if (games.some((g) => (g.project as Record<string, unknown> | undefined)?.repo === a.repo)) throw new Error(`${a.repo} is already one of the games`);
  const sources = (raw.sources ??= []);
  const entry: Record<string, unknown> = {
    id,
    name,
    project: { name, refs: [`repo:${id}`], phases: [], repo: a.repo, ...(a.shared ? { shared: a.shared } : {}) },
    ...(a.github ? { github: a.github } : {}),
    sources: [] as string[],
  };
  if (a.assetCommand?.length) {
    let sid = id;
    const ids = new Set(sources.map((s) => String(s.id)));
    for (let n = 2; ids.has(sid); n++) sid = `${id.slice(0, 36)}-${n}`;
    sources.push({ id: sid, name, repo: a.repo, command: a.assetCommand });
    (entry.sources as string[]).push(sid);
  }
  raw.games = [...games, entry];
  writeRaw(file, raw);
  return gamesOf(parseConfig(raw, path.dirname(file))).find((g) => g.id === id)!;
}

/**
 * Give a game its own art command (`ggd games asset-command GAME "CMD {repo}"`). It replaces the source the importer made
 * (the built-in scanner) and any source the game had before; the new one is the person's, so a re-import leaves it alone.
 */
export function setAssetCommand(file: string, key: string, command: string[]): { game: Game; source: string } {
  if (!command.length) throw new Error("the command is empty");
  const raw = readRaw(file);
  const cfg = parseConfig(raw, path.dirname(file));
  const g = findGame(gamesOf(cfg), key);
  if (!g.repo) throw new Error(`${g.name} has no folder, so there is nothing to run the command on`);
  const sources = (raw.sources ??= []);
  const ids = new Set(sources.map((s) => String(s.id)));
  const drop = new Set(g.sources);
  let sid = `${g.id.slice(0, 33)}-art`;
  for (let n = 2; ids.has(sid) && !drop.has(sid); n++) sid = `${g.id.slice(0, 33)}-art-${n}`;
  raw.sources = sources.filter((s) => !drop.has(String(s.id)) || String(s.id) === sid);
  const existing = raw.sources.find((s) => s.id === sid);
  if (existing) Object.assign(existing, { name: g.name, repo: g.repo, command });
  else raw.sources.push({ id: sid, name: g.name, repo: g.repo, command });
  if (Array.isArray(raw.games) && raw.games.length) {
    for (const entry of raw.games) if (entry.id === g.id) entry.sources = [sid];
  }
  // Other games that shared a dropped source keep it.
  if (Array.isArray(raw.games)) {
    const stillUsed = new Set(raw.games.flatMap((e) => (Array.isArray(e.sources) ? (e.sources as string[]) : [])));
    raw.sources = raw.sources.filter((s) => !drop.has(String(s.id)) || stillUsed.has(String(s.id)) || String(s.id) === sid);
  }
  writeRaw(file, raw);
  return { game: findGame(gamesOf(parseConfig(raw, path.dirname(file))), g.id), source: sid };
}

/** Take a game out of hub.json (its folder and its personal settings stay). A studio keeps at least one game. */
export function removeGame(file: string, key: string): Game {
  const raw = readRaw(file);
  const cfg = parseConfig(raw, path.dirname(file));
  const all = gamesOf(cfg);
  const gone = findGame(all, key);
  if (all.length === 1) throw new Error(`${gone.name} is the studio's only game: a studio keeps at least one`);
  const rest = rawGames(raw).filter((g) => g.id !== gone.id);
  // Its art sources go with it, unless another game uses them.
  const used = new Set(all.filter((g) => g.id !== gone.id).flatMap((g) => g.sources));
  raw.sources = (raw.sources ?? []).filter((s) => !gone.sources.includes(String(s.id)) || used.has(String(s.id)));
  raw.games = rest;
  // The first game is the studio's own project: the next one takes its place.
  const first = rest[0];
  if (first.project) raw.project = first.project as Record<string, unknown>;
  else delete raw.project;
  if (first.github) raw.github = first.github as string;
  else delete raw.github;
  writeRaw(file, raw);
  return gone;
}

/** Rename a game (its id, and so its settings, stay). */
export function renameGame(file: string, key: string, newName: string): Game {
  const name = newName.trim().slice(0, 80);
  if (!name) throw new Error("A game needs a name");
  const raw = readRaw(file);
  const all = gamesOf(parseConfig(raw, path.dirname(file)));
  const g = findGame(all, key);
  if (all.some((o) => o.id !== g.id && o.name.toLowerCase() === name.toLowerCase())) throw new Error(`There is already a game named ${name}`);
  const games = rawGames(raw).map((x) => (x.id === g.id ? { ...x, name, ...(x.project ? { project: { ...(x.project as object), name } } : {}) } : x));
  raw.games = games;
  if (games[0].id === g.id && raw.project) raw.project = { ...raw.project, name };
  writeRaw(file, raw);
  return findGame(gamesOf(parseConfig(raw, path.dirname(file))), g.id);
}
