// `ggd games ...`: the library of games in this studio, for people, for the Mac app (--json) and for agents.
//
//   ggd games [list] [--refresh] [--json]               the games: name, repo, last activity, thumbnail
//   ggd games add (--folder PATH | --github OWNER/NAME | --new-github OWNER/NAME [--public] [--description TEXT] | --new) [--name NAME] [--asset-command CMD] [--json]
//   ggd games remove GAME                                take a game out of the studio (its folder stays)
//   ggd games rename GAME NEW NAME
//   ggd games open GAME [--terminal rex|cmux|tmux] [--json]   the workspace opened on that game, with its settings
//   ggd games default GAME [--json]                     make it the game the studio opens on without being told (what opening it does too, without opening it)
//   ggd games settings GAME [set KEY VALUE | unset KEY] [--json]   your settings for the game (keys: layout, window, tab, theme, agent, bypass, default, hero, ownWindows)
//   ggd games hero GAME ASSET|none [--json]              the asset or scene its thumbnail shows
//   ggd games thumb [GAME] [--refresh] [--json]          draw the thumbnail again when the art changed (every game when none is named)
//   ggd games assets GAME [--json]                       the game's assets as small pictures, to choose a hero from
//   ggd games import [GAME] [--dry-run] [--offline] [--screenshot] [--json]   fill the studio from what the game's repo already has: info, assets, tasks, phases (never overwrites yours)
//   ggd games asset-command GAME CMD...                  the game's own art command (replaces the built-in scanner's source); "{repo}" in CMD is the repo's path
//
// GAME is an id, a name, a GitHub repo or a folder name. Settings are yours alone, kept on this computer.
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { Loaded } from "./core/load.ts";
import { findAsset } from "./core/shot.ts";
import { loadConfig, type HubConfig } from "./config.ts";
import { addGame, noteOpened, setAssetCommand, effectiveSettings, findGame, gamesOf, GAME_KEYS, lastGame, loadGameSettings, removeGame, renameGame, setGameSetting, withGame, type Game } from "./games.ts";
import { assetThumbs, ensureThumb, thumbNow, type Thumb } from "./game_thumb.ts";
import { splitCommand } from "./init.ts";
import { gitBin } from "./save.ts";
import { type GameCtx, githubOf } from "./setup.ts";
import { PALETTES, swatchOf, THEME_NAMES } from "./studio/palettes.ts";
import { choices, onPath } from "./workspace/agents.ts";
import { LAYOUT_NAMES, settingsPath, STUDIO_TABS, WINDOW_MODES, type Settings } from "./workspace/saved.ts";

const run = promisify(execFile);

export interface GamesDeps {
  /** hub.json. */
  config: string;
  out: (line: string) => void;
  /** The workspace's settings file (the games' files sit beside it). */
  settingsFile?: string;
  /** The game's art as it is now (tests pass a fixed one). */
  loadArt?: (cfg: HubConfig, sourceId: string) => Promise<Loaded>;
  /** Making a game's folder: the setup's own (a test passes fakes). */
  /** Setup's tools for making a game's folder; `progress` is where their human lines go (stderr under --json). */
  ctx?: (progress: (line: string) => void) => Promise<GameCtx>;
  /** Human progress lines under --json, which keeps stdout to the one JSON answer (default: stderr). */
  err?: (line: string) => void;
  /** The studio is being hosted from this computer. */
  hosting?: () => boolean;
  now?: () => number;
  /** GitHub through gh, for the import (tests pass a fake). */
  gh?: import("./import/data.ts").GhRun;
  /** `ggd games open`, given the game's id: the workspace opened on it. */
  open?: (id: string) => Promise<number>;
}

export interface GameOptions {
  json?: boolean;
  refresh?: boolean;
  folder?: string;
  github?: string;
  newGame?: boolean;
  /** A new repo on GitHub, OWNER/NAME (made from a game started here), and whether it is public, and its description. */
  newGithub?: string;
  public?: boolean;
  description?: string;
  name?: string;
  assetCommand?: string;
  all?: boolean;
  offline?: boolean;
  dryRun?: boolean;
  screenshot?: boolean;
}

