// The workspace's settings (layout, window mode, agent, bypass, default) and the state of what it opened.
// Small functions the studio can call: loadSettings(), saveSettings(partial).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { THEME_NAMES, type ThemeName } from "../studio/palettes.ts";
import { findSpec } from "./agents.ts";

export const LAYOUT_NAMES = ["minimal", "standard", "verbose"] as const;
export type LayoutName = (typeof LAYOUT_NAMES)[number];
export const WINDOW_MODES = ["half", "full"] as const;
export type WindowMode = (typeof WINDOW_MODES)[number];

/** The studio's tabs, in order: the one a game's settings open it on is one of these (src/studio/app.ts's MODES). */
export const STUDIO_TABS = ["overview", "phases", "claims", "features", "activity", "github", "assets", "scenes", "world", "code", "palette", "checks", "diff", "live"] as const;
export type StudioTab = (typeof STUDIO_TABS)[number];

export interface Settings {
  layout?: LayoutName;
  window?: WindowMode;
  agent?: string;
  bypass?: boolean;
  /** Start `agent` (with `bypass`) as soon as the agent pane opens. */
  default?: boolean;
  /** When the chooser last saved (ms): makes every save change the file, so a launcher can see it happened. */
  chosenAt?: number;
  /** Remote mode: user@host of the shared studio's SSH door. The studio panes show that studio instead of a local one. */
  remote?: string;
  /** Remote mode: the co-dev's own clone of the game, where the agent and the shell start. */
  repo?: string;
  /** Close panes other tools open in a GlassGames window (src/workspace/guard.ts); on unless false. */
  ownWindows?: boolean;
  // The next four are a game's own (src/games.ts keeps one settings file per game); the global file leaves them out.
  /** The studio tab it opens on. */
  tab?: StudioTab;
  /** The studio's color theme (src/studio/palettes.ts). */
  theme?: ThemeName;
  /** The asset (set/animation or scene/id) the game's thumbnail shows. */
  hero?: string;
  /** When the game was last opened (ms). */
  openedAt?: number;
}

const REMOTE = /^[A-Za-z0-9._][A-Za-z0-9._-]{0,63}@[A-Za-z0-9._][A-Za-z0-9._-]{0,127}$/;
/** user@host with letters, digits, dots, underscores and dashes only; no leading dash (so ssh can't read it as an option), no spaces. */
export const isRemote = (v: unknown): v is string => typeof v === "string" && REMOTE.test(v);
export function parseRemote(v: string): string {
  if (!isRemote(v)) throw new Error(`"${String(v).replace(/[\u0000-\u001f\u007f-\u009f]/g, "?").slice(0, 60)}" isn't a remote like studio@glassgames (user@host, letters, digits, dots, dashes and underscores only).`);
  return v;
}
/** A clone's full path: /… on macOS and Linux, C:\… (or C:/…, or \\server\share\…) on Windows. A Windows path used to be
 *  dropped here on every save, so a Windows co-dev's setup could never record its workspace. */
const isRepo = (v: unknown): v is string =>
  typeof v === "string" && (v.startsWith("/") || /^[A-Za-z]:[\\/]/.test(v) || v.startsWith("\\\\")) && v.length <= 500 && !/[\u0000-\u001f\u007f-\u009f]/.test(v);

/** ~/.config/glassgames/workspace.json (GLASSGAMES_SETTINGS overrides it, which is how a popup finds the launcher's file). */
export const settingsPath = (home = os.homedir()) => process.env.GLASSGAMES_SETTINGS || path.join(home, ".config", "glassgames", "workspace.json");
export const statePath = (file = settingsPath()) => path.join(path.dirname(file), "workspace.state.json");

