// `ggd manage`: the host's management screen in a terminal (owner, 2026-12-13: "a thin management UI that supports all
// of these and settings like TerminalSOC has"). Invites, the join requests they bring, people, the studio, and the
// workspace's settings, on one screen; the Mac app's Manage window does the same with buttons. With --popout, inside
// Rex, it opens as a floating window over the workspace.
//
// Everything it shows or changes goes through `ggd host … --json` and `ggd settings`, so the screen holds no rules of
// its own: approving here is exactly `ggd host approve`. The state machine and the drawing are pure; the runtime at the
// bottom drives a real terminal.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import { PRODUCTION_STORE } from "./engine_install.ts";
import { selfArgv } from "./self.ts";
import { cleanText } from "./workspace/emblem.ts";
import { SETTING_KEYS, type Settings } from "./workspace/saved.ts";

// The tabs, in the order of docs/studio-manager.md (the Mac and Windows apps show the same; test/studio_manager_parity.test.ts
// reads these three lines). A computer that doesn't host a studio shows the joiner's three.
export const HOST_SECTIONS = ["games", "engine", "invites", "requests", "people", "studio", "settings"] as const;
export const JOINED_SECTIONS = ["engine", "studio", "settings"] as const;
export type Section = (typeof HOST_SECTIONS)[number];
const TITLES: Record<Section, string> = { games: "Games", engine: "Engine", invites: "Invites", requests: "Join requests", people: "People", studio: "Studio", settings: "Settings" };
export const sectionsOf = (hosting: boolean): readonly Section[] => (hosting ? HOST_SECTIONS : JOINED_SECTIONS);

export interface Request {
  id: string;
  kind: "person" | "machine";
  login?: string;
  name?: string;
  machine: string;
  os?: string;
  tags?: string[];
  role: string;
  check: string;
  at: number;
}
export interface Invite {
  id: string;
  role: string;
  expires?: number;
  link?: boolean;
}
export interface GameRow {
  id: string;
  name: string;
  repo: string | null;
  github: string | null;
  lastActivity: string | null;
  current: boolean;
}
/** `ggd engine status --json` (src/engine_install.ts Status): what the Engine tab shows. */
export interface EngineStatus {
  installed: boolean;
  version?: string;
  path?: string;
  license: "valid" | "expired" | "invalid" | "none" | "unavailable";
  licenseKind?: "engine" | "membership";
  purchase?: string;
  plan?: string;
  issuedAt?: number;
  expires?: number;
  latest?: string;
  updateAvailable?: boolean;
  mcp: boolean;
  message?: string;
}
/** One row of `ggd host tailnet --json`: someone (or some machine) on the studio's tailnet, and whether it may come in. */
export interface TailnetEntry {
  key: string;
  kind: "person" | "machine";
  name: string;
  login?: string;
  tags?: string[];
  os?: string;
  devices: { name: string; os?: string; online: boolean }[];
  online: boolean;
  access: "allowed" | "denied" | "default";
  role?: string;
  claimedBy?: string;
  studioOwner?: boolean;
}
export interface TailnetInfo {
  name: string;
  studio: string;
  hostTailnet?: string;
  sameTailnet?: boolean;
  entries: TailnetEntry[];
}
export interface Data {
  /** The studio's tailnet list (host only; read on the Studio tab). */
  tailnet?: TailnetInfo;
  /** Why the list couldn't be read: ggd's own words. */
  tailnetError?: string;
  /** `ggd host status --json`'s tailscale object, for watching a move. */
  tailscale?: { online?: boolean; tailnet?: string };
  requests: Request[];
  invites: Invite[];
  people: Record<string, string>;
  status: string[];
  settings: Settings;
  /** The code just made: shown in full once, then only its id. */
  fresh?: { code: string; line: string; prompt: string };
  hosting: boolean;
  games?: GameRow[];
  engine?: EngineStatus;
}

/** What the Engine tab shows besides the status: an install under way, why one failed, the config to add by hand, the key card. */
export interface EngineUi {
  progress?: string;
  failure?: string;
  /** Why connecting Claude Code failed (ggd's own line), shown on the Coding agent row. */
  agentFailure?: string;
  mcpConfig?: unknown;
  welcome?: { kind: "engine" | "membership"; plan?: string; ends?: number };
}
/** One game's settings, as `ggd games settings GAME --json` gives them. */
export interface GameEdit {
  id: string;
  name: string;
  own: Record<string, unknown>;
  effective: Record<string, unknown>;
  options: Record<string, unknown>;
}

export interface ManageState {
  section: Section;
  index: number;
  /** The role a new code or an approval gives. */
  role: "dev" | "viewer";
  message: string;
  /** Asking before a removal or a denial: the key that confirms. */
  confirm?: { what: string; act: Action; /** A second question that follows a yes (no action until it is answered too). */ then?: { what: string; act: Action } };
  /** A one-line question being typed: a game to add, or a pasted license. */
  prompt?: { kind: "add" | "paste"; text: string };
  /** One game's settings, open on the Games tab. */
  edit?: GameEdit;
  engine?: EngineUi;
  /** Allow was pressed on a row: waiting for d (dev) or v (viewer). */
  pick?: { key: string };
  /** A move to another tailnet under way (or just done), shown on the Tailscale card. */
  move?: MoveUi;
}
export interface MoveUi {
  from: string | null;
  /** The sign-in link (always on login.tailscale.com), shown as text. */
  url?: string;
  /** Seconds, when the wait began. */
  since: number;
  notes: string[];
  done?: { tailnet: string; dnsName?: string };
}

export type Action =
  | { kind: "tailnet-allow"; key: string; name: string; role: string; afterDeny: boolean }
  | { kind: "tailnet-deny"; key: string; name: string }
  | { kind: "tailnet-move" }
  | { kind: "approve"; id: string; role: string }
  | { kind: "deny"; id: string }
  | { kind: "invite"; role: string }
  | { kind: "revoke"; id: string }
  | { kind: "remove"; login: string }
  | { kind: "setting"; key: string; value: string }
  | { kind: "open"; id: string }
  | { kind: "game-default"; id: string }
  | { kind: "game-add"; text: string }
  | { kind: "game-remove"; id: string }
  | { kind: "game-settings"; id: string }
  | { kind: "game-set"; id: string; key: string; value?: string }
  | { kind: "engine-install"; update: boolean }
  | { kind: "engine-register" }
  | { kind: "engine-buy" }
  | { kind: "engine-unlock"; key: string }
  | { kind: "engine-forget"; licenseKind: "engine" | "membership" }
  | { kind: "quit" };

export type Key = "up" | "down" | "left" | "right" | "tab" | "enter" | "esc" | "backspace" | "ctrl-c" | { char: string };

/** The per-game settings the screen cycles (the rest are in the apps and `ggd games settings`). */
export const GAME_EDIT_KEYS = ["layout", "window", "tab", "theme", "agent"] as const;
const GAME_EDIT_LABELS: Record<string, string> = { layout: "Layout", window: "Window", tab: "Opens on tab", theme: "Theme", agent: "Agent" };
const OPTION_LISTS: Record<string, string> = { layout: "layouts", window: "windows", tab: "tabs", theme: "themes", agent: "agents" };