/** When the game's repo last changed (ms): its newest commit, else the folder's own time; undefined when it has no folder. */
export async function lastActivity(repo: string | undefined): Promise<number | undefined> {
  if (!repo) return undefined;
  try {
    const r = await run(gitBin(), ["-C", repo, "log", "-1", "--format=%ct"], { timeout: 10_000 });
    const t = Number(r.stdout.trim());
    if (Number.isFinite(t) && t > 0) return t * 1000;
  } catch {
    // not a git checkout (or no commit yet)
  }
  try {
    return fs.statSync(repo).mtimeMs;
  } catch {
    return undefined;
  }
}

const iso = (ms: number | undefined): string | null => (ms === undefined ? null : new Date(ms).toISOString());

export interface GameRow {
  id: string;
  name: string;
  repo: string | null;
  github: string | null;
  /** No GitHub: a folder on this computer (and its shared repo, when it has one). */
  local: boolean;
  lastActivity: string | null;
  lastOpened: string | null;
  /** The one the studio opens on without being told: the one you opened last. */
  current: boolean;
  thumbnail: string | null;
  thumbnailKind: string | null;
  hero: string | null;
  settings: Settings;
}

async function rowOf(cfg: HubConfig, g: Game, current: Game, d: GamesDeps, o: GameOptions): Promise<GameRow> {
  const own = loadGameSettings(g.id, d.settingsFile);
  let thumb: Thumb | undefined = thumbNow(cfg, g.id);
  // A list answers at once: what is kept, else the placeholder. --refresh draws the art's own again first.
  if (!thumb || o.refresh) thumb = await ensureThumb(cfg, g, { ...(own.hero ? { hero: own.hero } : {}), build: o.refresh === true }, { loadArt: d.loadArt }).catch(() => undefined);
  const { openedAt, ...settings } = own;
  const act = await lastActivity(g.repo);
  return { id: g.id, name: g.name, repo: g.repo ?? null, github: g.github ?? null, local: !g.github, lastActivity: iso(act), lastOpened: iso(openedAt), current: g.id === current.id, thumbnail: thumb?.path ?? null, thumbnailKind: thumb?.kind ?? null, hero: own.hero ?? null, settings };
}

/** What a settings sheet offers for each setting: the values and, for a theme, its swatch. */
export function gameOptions(): Record<string, unknown> {
  const label = (s: string) => s[0].toUpperCase() + s.slice(1);
  return {
    layouts: [...LAYOUT_NAMES],
    windows: [...WINDOW_MODES],
    tabs: STUDIO_TABS.map((id) => ({ id, label: label(id) })),
    themes: THEME_NAMES.map((id) => ({ id, label: PALETTES[id].label, blurb: PALETTES[id].blurb, swatch: swatchOf(id) })),
    agents: choices(onPath).map((c) => ({ id: c.spec.name, label: c.spec.label, installed: c.installed })),
  };
}

const sayRow = (r: GameRow): string => `${r.current ? "*" : " "} ${r.id.padEnd(20)} ${r.name.padEnd(24)} ${r.github ?? r.repo ?? "(no folder)"}${r.lastActivity ? `  (${r.lastActivity.slice(0, 10)})` : ""}`;