function clean(o: Record<string, unknown>): Settings {
  const out: Settings = {};
  if ((LAYOUT_NAMES as readonly unknown[]).includes(o.layout)) out.layout = o.layout as LayoutName;
  if ((WINDOW_MODES as readonly unknown[]).includes(o.window)) out.window = o.window as WindowMode;
  if (typeof o.agent === "string" && findSpec(o.agent)) out.agent = o.agent;
  if (typeof o.bypass === "boolean") out.bypass = o.bypass;
  if (typeof o.default === "boolean") out.default = o.default;
  if (typeof o.chosenAt === "number" && Number.isFinite(o.chosenAt)) out.chosenAt = o.chosenAt;
  if (isRemote(o.remote)) out.remote = o.remote;
  if (isRepo(o.repo)) out.repo = o.repo;
  if (typeof o.ownWindows === "boolean") out.ownWindows = o.ownWindows;
  if ((STUDIO_TABS as readonly unknown[]).includes(o.tab)) out.tab = o.tab as StudioTab;
  if ((THEME_NAMES as readonly unknown[]).includes(o.theme)) out.theme = o.theme as ThemeName;
  if (typeof o.hero === "string" && /^[\w][\w./ :-]{0,120}$/.test(o.hero)) out.hero = o.hero;
  if (typeof o.openedAt === "number" && Number.isFinite(o.openedAt)) out.openedAt = o.openedAt;
  return out;
}

export function loadSettings(file = settingsPath()): Settings {
  try {
    return clean(JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>);
  } catch {
    return {};
  }
}

function writeJson(file: string, v: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(v, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
  fs.chmodSync(file, 0o600);
}

/** Merge a partial change into the saved settings (unknown or invalid values are dropped). Returns what is saved. */
export function saveSettings(partial: Settings, file = settingsPath()): Settings {
  const next = clean({ ...loadSettings(file), ...partial });
  writeJson(file, next);
  return next;
}

export const SETTING_KEYS = ["layout", "window", "agent", "bypass", "default", "ownWindows"] as const;

/** `ggd settings` shows them; `ggd settings set KEY VALUE` changes one (agent none: no default agent). */
export function settingsCommand(pos: string[], file = settingsPath()): Settings {
  if (pos.length === 0) return loadSettings(file);
  const [verb, key, value] = pos;
  if (verb !== "set" || !key || value === undefined) throw new Error(`ggd settings | ggd settings set KEY VALUE (keys: ${SETTING_KEYS.join(", ")})`);
  if (!(SETTING_KEYS as readonly string[]).includes(key)) throw new Error(`No setting "${key.slice(0, 30)}": ${SETTING_KEYS.join(", ")}`);
  const bool = (v: string): boolean => {
    if (v === "true" || v === "on" || v === "yes") return true;
    if (v === "false" || v === "off" || v === "no") return false;
    throw new Error(`${key} is true or false`);
  };
  if (key === "layout" && !(LAYOUT_NAMES as readonly string[]).includes(value)) throw new Error(`layout is one of ${LAYOUT_NAMES.join(", ")}`);
  if (key === "window" && !(WINDOW_MODES as readonly string[]).includes(value)) throw new Error(`window is one of ${WINDOW_MODES.join(", ")} (half: beside you, full: its own window)`);
  if (key === "agent" && value !== "none" && !findSpec(value)) throw new Error(`No agent "${value.slice(0, 30)}"`);
  if (key === "agent" && value === "none") return (forgetDefault(file), loadSettings(file));
  const change: Settings = key === "bypass" || key === "default" || key === "ownWindows" ? { [key]: bool(value) } : { [key]: value };
  return saveSettings(change, file);
}

/** Forget the default agent (the layout and window mode stay). */
export function forgetDefault(file = settingsPath()): boolean {
  const cur = loadSettings(file);
  if (cur.agent === undefined && cur.bypass === undefined && cur.default === undefined) return false;
  delete cur.agent;
  delete cur.bypass;
  delete cur.default;
  writeJson(file, cur);
  return true;
}

/** What the workspace opened last, so --reopen closes only that. */
export interface OpenState {
  window?: string;
  blocks: string[];
  /** The person's own pane a half layout was split beside. */
  origin?: string;
}

export function loadState(file = settingsPath()): OpenState | undefined {
  try {
    const o = JSON.parse(fs.readFileSync(statePath(file), "utf8")) as Record<string, unknown>;
    const id = (v: unknown) => typeof v === "string" && /^(block|window):[0-9a-f-]{36}$/.test(v);
    const blocks = Array.isArray(o.blocks) ? o.blocks.filter(id) : [];
    return { blocks, ...(id(o.window) ? { window: o.window as string } : {}), ...(id(o.origin) ? { origin: o.origin as string } : {}) };
  } catch {
    return undefined;
  }
}
export const saveState = (s: OpenState, file = settingsPath()) => writeJson(statePath(file), s);
export const clearState = (file = settingsPath()) => fs.rmSync(statePath(file), { force: true });