/** The values a game setting cycles through: from the options ggd gave. */
export function gameChoices(key: string, options: Record<string, unknown>): string[] {
  const list = options[OPTION_LISTS[key]];
  if (!Array.isArray(list)) return [];
  return list.map((x) => (typeof x === "string" ? x : String((x as { id?: unknown })?.id ?? ""))).filter(Boolean);
}
/** Enter on a game setting: the next value, and after the last, back to the workspace's own (undefined). */
export function nextGameValue(key: string, edit: GameEdit): string | undefined {
  const all = gameChoices(key, edit.options);
  const cur = edit.own[key];
  if (cur === undefined) return all[0];
  const i = all.indexOf(String(cur));
  return i < 0 || i === all.length - 1 ? undefined : all[i + 1];
}

/** A membership whose end has passed: only the License row shows, with renew and remove. */
export const membershipEnded = (e: EngineStatus | undefined, now: number): boolean => !!e && e.licenseKind === "membership" && e.expires !== undefined && e.expires <= now;
export const engineBought = (e: EngineStatus | undefined): boolean => !!e && e.licenseKind !== undefined && e.license !== "invalid";
/** What the foot of the tab list says (the apps' sidebar foot says the same). */
export const footLine = (e: EngineStatus | undefined): string => (!engineBought(e) ? "Buy GlassGames Engine" : e!.licenseKind === "membership" ? "GlassGames Member" : "GlassGames Engine");

/** What buying (or unlocking) does without another press (docs/studio-manager.md, "Buying installs it"). */
export function afterUnlock(e: EngineStatus): "install" | "register" | "none" {
  if (!e.installed) return "install";
  return e.mcp ? "none" : "register";
}