export async function gamesCommand(pos: string[], o: GameOptions, d: GamesDeps): Promise<number> {
  const sub = pos.shift() ?? "list";
  const say = d.out;
  const json = (v: unknown) => say(JSON.stringify(v));
  if (!fs.existsSync(d.config)) throw new Error(`No hub.json at ${d.config}: run ggd setup first`);
  const cfg = loadConfig(d.config);
  const games = gamesOf(cfg);
  const file = d.settingsFile ?? settingsPath();
  const one = (): Game => {
    if (!pos[0]) throw new Error(`ggd games ${sub} GAME (ggd games list shows them)`);
    return findGame(games, pos[0]);
  };
  const artDeps = { loadArt: d.loadArt };

  if (sub === "list") {
    const current = lastGame(games, file);
    const rows = [];
    for (const g of games) rows.push(await rowOf(cfg, g, current, d, o));
    if (o.json) json({ games: rows, current: current.id });
    else for (const r of rows) say(sayRow(r));
    return 0;
  }

  if (sub === "add") {
    const how = [o.folder, o.github, o.newGithub, o.newGame ? "new" : undefined].filter((x) => x !== undefined);
    if (how.length !== 1) throw new Error("ggd games add needs one of: --folder PATH (a game's folder here), --github OWNER/NAME (a GitHub game), --new-github OWNER/NAME [--public] [--description TEXT] (a new repo on GitHub), --new [--name NAME] (a new local workspace)");
    const { newWorkspace, cloneGame, createGame } = await import("./setup.ts");
    // With --json, stdout is the one JSON line the apps read; clone and create progress goes to stderr.
    const progress = o.json ? (d.err ?? ((l: string) => void process.stderr.write(`${l}\n`))) : say;
    const ctx = await (d.ctx ?? defaultCtx)(progress);
    let repo: string;
    let github: string | undefined;
    if (o.folder !== undefined) {
      repo = path.resolve(o.folder);
      if (!fs.statSync(repo, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`${repo} isn't a folder`);
      const inside = await ctx.d.run("git", ["-C", repo, "rev-parse", "--is-inside-work-tree"], { timeoutMs: 10_000 });
      if (!inside.ok || inside.out.trim() !== "true") throw new Error(`${repo} isn't a git checkout: run git init there and make a first commit (the studio shares a game's commits)`);
      const origin = await ctx.d.run("git", ["-C", repo, "remote", "get-url", "origin"], { timeoutMs: 10_000 });
      github = origin.ok ? githubOf(origin.out.trim()) : undefined;
    } else if (o.github !== undefined) {
      if (!/^[\w.-]{1,100}\/[\w.-]{1,100}$/.test(o.github)) throw new Error("--github is OWNER/NAME, like example-org/example-game");
      repo = await cloneGame(ctx, o.github);
      github = o.github;
    } else if (o.newGithub !== undefined) {
      if (!/^[\w.-]{1,100}\/[\w.-]{1,100}$/.test(o.newGithub)) throw new Error("--new-github is OWNER/NAME, like example-org/example-game");
      repo = await createGame(ctx, o.newGithub, o.public === true, o.description?.trim().slice(0, 350) || undefined);
      github = o.newGithub;
    } else repo = await newWorkspace(ctx, o.name);
    const name = o.name?.trim() || (github ? github.split("/")[1] : path.basename(repo));
    const cmd = o.assetCommand ? splitCommand(o.assetCommand) : undefined;
    const added = addGame(d.config, { name, repo, ...(github ? { github } : {}), ...(cmd ? { assetCommand: cmd } : {}) });
    // A game that already exists: fill the studio from what its repo has (src/import). Quiet; ggd games import says more.
    if (!cmd && !o.newGame) await (await import("./import/index.ts")).autoImport(d.config, added.id, { gh: d.gh });
    const hint = d.hosting?.() ? "The shared studio mirrors it after ggd host up runs again." : undefined;
    if (o.json) json({ added: added.id, name: added.name, repo: added.repo ?? null, github: added.github ?? null, ...(hint ? { hint } : {}) });
    else say(`Added ${added.name} (${added.id}): ${added.github ?? added.repo}${hint ? `\n${hint}` : ""}`);
    return 0;
  }

  if (sub === "import") {
    const { importGame, describeReport } = await import("./import/index.ts");
    const target = pos[0] ? findGame(games, pos[0]) : lastGame(games, file);
    const report = await importGame({ config: d.config, game: target.id, offline: o.offline === true, dryRun: o.dryRun === true, screenshot: o.screenshot === true }, { gh: d.gh });
    if (o.json) json(report);
    else for (const l of describeReport(report)) say(l);
    return 0;
  }

  if (sub === "asset-command") {
    const g = one();
    pos.shift();
    const words = pos.length === 1 ? splitCommand(pos[0]) : pos;
    const r = setAssetCommand(d.config, g.id, words);
    if (o.json) json({ game: r.game.id, source: r.source, command: words });
    else say(`${r.game.name}: art command set (source ${r.source}). Open the studio's Assets tab, or run ggd games assets ${r.game.id}.`);
    return 0;
  }

  if (sub === "remove") {
    const gone = removeGame(d.config, one().id);
    if (o.json) json({ removed: gone.id });
    else say(`Took ${gone.name} out of the studio. Its folder (${gone.repo ?? "none"}) and your settings for it stay.`);
    return 0;
  }

  if (sub === "rename") {
    const g = one();
    pos.shift();
    const renamed = renameGame(d.config, g.id, pos.join(" "));
    if (o.json) json({ id: renamed.id, name: renamed.name });
    else say(`${g.name} is now ${renamed.name}.`);
    return 0;
  }

  if (sub === "open") {
    const g = one();
    if (!d.open) throw new Error("ggd games open runs from the ggd command");
    return d.open(g.id);
  }

  if (sub === "default") {
    const g = one();
    noteOpened(g.id, (d.now ?? Date.now)(), file);
    if (o.json) json({ default: g.id, name: g.name });
    else say(`${g.name} opens by default now.`);
    return 0;
  }

  if (sub === "settings") {
    const g = one();
    pos.shift();
    const verb = pos.shift();
    if (verb !== undefined) {
      if (verb === "set" && pos[0] && pos[1] !== undefined) setGameSetting(g.id, pos[0], pos[1], d.settingsFile);
      else if (verb === "unset" && pos[0]) setGameSetting(g.id, pos[0], undefined, d.settingsFile);
      else throw new Error(`ggd games settings GAME [set KEY VALUE | unset KEY] (keys: ${GAME_KEYS.join(", ")})`);
    }
    const { openedAt: _o, ...own } = loadGameSettings(g.id, d.settingsFile);
    const { openedAt: _e, ...effective } = effectiveSettings(g.id, d.settingsFile);
    if (o.json) json({ game: g.id, name: g.name, settings: own, effective, options: gameOptions() });
    else say(Object.entries(own).map(([k, v]) => `${k}\t${v}`).join("\n") || `Nothing set for ${g.name}: it opens with your workspace's settings (ggd settings).`);
    return 0;
  }

  if (sub === "hero") {
    const g = one();
    pos.shift();
    const asset = pos.join(" ").trim();
    if (!asset) throw new Error("ggd games hero GAME ASSET (trooper/run, scene/intro), or none for the default");
    if (asset === "none") setGameSetting(g.id, "hero", undefined, d.settingsFile);
    else {
      const sourceId = g.sources[0];
      if (!sourceId) throw new Error(`${g.name} has no art source, so there is nothing to choose from`);
      const { load } = await import("./core/load.ts");
      const { Sources } = await import("./sources.ts");
      const sub1 = withGame(cfg, g.id);
      const art = await (d.loadArt ?? ((c, s) => load(new Sources(c), s, undefined, { build: true })))(sub1, sourceId);
      const key = (() => {
        const it = findAsset(art.assets, asset);
        return it.kind === "anim" ? it.anim.key : it.kind === "scene" ? it.scene.key : asset;
      })();
      setGameSetting(g.id, "hero", key, d.settingsFile);
    }
    const t = await ensureThumb(cfg, g, { ...(loadGameSettings(g.id, d.settingsFile).hero ? { hero: loadGameSettings(g.id, d.settingsFile).hero } : {}), force: true }, artDeps);
    if (o.json) json({ game: g.id, hero: loadGameSettings(g.id, d.settingsFile).hero ?? null, thumbnail: t.path, thumbnailKind: t.kind });
    else say(`${g.name}: ${t.kind === "placeholder" ? "the placeholder" : (t.asset ?? "its default")} is the thumbnail now (${t.path})`);
    return 0;
  }

  if (sub === "thumb") {
    const targets = pos[0] && !o.all ? [findGame(games, pos[0])] : games;
    const out = [];
    for (const g of targets) {
      const hero = loadGameSettings(g.id, d.settingsFile).hero;
      const t = await ensureThumb(cfg, g, { ...(hero ? { hero } : {}), build: true, force: o.refresh === true }, artDeps);
      out.push({ game: g.id, thumbnail: t.path, thumbnailKind: t.kind, asset: t.asset ?? null, redrawn: !t.cached });
    }
    if (o.json) json({ thumbnails: out });
    else for (const t of out) say(`${t.game}\t${t.thumbnailKind}${t.asset ? ` (${t.asset})` : ""}\t${t.thumbnail}${t.redrawn ? "" : "\t(current)"}`);
    return 0;
  }

  if (sub === "assets") {
    const g = one();
    const list = await assetThumbs(cfg, g, {}, artDeps);
    const hero = loadGameSettings(g.id, d.settingsFile).hero ?? null;
    if (o.json) json({ game: g.id, hero, assets: list });
    else for (const a of list) say(`${a.key === hero ? "*" : " "} ${a.key.padEnd(28)} ${a.kind.padEnd(10)} ${a.name}`);
    return 0;
  }

  throw new Error(`Unknown: games ${sub}. See: ggd help`);
}

/** The real folder-making tools, as setup has them. */
const defaultCtx = async (say: (l: string) => void): Promise<GameCtx> => {
  const { realDeps } = await import("./setup.ts");
  return { d: realDeps(), say };
};