/** ggd's answer: the LAST stdout line that begins with `{`, parsed whole. Never the last `{` character: answers nest objects. */
export function parseAnswer(stdout: string): Record<string, unknown> | undefined {
  const line = stdout.split(/\r?\n/).reverse().find((l) => l.startsWith("{"));
  if (line === undefined) return undefined;
  try {
    const j = JSON.parse(line);
    return j && typeof j === "object" && !Array.isArray(j) ? (j as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** How a typed game is added: a folder here, or OWNER/NAME on GitHub. */
export function addArgs(text: string, isDir: (p: string) => boolean = (p) => fs.statSync(p, { throwIfNoEntry: false })?.isDirectory() === true, home = os.homedir()): string[] | undefined {
  const t = text.trim();
  if (!t) return undefined;
  const folder = t === "~" || t.startsWith("~/") ? home + t.slice(1) : t;
  if (isDir(folder) || /^(\/|\.|~|[A-Za-z]:[\\/])/.test(t)) return ["games", "add", "--folder", folder, "--json"];
  if (/^[\w.-]{1,100}\/[\w.-]{1,100}$/.test(t)) return ["games", "add", "--github", t, "--json"];
  return ["games", "add", "--folder", folder, "--json"];
}

const rows = (s: ManageState, d: Data): number => {
  switch (s.section) {
    case "games": return s.edit ? GAME_EDIT_KEYS.length : (d.games ?? []).length;
    case "requests": return d.requests.length;
    case "invites": return d.invites.length;
    case "people": return Object.keys(d.people).length;
    case "settings": return SETTING_KEYS.length;
    case "studio": return d.hosting ? (d.tailnet?.entries ?? []).length : 0;
    default: return 0;
  }
};

const LAYOUTS = ["minimal", "standard", "verbose"];
const WINDOWS = ["half", "full"];

/** The next value of a setting when Enter is pressed on it. */
export function nextSetting(key: string, v: Settings): string {
  const cur = (v as Record<string, unknown>)[key];
  if (key === "layout") return LAYOUTS[(LAYOUTS.indexOf(String(cur ?? "minimal")) + 1) % LAYOUTS.length];
  if (key === "window") return WINDOWS[(WINDOWS.indexOf(String(cur ?? "half")) + 1) % WINDOWS.length];
  if (key === "agent") return cur ? "none" : "claude";
  if (key === "ownWindows") return cur === false ? "true" : "false";
  return cur === true ? "false" : "true";
}

const MAX_PROMPT = 4096;

/** One key: a new state, and maybe something to do. */
export function manageKey(s0: ManageState, d: Data, k: Key): { state: ManageState; act?: Action } {
  const list = sectionsOf(d.hosting);
  let s: ManageState = list.includes(s0.section) ? s0 : { ...s0, section: list[0], index: 0, edit: undefined };
  const n = rows(s, d);
  if (s.prompt) {
    const p = s.prompt;
    if (k === "esc" || k === "ctrl-c") return { state: { ...s, prompt: undefined, message: "Left as it was." } };
    if (k === "enter") {
      if (!p.text.trim()) return { state: { ...s, prompt: undefined } };
      return { state: { ...s, prompt: undefined }, act: p.kind === "add" ? { kind: "game-add", text: p.text.trim() } : { kind: "engine-unlock", key: p.text.trim() } };
    }
    if (k === "backspace") return { state: { ...s, prompt: { ...p, text: [...p.text].slice(0, -1).join("") } } };
    if (typeof k === "object" && !/[\x00-\x1f\x7f]/.test(k.char) && p.text.length < MAX_PROMPT) return { state: { ...s, prompt: { ...p, text: p.text + k.char } } };
    return { state: s };
  }
  if (s.pick) {
    const e = (d.tailnet?.entries ?? []).find((x) => x.key === s.pick!.key);
    const c = typeof k === "object" ? k.char.toLowerCase() : "";
    if (!e || (c !== "d" && c !== "v")) return { state: { ...s, pick: undefined, message: "Left as it was." } };
    const role = c === "d" ? "dev" : "viewer";
    const who = tailnetWho(e);
    const act: Action = { kind: "tailnet-allow", key: e.key, name: who, role, afterDeny: e.access === "denied" };
    if (e.access === "denied") return { state: { ...s, pick: undefined, confirm: { what: `You set ${who} to Deny. Allow them anyway?`, act, then: { what: `Are you sure? ${who} gets into the studio as ${role}.`, act } } } };
    const tail = e.kind === "machine" ? "Only this machine comes in; others with its tags don't." : "They can join the studio from any device signed in as them.";
    return { state: { ...s, pick: undefined, confirm: { what: `Allow ${who} as ${role}? ${tail}`, act } } };
  }
  if (s.confirm) {
    if (typeof k === "object" && (k.char === "y" || k.char === "Y")) {
      if (s.confirm.then) return { state: { ...s, confirm: { ...s.confirm.then } } };
      return { state: { ...s, confirm: undefined }, act: s.confirm.act };
    }
    return { state: { ...s, confirm: undefined, message: "Left as it was." } };
  }
  if (s.move && k === "esc") return { state: { ...s, move: undefined, message: s.move.done ? "" : "Stopped waiting. The studio keeps trying; ggd host status shows its sign-in link." } };
  const move = (section: Section): ManageState => ({ ...s, section, index: 0, message: "", edit: undefined });
  if (s.edit) {
    const e = s.edit;
    if (k === "esc" || k === "left") return { state: { ...s, edit: undefined, index: 0 } };
    if (k === "ctrl-c") return { state: s, act: { kind: "quit" } };
    if (k === "up") return { state: { ...s, index: Math.max(0, s.index - 1) } };
    if (k === "down") return { state: { ...s, index: Math.min(GAME_EDIT_KEYS.length - 1, s.index + 1) } };
    const c = typeof k === "object" ? k.char : k === "enter" ? "\r" : "";
    const key = GAME_EDIT_KEYS[s.index];
    if (c === "q") return { state: { ...s, edit: undefined, index: 0 } };
    if (c === "\r" || c === " ") return { state: s, act: { kind: "game-set", id: e.id, key, value: nextGameValue(key, e) } };
    if (c === "u") return { state: s, act: { kind: "game-set", id: e.id, key } };
    return { state: s };
  }
  if (k === "tab" || k === "right") return { state: move(list[(list.indexOf(s.section) + 1) % list.length]) };
  if (k === "left") return { state: move(list[(list.indexOf(s.section) + list.length - 1) % list.length]) };
  if (k === "up") return { state: { ...s, index: Math.max(0, s.index - 1) } };
  if (k === "down") return { state: { ...s, index: Math.min(Math.max(0, n - 1), s.index + 1) } };
  if (k === "esc" || k === "ctrl-c") return { state: s, act: { kind: "quit" } };
  if (k === "backspace") return { state: s };
  const ch = typeof k === "object" ? k.char : k === "enter" ? "\r" : "";
  if (ch === "q") return { state: s, act: { kind: "quit" } };
  if (/^[1-7]$/.test(ch) && Number(ch) <= list.length) return { state: move(list[Number(ch) - 1]) };
  if (ch === "r" && s.section !== "invites" && s.section !== "games" && s.section !== "engine") return { state: { ...s, role: s.role === "dev" ? "viewer" : "dev" } };
  const game = s.section === "games" ? (d.games ?? [])[s.index] : undefined;
  if (s.section === "games") {
    if (ch === "a") return { state: { ...s, prompt: { kind: "add", text: "" }, message: "" } };
    if (game && (ch === "\r" || ch === "o")) return { state: s, act: { kind: "open", id: game.id } };
    if (game && ch === "d") return { state: s, act: { kind: "game-default", id: game.id } };
    if (game && ch === "s") return { state: s, act: { kind: "game-settings", id: game.id } };
    if (game && ch === "x") return { state: { ...s, confirm: { what: `Take ${game.name} out of the studio? Its folder stays.`, act: { kind: "game-remove", id: game.id } } } };
    return { state: s };
  }
  if (s.section === "engine") {
    const e = d.engine;
    const bought = engineBought(e);
    if (ch === "b") return { state: s, act: { kind: "engine-buy" } };
    if (ch === "r" && bought) return { state: { ...s, confirm: { what: `Remove the ${e!.licenseKind === "membership" ? "membership" : "license"} from this computer? The engine stays installed.`, act: { kind: "engine-forget", licenseKind: e!.licenseKind! } } } };
    if (ch === "p") return { state: { ...s, prompt: { kind: "paste", text: "" }, message: "" } };
    if (ch === "x" && s.engine?.welcome) return { state: { ...s, engine: { ...s.engine, welcome: undefined } } };
    if ((ch === "i" || ch === "c") && membershipEnded(e, Math.floor(Date.now() / 1000))) return { state: { ...s, message: "Renew the membership (b) first." } };
    if (ch === "i" || ch === "c") {
      if (!e) return { state: { ...s, message: "Still checking the engine." } };
      if (!bought) return { state: { ...s, message: "Buy the engine (b) or paste a license (p) first." } };
      if (ch === "i") return { state: s, act: { kind: "engine-install", update: e.installed && e.updateAvailable === true } };
      if (!e.installed) return { state: { ...s, message: "Install the engine first (i)." } };
      if (e.mcp) return { state: { ...s, message: "Already connected to Claude Code." } };
      return { state: s, act: { kind: "engine-register" } };
    }
    return { state: s };
  }
  if (s.section === "studio") {
    const e = (d.tailnet?.entries ?? [])[s.index];
    if (ch === "m") return { state: { ...s, confirm: { what: `Move the studio to another tailnet? It signs out of ${d.tailnet?.name ?? "its tailnet"} and signs in again with the account you choose. Everyone in the studio is disconnected; machines allowed on ${d.tailnet?.name ?? "it"} and open invite codes are removed. To sign in with an auth key file instead, leave this and run: ggd host tailscale move --auth-key-file FILE.`, act: { kind: "tailnet-move" } } } };
    if (!e || (ch !== "a" && ch !== "x")) return { state: s };
    const locked = tailnetLock(e);
    if (locked) return { state: { ...s, message: locked } };
    if (ch === "a") return { state: { ...s, message: "", pick: { key: e.key } } };
    if (e.access !== "allowed") return { state: { ...s, message: `${tailnetWho(e)} is already at Deny.` } };
    return { state: s, act: { kind: "tailnet-deny", key: e.key, name: tailnetWho(e) } };
  }
  const req = s.section === "requests" ? d.requests[s.index] : undefined;
  if (req && (ch === "a" || ch === "\r")) return { state: s, act: { kind: "approve", id: req.id, role: s.role } };
  if (req && ch === "x") return { state: { ...s, confirm: { what: `Turn down ${req.login ?? req.machine}?`, act: { kind: "deny", id: req.id } } } };
  if (s.section === "invites" && ch === "n") return { state: s, act: { kind: "invite", role: s.role } };
  if (s.section === "invites" && ch === "v") return { state: { ...s, role: s.role === "dev" ? "viewer" : "dev" } };
  const inv = s.section === "invites" ? d.invites[s.index] : undefined;
  if (inv && ch === "x") return { state: { ...s, confirm: { what: `Revoke invite ${inv.id}?`, act: { kind: "revoke", id: inv.id } } } };
  const login = s.section === "people" ? Object.keys(d.people)[s.index] : undefined;
  if (login && ch === "x") return { state: { ...s, confirm: { what: `Remove ${login}? They can't come in again until added.`, act: { kind: "remove", login } } } };
  const key = s.section === "settings" ? SETTING_KEYS[s.index] : undefined;
  if (key && (ch === "\r" || ch === " ")) return { state: s, act: { kind: "setting", key, value: nextSetting(key, d.settings) } };
  return { state: s };
}

/** A tailnet row's name as shown: a person's login, or a machine's name. */
export const tailnetWho = (e: TailnetEntry): string => cleanText(e.kind === "person" ? (e.login ?? e.name) : e.name);
/** Why a row can't be changed here (its label), or undefined when it can. */
export const tailnetLock = (e: TailnetEntry): string | undefined => (e.role === "owner" ? "Owner: change in People" : e.claimedBy ? `Comes in as ${cleanText(e.claimedBy)}` : undefined);

/**
 * Watching a move: done when the studio's Tailscale is online on a tailnet other than the one it left; given up after
 * 15 minutes. `d` is fresh from `ggd host status`.
 */
export function tickMove(s: ManageState, d: Data, now: number): { state: ManageState; finished: boolean } {
  const m = s.move;
  if (!m || m.done) return { state: s, finished: false };
  const ts = d.tailscale;
  if (ts?.online === true && ts.tailnet && ts.tailnet !== m.from) return { state: { ...s, move: { ...m, done: { tailnet: ts.tailnet } }, message: `The studio is on ${cleanText(ts.tailnet)} now.` }, finished: true };
  if (now - m.since > 15 * 60) return { state: { ...s, move: undefined, message: "Stopped waiting after 15 minutes. ggd host status shows the studio's sign-in link." }, finished: false };
  return { state: s, finished: false };
}

const ago = (now: number, at: number): string => {
  const m = Math.max(0, Math.round((now - at) / 60));
  return m < 1 ? "just now" : m < 60 ? `${m} min ago` : m < 48 * 60 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`;
};
const fit = (t: string, w: number): string => ([...t].length > w ? `${[...t].slice(0, Math.max(0, w - 1)).join("")}…` : t);
/** Words wrapped to at most `w` columns, one line each. */
const wrap = (t: string, w: number): string[] => {
  const out: string[] = [];
  let line = "";
  for (const word of t.split(" ")) {
    if (line && [...line].length + 1 + [...word].length > w) (out.push(line), (line = word));
    else line = line ? `${line} ${word}` : word;
  }
  return [...out, line].map((l) => fit(l, w));
};
const day = (sec: number): string => new Date(sec * 1000).toLocaleDateString("en-US", { timeZone: "UTC", month: "short", day: "numeric", year: "numeric" });

const SETTING_LABELS: Record<string, string> = { layout: "Layout", window: "Window", agent: "Default agent", bypass: "Bypass permissions", default: "Start the default agent at once", ownWindows: "Keep other tools' panes out" };
const settingValue = (key: string, v: Settings): string => {
  const x = (v as Record<string, unknown>)[key];
  if (key === "window") return x === "full" ? "its own window" : "beside you";
  if (key === "agent") return x ? String(x) : "none (choose each time)";
  if (key === "ownWindows") return x === false ? "off" : "on";
  if (key === "layout") return String(x ?? "minimal");
  return x === true ? "on" : "off";
};

/** The prompt's text as shown: a license shows only its first 8 characters, never the whole key. */
export const promptShown = (p: { kind: "add" | "paste"; text: string }): string => (p.kind === "paste" ? (p.text.length > 8 ? `${p.text.slice(0, 8)}… (${p.text.length} characters)` : p.text) : p.text);

export const ENGINE_PITCH = ["2D, isometric, hex and 3D games, in any language", "The GlassGames Pack: over 100 ready-made pieces", "An MCP server your coding agent drives, with screenshots", "Deterministic, with replays you can verify"];

/** The Engine tab's lines (docs/studio-manager.md, "The Engine tab"). `site` is where `b` goes. */
export function engineLines(e: EngineStatus | undefined, ui: EngineUi, now: number, site: string): string[] {
  const out = ["Engine", "A game engine your coding agent drives, start to finish.", ""];
  if (!e) return [...out, "Checking the engine…"];
  if (!engineBought(e)) {
    out.push(...ENGINE_PITCH.map((l) => `  ${l}`), "", "$5, once: the engine and the GlassGames Pack.", `b Buy GlassGames Engine (opens ${site}/engine/) · p I have a license (paste a key)`);
    if (e.license === "invalid" && e.message) out.push("", e.message);
    return out;
  }
  const member = e.licenseKind === "membership";
  if (ui.welcome) out.push(ui.welcome.kind === "membership" ? `Welcome, member${ui.welcome.plan ? ` (${ui.welcome.plan})` : ""}${ui.welcome.ends ? `, good through ${day(ui.welcome.ends)}` : ""}. We also emailed this to you.   x close` : "You're all set. We also emailed this to you.   x close", "");
  out.push("License");
  if (member) {
    const gone = membershipEnded(e, now);
    out.push(gone ? `  Your membership ended on ${day(e.expires!)}.` : `  GlassGames Member${e.plan ? ` · ${e.plan}` : ""}${e.expires ? ` · good through ${day(e.expires)}` : ""}`);
  } else out.push(`  GlassGames Engine${e.purchase ? ` · purchase ${e.purchase}` : ""}${e.issuedAt ? ` · ${day(e.issuedAt)}` : ""}`);
  if (e.license === "unavailable" && e.message) out.push(`  ${e.message}`);
  if (membershipEnded(e, now)) return [...out, "", `b renew (opens ${site}/engine/) · r remove the membership`];
  out.push("", "Engine");
  if (ui.progress !== undefined) out.push(`  [${bar(ui.progress)}] ${ui.progress}`);
  else if (e.installed) out.push(`  ✓ Engine ${e.version} is installed${e.path ? ` (${e.path})` : ""}`, ...(e.updateAvailable && e.latest ? [`  Update to ${e.latest}  (i)`] : []));
  else out.push("  Install the engine  (i)", ...(ui.failure ? [`  ${ui.failure}`] : []));
  out.push("", "Coding agent");
  if (ui.mcpConfig !== undefined) out.push("  Claude Code wasn't found. Add this server to your agent's MCP settings:", `  ${JSON.stringify(ui.mcpConfig)}`);
  else if (e.installed && e.mcp) out.push("  ✓ Connected to Claude Code");
  else if (!e.installed) out.push("  Connects once the engine is installed.");
  else out.push("  Connect it to Claude Code  (c)", ...(ui.agentFailure ? [`  ${ui.agentFailure}`] : []));
  return out;
}
const bar = (progress: string): string => {
  const pct = Number(/(\d{1,3})%/.exec(progress)?.[1] ?? NaN);
  const n = Number.isFinite(pct) ? Math.min(20, Math.round(pct / 5)) : 0;
  return "#".repeat(n) + "-".repeat(20 - n);
};

/** The Studio tab's two cards (docs/studio-manager.md): the Tailscale card and "Who's on the studio's tailnet". */
export function tailnetCards(s: ManageState, d: Data, w: number, room: number): string[] {
  const out: string[] = ["", "Tailscale"];
  const t = d.tailnet;
  if (t) {
    out.push(fit(`  The studio is on ${cleanText(t.name)} as ${cleanText(t.studio)}.`, w));
    if (t.sameTailnet === false) out.push(fit(`  This computer is on ${cleanText(t.hostTailnet ?? "another tailnet")}, so its devices can't reach the studio.`, w));
  } else out.push(fit(d.tailnetError ? `  ${cleanText(d.tailnetError)}` : "  Reading the studio's tailnet…", w));
  const m = s.move;
  if (m?.done) {
    out.push(fit(`  The studio is on ${cleanText(m.done.tailnet)} now.`, w));
    for (const n of m.notes) out.push(fit(`  ${cleanText(n)}`, w));
  } else if (m) {
    out.push(fit("  Waiting for the studio's sign-in (esc stops waiting)", w));
    out.push(fit(m.url ? `  Open this in a browser: ${m.url}` : "  The sign-in link isn't ready yet.", w));
  }
  out.push(fit("  m Move to another tailnet…", w), "", "Who's on the studio's tailnet", "  Nobody gets in by being on the tailnet: everyone starts at Deny.");
  const all = t?.entries ?? [];
  if (t && !all.length) out.push("  Nobody else is on the studio's tailnet.");
  // Two lines a row: show the rows around the selected one that fit.
  const seen = Math.max(1, Math.floor((room - out.length) / 2));
  const first = Math.max(0, Math.min(s.index - seen + 1, all.length - seen));
  all.slice(first, first + seen).forEach((e, j) => {
    const i = first + j;
    const lock = tailnetLock(e);
    const access = lock ?? (e.access === "allowed" ? `Allow (${e.role ?? "dev"})` : e.access === "denied" ? "Deny (you set it)" : "Deny");
    out.push(fit(`${i === s.index ? "▸" : " "} ${e.online ? "●" : "○"} ${tailnetWho(e)}${e.studioOwner ? "  signed the studio in" : ""}  ·  ${access}`, w));
    const sub = e.kind === "person" ? e.devices.map((x) => cleanText(x.name)).join(", ") : [...(e.tags ?? []).map(cleanText), ...(e.os ? [cleanText(e.os)] : [])].join(", ");
    out.push(fit(`      ${sub}`, w));
  });
  return out;
}

/** The screen: `h` lines, each at most `w` visible columns, plain text (the runtime adds the colors). */
export function manageScreen(s0: ManageState, d: Data, o: { w: number; h: number; now: number; site?: string }): string[] {
  const w = Math.max(20, o.w);
  const list = sectionsOf(d.hosting);
  const s: ManageState = list.includes(s0.section) ? s0 : { ...s0, section: list[0], index: 0 };
  const site = o.site ?? PRODUCTION_STORE;
  const num = (x: Section): string => `${list.indexOf(x) + 1} ${TITLES[x]}`;
  const out: string[] = [];
  out.push(fit("GlassGames  ·  manage the studio", w));
  out.push(fit(list.map((x, i) => (x === s.section ? `[${i + 1} ${TITLES[x]}]` : ` ${i + 1} ${TITLES[x]} `)).join(" "), w));
  out.push(fit(`  ${footLine(d.engine)}`, w));
  out.push("");
  if (s.section === "games") {
    if (s.edit) {
      out.push(fit(`Settings for ${cleanText(s.edit.name)}  (yours alone, on this computer)`, w), "");
      GAME_EDIT_KEYS.forEach((k, i) => {
        const own = s.edit!.own[k];
        const eff = s.edit!.effective[k];
        out.push(fit(`${i === s.index ? "▸" : " "} ${GAME_EDIT_LABELS[k].padEnd(14)} ${own !== undefined ? String(own) : `${eff !== undefined ? String(eff) : "default"} (your workspace's)`}`, w));
      });
      out.push("", fit("↵ change · u use the workspace's · esc back", w));
    } else {
      const games = d.games;
      if (!games) out.push("Reading the games…");
      else if (!games.length) out.push(fit("No games in this studio yet. a adds one.", w));
      (games ?? []).forEach((g, i) => {
        const where = cleanText(g.github ?? g.repo ?? "(no folder)");
        const last = g.lastActivity ? ago(o.now, Date.parse(g.lastActivity) / 1000) : "no activity";
        out.push(fit(`${i === s.index ? "▸" : " "} ${fit(cleanText(g.name), 22).padEnd(22)} ${where}${g.current ? "  [opens by default]" : ""}  ·  ${last}`, w));
      });
      out.push("", fit("↵ or o open · d open by default · s settings · a add · x remove", w));
    }
  } else if (s.section === "engine") {
    for (const l of engineLines(d.engine, s.engine ?? {}, o.now, site)) out.push(fit(cleanText(l), w));
    if (d.engine && engineBought(d.engine) && !membershipEnded(d.engine, o.now) && s.engine?.progress === undefined) out.push("", fit(`r remove license · ${d.engine.installed ? (d.engine.updateAvailable ? "i update" : "i reinstall") : "i install"}${d.engine.installed && !d.engine.mcp ? " · c connect" : ""} · b the engine's page · p paste another license`, w));
  } else if (!d.hosting && s.section !== "settings") out.push(fit("This computer doesn't host a studio (ggd setup --host makes one). Settings still work.", w));
  else if (s.section === "requests") {
    if (!d.requests.length) out.push(fit(`Nobody is waiting. Share an invite code to bring someone in (${num("invites")}, then n).`, w));
    d.requests.forEach((r, i) => {
      const who = r.kind === "person" ? `${cleanText(r.login ?? "")}${r.name && r.name !== r.login ? ` (${cleanText(r.name)})` : ""} on ${cleanText(r.machine)}` : `machine ${cleanText(r.machine)} (${(r.tags ?? []).join(", ")})`;
      out.push(fit(`${i === s.index ? "▸" : " "} ${who}${r.os ? `, ${cleanText(r.os)}` : ""}  ·  wants ${r.role}  ·  check ${r.check}  ·  ${ago(o.now, r.at)}`, w));
    });
    out.push("", fit(`a approve as ${s.role} · r switch role · x turn down`, w));
  } else if (s.section === "invites") {
    if (d.fresh) out.push(fit(`New code: ${d.fresh.code}`, w), fit(`  They run: ${d.fresh.line}`, w), fit(`  Or paste into their agent: ${d.fresh.prompt}`, w), "");
    if (!d.invites.length) out.push(fit("No invites waiting.", w));
    d.invites.forEach((v, i) => out.push(fit(`${i === s.index ? "▸" : " "} ${v.id}  ${v.role}  ${v.link ? "Tailscale link" : v.expires ? `code, good for ${Math.max(1, Math.round((v.expires - o.now) / 3600))} more hours` : "code"}`, w)));
    out.push("", fit(`n new ${s.role} code · v switch role · x revoke`, w));
  } else if (s.section === "people") {
    const all = Object.entries(d.people);
    if (!all.length) out.push(fit("Nobody may join yet.", w));
    all.forEach(([l, r], i) => out.push(fit(`${i === s.index ? "▸" : " "} ${cleanText(l)}  ${r}`, w)));
    out.push("", fit("x remove", w));
  } else if (s.section === "studio") {
    for (const l of d.status.length ? d.status : ["No status yet."]) out.push(fit(cleanText(l), w));
    if (d.hosting) out.push(...tailnetCards(s, d, w, Math.max(1, o.h) - out.length - 3));
  } else {
    SETTING_KEYS.forEach((k, i) => out.push(fit(`${i === s.index ? "▸" : " "} ${SETTING_LABELS[k].padEnd(32)} ${settingValue(k, d.settings)}`, w)));
    out.push("", fit("↵ change", w));
  }
  out.push("");
  if (s.prompt) out.push(fit(`${s.prompt.kind === "add" ? "Add a game: a folder path or OWNER/NAME" : "Paste your license"} › ${cleanText(promptShown(s.prompt))}▏  (↵ to send, esc to leave)`, w));
  else if (s.confirm) out.push(...wrap(`${s.confirm.what} y to confirm, any other key to leave it.`, w));
  else if (s.message) out.push(fit(cleanText(s.message), w));
  const hint = s.section === "studio" && d.hosting && !s.prompt && !s.confirm ? (s.pick ? `Allow ${tailnetWho((d.tailnet?.entries ?? []).find((x) => x.key === s.pick!.key) ?? { key: "", kind: "person", name: "them", devices: [], online: false, access: "default" })} as: d dev · v viewer · any other key to leave it · ` : "a allow · x deny · m move to another tailnet · ") : "";
  out.push(fit(`${hint}←→ or 1-${list.length} section · ↑↓ choose · q close`, w));
  const h = Math.max(1, o.h);
  return out.length <= h || h < 2 ? out.slice(0, h) : [...out.slice(0, h - 1), out[out.length - 1]];
}

// ---------- the runtime ----------

export interface GgdResult {
  code: number;
  stdout: string;
  stderr: string;
  /** The ms it was given and didn't finish in (it was stopped). */
  timedOut?: number;
}
export interface ManageDeps {
  /** `ggd host … --json` (or `ggd settings … --json`): its JSON, or it throws with the reason. */
  host: (pos: string[], o?: Record<string, unknown>) => Promise<Record<string, unknown>>;
  settings: (pos: string[]) => Settings;
  hosting: () => boolean;
  /** Runs `ggd ARGS` (always with --json) as its own process: stdin text if given, each stderr line (its progress) as it comes. */
  ggd: (args: string[], o?: { stdin?: string; onLine?: (line: string) => void; signal?: AbortSignal }) => Promise<GgdResult>;
  /** `ggd games open GAME` after the screen is closed: the terminal is the command's own. */
  openGame: (id: string) => Promise<number>;
  /** Opens an address in the browser; false when there is no browser to open. */
  openUrl: (url: string) => boolean;
  site: string;
}

/** ggd's answer to `args`, or a plain error. Its stderr tail says why when it didn't answer. */
async function call(d: ManageDeps, args: string[], o?: { stdin?: string; onLine?: (l: string) => void; signal?: AbortSignal }): Promise<Record<string, unknown>> {
  const r = await d.ggd(args, o);
  if (r.timedOut) throw new Error(`ggd didn't finish in ${waited(r.timedOut)}, so it was stopped.`);
  const ans = parseAnswer(r.stdout);
  if (!ans) throw new Error(`ggd didn't answer.${r.stderr.trim() ? ` ${r.stderr.trim().split("\n").at(-1)!.slice(0, 160)}` : ""}`);
  return ans;
}

export async function loadData(d: ManageDeps, fresh?: Data["fresh"], load: { games: boolean; engine: boolean; tailnet?: boolean } = { games: true, engine: true }, prev?: Data): Promise<Data> {
  const hosting = d.hosting();
  const get = async (pos: string[]): Promise<Record<string, unknown>> => (hosting ? await d.host(pos).catch(() => ({})) : {});
  const [req, inv, ppl, st] = await Promise.all([get(["requests"]), get(["invite", "list"]), get(["people", "list"]), get(["status"])]);
  const status = Object.entries(st).filter(([, v]) => typeof v !== "object" || v === null).map(([k, v]) => `${k}: ${String(v)}`);
  let games = prev?.games;
  if (hosting && load.games) games = await call(d, ["games", "list", "--json"]).then((a) => ((a.games as GameRow[]) ?? []), () => games);
  let engine = prev?.engine;
  if (load.engine) engine = await call(d, ["engine", "status", "--json"]).then((a) => (typeof a.license === "string" ? (a as unknown as EngineStatus) : engine), () => engine);
  let tailnet = prev?.tailnet;
  let tailnetError: string | undefined;
  if (hosting && load.tailnet) {
    try {
      const a = (await d.host(["tailnet"])).tailnet as TailnetInfo | undefined;
      if (a && Array.isArray(a.entries)) tailnet = a;
      tailnetError = undefined;
    } catch (e) {
      tailnetError = firstLine((e as Error).message);
    }
  } else if (hosting && prev?.tailnetError && !load.tailnet) tailnetError = prev.tailnetError;
  const tsObj = st.tailscale && typeof st.tailscale === "object" ? (st.tailscale as { online?: boolean; tailnet?: string }) : undefined;
  return { hosting, ...(tailnet ? { tailnet } : {}), ...(tailnetError ? { tailnetError } : {}), ...(tsObj ? { tailscale: tsObj } : {}), requests: (req.requests as Request[]) ?? [], invites: (inv.invites as Invite[]) ?? [], people: (ppl.people as Record<string, string>) ?? {}, status, settings: d.settings([]), ...(fresh ? { fresh } : {}), ...(games ? { games } : {}), ...(engine ? { engine } : {}) };
}

export interface ActResult {
  message: string;
  fresh?: Data["fresh"];
  /** The Engine tab's own state after this (replaces it). */
  engine?: EngineUi;
  /** The game's settings sheet to show (or none, to close it). */
  edit?: GameEdit | null;
  /** A move that began: the link to show and what to watch for. */
  move?: MoveUi;
}
export interface ActHooks {
  /** The engine's progress line ("Downloading 40%") as ggd says it. */
  progress?: (line: string) => void;
  /** Aborting it stops the ggd child. */
  signal?: AbortSignal;
  /** The engine tab's state now, for what an action changes along the way. */
  engine?: EngineUi;
  status?: EngineStatus;
}

/** "15 minutes", "60 seconds". */
export const waited = (ms: number): string => (ms >= 120_000 ? `${Math.round(ms / 60_000)} minutes` : `${Math.round(ms / 1000)} seconds`);
const firstLine = (t: unknown, d = "ggd didn't say why."): string => String(t ?? d).split("\n")[0].slice(0, 200);

/** Install, update or register through ggd, and what the Engine tab shows after. */
async function runEngine(d: ManageDeps, which: "install" | "update" | "register", h: ActHooks, ui: EngineUi): Promise<{ message: string; ui: EngineUi }> {
  const args = which === "register" ? ["engine", "register", "--yes", "--json"] : ["engine", which, "--yes", "--mcp", "--json"];
  let ans: Record<string, unknown>;
  try {
    ans = await call(d, args, { onLine: (l) => h.progress?.(l) });
  } catch (e) {
    return { message: (e as Error).message, ui: { ...ui, progress: undefined, failure: (e as Error).message } };
  }
  const next: EngineUi = { ...ui, progress: undefined, failure: ans.ok === true || ans.mcp === "no-agent" ? undefined : firstLine(ans.message), mcpConfig: ans.mcp === "no-agent" ? ans.mcpConfig : undefined, agentFailure: ans.mcp === "failed" ? firstLine(ans.message) : undefined };
  return { message: firstLine(ans.message, ans.ok === true ? "Done." : "That didn't work."), ui: next };
}

/** Do an action; the message to show. */
export async function act(d0: ManageDeps, a: Exclude<Action, { kind: "quit" } | { kind: "open" }>, h: ActHooks = {}): Promise<ActResult> {
  const d: ManageDeps = h.signal ? { ...d0, ggd: (args, o) => d0.ggd(args, { ...o, signal: h.signal }) } : d0;
  const ui: EngineUi = h.engine ?? {};
  try {
    if (a.kind === "tailnet-allow") return (await d.host(["tailnet", "allow", a.key], { role: a.role, ...(a.afterDeny ? { afterDeny: true } : {}) }), { message: `${a.name} may come in as ${a.role}.` });
    if (a.kind === "tailnet-deny") return (await d.host(["tailnet", "deny", a.key]), { message: `${a.name} is at Deny.` });
    if (a.kind === "tailnet-move") {
      const m = (await d.host(["tailscale", "move"], { noWait: true })).move as { from?: string | null; state?: string; url?: unknown; tailnet?: string; notes?: unknown } | undefined;
      const notes = Array.isArray(m?.notes) ? m!.notes.map(String) : [];
      const from = m?.from ?? null;
      const url = typeof m?.url === "string" && /^https:\/\/login\.tailscale\.com\//.test(m.url) ? m.url : undefined;
      const base = { from, since: Math.floor(Date.now() / 1000), notes };
      if (m?.state === "done" && m.tailnet) return { message: `The studio is on ${m.tailnet} now.`, move: { ...base, done: { tailnet: m.tailnet } } };
      return { message: url ? "Open the sign-in link below." : "Waiting for the studio's sign-in link.", move: { ...base, ...(url ? { url } : {}) } };
    }
    if (a.kind === "approve") return { message: `Approved: ${String(((await d.host(["approve", a.id], { role: a.role })).approved as { key?: string })?.key ?? a.id)} may join as ${a.role}.` };
    if (a.kind === "deny") return (await d.host(["deny", a.id]), { message: "Turned down." });
    if (a.kind === "revoke") return (await d.host(["invite", "revoke", a.id]), { message: `Revoked ${a.id}.` });
    if (a.kind === "remove") return (await d.host(["people", "remove", a.login]), { message: `${a.login} may no longer join.` });
    if (a.kind === "setting") return (d.settings(["set", a.key, a.value]), { message: `${SETTING_LABELS[a.key] ?? a.key}: changed.` });
    if (a.kind === "game-default") return (await call(d, ["games", "default", a.id, "--json"]), { message: "It opens by default now." });
    if (a.kind === "game-add") {
      const args = addArgs(a.text);
      if (!args) return { message: "Nothing to add." };
      const ans = await call(d, args);
      if (ans.ok === false || typeof ans.added !== "string") return { message: `Couldn't add it: ${firstLine(ans.message ?? ans.error)}` };
      return { message: `Added ${String(ans.name ?? ans.added)}.${typeof ans.hint === "string" ? ` ${ans.hint}` : ""}` };
    }
    if (a.kind === "game-remove") return (await call(d, ["games", "remove", a.id, "--json"]), { message: "Taken out of the studio. Its folder stays." });
    if (a.kind === "game-settings" || a.kind === "game-set") {
      const id = a.id;
      if (a.kind === "game-set") await call(d, ["games", "settings", id, ...(a.value === undefined ? ["unset", a.key] : ["set", a.key, a.value]), "--json"]);
      const ans = await call(d, ["games", "settings", id, "--json"]);
      return { message: a.kind === "game-set" ? "Changed." : "", edit: { id, name: String(ans.name ?? id), own: (ans.settings as Record<string, unknown>) ?? {}, effective: (ans.effective as Record<string, unknown>) ?? {}, options: (ans.options as Record<string, unknown>) ?? {} } };
    }
    if (a.kind === "engine-buy") {
      const url = `${d.site}/engine/`;
      return { message: d.openUrl(url) ? `Opened ${url} in your browser. When you have a key, press p and paste it.` : `Open this address in a browser: ${url}  Then press p and paste your key.`, engine: ui };
    }
    if (a.kind === "engine-install") {
      const r = await runEngine(d, a.update ? "update" : "install", h, ui);
      return { message: r.message, engine: r.ui };
    }
    if (a.kind === "engine-register") {
      const r = await runEngine(d, "register", h, ui);
      return { message: r.message, engine: r.ui };
    }
    if (a.kind === "engine-forget") {
      const ans = await call(d, ["engine", "forget", "--kind", a.licenseKind, "--json"]);
      return { message: ans.ok === true ? firstLine(ans.message, "Removed.") : `Not removed: ${firstLine(ans.message)}`, engine: { ...ui, welcome: undefined } };
    }
    if (a.kind === "engine-unlock") {
      const ans = await call(d, ["engine", "unlock", "--license-file", "-", "--json"], { stdin: `${a.key}\n` });
      if (ans.ok !== true) return { message: `Not saved: ${firstLine(ans.message)}`, engine: ui };
      // Saved. Now what buying does: install with the agent connected, or connect, or nothing (docs/studio-manager.md).
      const kind = ans.kind === "membership" ? "membership" : "engine";
      let st: EngineStatus | undefined;
      try {
        const r = await call(d, ["engine", "status", "--json"]);
        if (typeof r.license === "string") st = r as unknown as EngineStatus;
      } catch {}
      const next: EngineUi = { ...ui, failure: undefined, mcpConfig: undefined, welcome: { kind, ...(st?.plan ? { plan: st.plan } : {}), ...(st?.expires ? { ends: st.expires } : {}) } };
      // The same key that was already saved here: an engine someone removed stays removed.
      if (ans.changed === false) return { message: `${firstLine(ans.message)} It was already saved here, so nothing was installed.`, engine: ui };
      const todo = st ? afterUnlock(st) : "install";
      if (todo === "none") return { message: `${firstLine(ans.message)} The engine is installed and connected.`, engine: next };
      const r = await runEngine(d, todo === "install" ? "install" : "register", h, next);
      return { message: `${firstLine(ans.message)} ${r.message}`, engine: r.ui };
    }
    const made = (await d.host(["invite", a.role])).invite as { code: string; line: string; prompt: string };
    return { message: "Made a code: send it to the one person it is for.", fresh: { code: made.code, line: made.line, prompt: made.prompt } };
  } catch (e) {
    return { message: `Couldn't do that: ${(e as Error).message.split("\n")[0]}`, ...(a.kind.startsWith("engine") ? { engine: { ...ui, progress: undefined } } : {}) };
  }
}

export function parseManageKeys(input: string): Key[] {
  const out: Key[] = [];
  for (let i = 0; i < input.length; i++) {
    const rest = input.slice(i);
    const esc = [["\x1b[A", "up"], ["\x1b[B", "down"], ["\x1b[C", "right"], ["\x1b[D", "left"]].find(([seq]) => rest.startsWith(seq));
    if (esc) {
      out.push(esc[1] as Key);
      i += esc[0].length - 1;
    } else if (rest[0] === "\x1b") out.push("esc");
    else if (rest[0] === "\t") out.push("tab");
    else if (rest[0] === "\r" || rest[0] === "\n") out.push("enter");
    else if (rest[0] === "\x7f" || rest[0] === "\b") out.push("backspace");
    else if (rest[0] === "\x03") out.push("ctrl-c");
    else {
      const ch = String.fromCodePoint(rest.codePointAt(0)!);
      out.push({ char: ch });
      i += ch.length - 1;
    }
  }
  return out;
}

// ---------- ggd as a child process ----------

/** Runs a command: its stdout and stderr, stdin text if given, and each stderr line (ggd's progress) as it arrives. Never throws. */
export function spawnAnswer(argv: string[], o: { stdin?: string; onLine?: (line: string) => void; env?: NodeJS.ProcessEnv; timeoutMs?: number; killAfterMs?: number; signal?: AbortSignal } = {}): Promise<GgdResult> {
  return new Promise((resolve) => {
    // Its own process group (not on Windows), so a program it started (claude mcp add) is stopped with it.
    const child = spawn(argv[0], argv.slice(1), { stdio: ["pipe", "pipe", "pipe"], env: o.env ?? process.env, detached: process.platform !== "win32" });
    let timedOut: number | undefined;
    let hardKill: NodeJS.Timeout | undefined;
    const stop = () => {
      const sig = (g: NodeJS.Signals) => {
        try {
          if (process.platform !== "win32" && child.pid) process.kill(-child.pid, g);
          else child.kill(g);
        } catch {}
      };
      sig("SIGTERM");
      hardKill ??= setTimeout(() => sig("SIGKILL"), o.killAfterMs ?? 5_000);
    };
    const timer = o.timeoutMs ? setTimeout(() => ((timedOut = o.timeoutMs), stop()), o.timeoutMs) : undefined;
    if (o.signal?.aborted) stop();
    else o.signal?.addEventListener("abort", stop, { once: true });
    let stdout = "";
    let stderr = "";
    let pending = "";
    child.stdout.on("data", (b: Buffer) => (stdout += b.toString("utf8")));
    child.stderr.on("data", (b: Buffer) => {
      const t = b.toString("utf8");
      stderr = (stderr + t).slice(-4000);
      pending += t;
      const parts = pending.split(/[\r\n]+/);
      pending = parts.pop() ?? "";
      for (const l of parts) if (l.trim()) o.onLine?.(l.trim());
    });
    child.stdin.on("error", () => {});
    const end = () => (clearTimeout(timer), clearTimeout(hardKill), o.signal?.removeEventListener("abort", stop));
    child.on("error", (e) => (end(), resolve({ code: 127, stdout, stderr: `${stderr}${e.message}` })));
    child.on("close", (code) => {
      end();
      if (pending.trim()) o.onLine?.(pending.trim());
      resolve({ code: code ?? 1, stdout, stderr, ...(timedOut ? { timedOut } : {}) });
    });
    child.stdin.end(o.stdin ?? "");
  });
}

/** How long a ggd command may take: an install or update 15 minutes, a game clone 10, anything else 60 seconds. */
export function timeoutFor(args: string[]): number {
  if (args[0] === "engine" && (args[1] === "install" || args[1] === "update")) return 15 * 60_000;
  if (args[0] === "games" && args[1] === "add") return 10 * 60_000;
  return 60_000;
}

/** The pieces of ManageDeps that run other programs, for the real command. */
export function realExtras(config: string): Pick<ManageDeps, "ggd" | "openGame" | "openUrl" | "site"> {
  const withConfig = (args: string[]): string[] => (args[0] === "games" ? [...args, "--config", config] : args);
  return {
    ggd: (args, o) => spawnAnswer(selfArgv(withConfig(args)), { ...o, timeoutMs: timeoutFor(args) }),
    openGame: (id) => new Promise((resolve) => {
      const argv = selfArgv(["games", "open", id, "--config", config]);
      const c = spawn(argv[0], argv.slice(1), { stdio: "inherit" });
      c.on("error", () => resolve(1));
      c.on("close", (code) => resolve(code ?? 1));
    }),
    openUrl: (url) => {
      const [cmd, args] = process.platform === "darwin" ? ["open", [url]] : process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] : ["xdg-open", [url]];
      try {
        const c = spawn(cmd, args as string[], { stdio: "ignore", detached: true });
        c.on("error", () => {});
        c.unref();
        return true;
      } catch {
        return false;
      }
    },
    site: PRODUCTION_STORE,
  };
}

export async function runManage(d: ManageDeps): Promise<number> {
  const { stdin, stdout } = process;
  if (!stdin.isTTY || !stdout.isTTY) throw new Error("ggd manage needs a terminal. For an agent: ggd host requests, approve, deny and invite (with --json).");
  let data = await loadData(d);
  let s: ManageState = { section: data.hosting ? "games" : "engine", index: 0, role: "dev", message: "" };
  if (data.hosting && data.requests.length) s = { ...s, section: "requests" };
  let closed = false;
  const draw = () => {
    if (closed) return;
    const lines = manageScreen(s, data, { w: stdout.columns || 80, h: stdout.rows || 24, now: Math.floor(Date.now() / 1000), site: d.site });
    stdout.write(`\x1b[H${lines.map((l, i) => (i === 0 ? `\x1b[1m${l}\x1b[0m` : l)).map((l) => `${l}\x1b[K`).join("\n")}\x1b[J`);
  };
  stdout.write("\x1b[?1049h\x1b[?25l");
  stdin.setRawMode(true);
  stdin.resume();
  let busy = false;
  /** Counts actions started and finished: a refresh that began before the last one is thrown away. */
  let seq = 0;
  const stop = new AbortController();
  let longRunning = false;
  const refresh = setInterval(async () => {
    if (busy) return;
    const mine = seq;
    const fresh = await loadData(d, data.fresh, { games: s.section === "games" && !s.edit, engine: false, tailnet: s.section === "studio" }, data).catch(() => data);
    if (busy || mine !== seq) return;
    data = fresh;
    const t = tickMove(s, data, Math.floor(Date.now() / 1000));
    s = t.state;
    if (t.finished) data = await loadData(d, data.fresh, { games: false, engine: false, tailnet: true }, data).catch(() => data);
    draw();
  }, 3_000);
  draw();
  return new Promise((resolve, reject) => {
    // Give the terminal back however this ends: a signal, the process exiting, or a draw that throws.
    const restore = () => {
      if (closed) return;
      closed = true;
      clearInterval(refresh);
      try {
        stdin.off("data", onData);
        stdin.setRawMode(false);
        stdin.pause();
      } catch {}
      stdout.write("\x1b[?25h\x1b[?1049l");
      process.off("exit", restore);
      process.off("SIGTERM", onSignal);
      process.off("SIGHUP", onSignal);
    };
    const onSignal = () => {
      stop.abort();
      restore();
      process.exit(1);
    };
    process.once("exit", restore);
    process.once("SIGTERM", onSignal);
    process.once("SIGHUP", onSignal);
    const leave = restore;
    const done = () => {
      // Closing while an install runs stops it (its folder is cleaned on the next install); one plain line says so.
      const was = longRunning;
      if (was) stop.abort();
      leave();
      if (was) console.log("Closed while the engine was installing: the install was stopped. Run ggd engine install (or open ggd manage and press i) to try again.");
      resolve(0);
    };
    const onData = async (buf: Buffer) => {
      try {
        for (const k of parseManageKeys(buf.toString("utf8"))) {
          if (closed) return;
          if (busy) {
            if (k === "ctrl-c" || (typeof k === "object" && k.char === "q")) return done();
            continue;
          }
          const was = s.section;
          const r = manageKey(s, data, k);
          s = r.state;
          if (r.act?.kind === "quit") return done();
          if (r.act?.kind === "open") {
            leave();
            return resolve(await d.openGame(r.act.id));
          }
          const act1 = r.act;
          if (act1) {
            busy = true;
            seq++;
            const engineAct = act1.kind.startsWith("engine");
            const long = act1.kind === "engine-install" || act1.kind === "engine-register" || act1.kind === "engine-unlock";
            longRunning = long;
            if (long) s = { ...s, engine: { ...s.engine, progress: "Working…" }, message: "" };
            draw();
            const res = await act(d, act1, { engine: s.engine, signal: stop.signal, progress: (l) => { s = { ...s, engine: { ...s.engine, progress: l } }; draw(); } });
            longRunning = false;
            if (closed) return;
            if (res.engine) s = { ...s, engine: res.engine };
            if (res.move) s = { ...s, move: res.move };
            if (res.edit !== undefined) s = { ...s, edit: res.edit ?? undefined };
            const games = act1.kind === "game-default" || act1.kind === "game-add" || act1.kind === "game-remove";
            data = await loadData(d, res.fresh ?? data.fresh, { games, engine: engineAct && act1.kind !== "engine-buy", tailnet: s.section === "studio" }, data).catch(() => data);
            s = { ...s, message: res.message, index: s.edit ? s.index : Math.min(s.index, Math.max(0, rows(s, data) - 1)) };
            seq++;
            busy = false;
          } else if (s.section === "studio" && was !== "studio") {
            busy = true;
            seq++;
            draw();
            data = await loadData(d, data.fresh, { games: false, engine: false, tailnet: true }, data).catch(() => data);
            seq++;
            busy = false;
          } else if (s.section === "engine" && was !== "engine") {
            busy = true;
            seq++;
            draw();
            data = await loadData(d, data.fresh, { games: false, engine: true }, data).catch(() => data);
            seq++;
            busy = false;
          }
        }
        draw();
      } catch (e) {
        restore();
        reject(e);
      }
    };
    stdin.on("data", onData);
  });
}
