// A GlassGames window is guarded against other tools' sidecars: panes another program opens beside an agent when its
// session starts (the GlassWitness sidecar, the BuildTime sidecar, anything else hooked onto a session start; owner,
// 2026-12-13). The agent pane, the one GlassGames program that runs in every layout (a co-dev's studio panes are SSH
// sessions), watches its window and closes a tiled pane that GlassGames did not open there AND that another program
// started by itself. Kept: the panes GlassGames laid out (recorded when the window was laid out), the panes the studio
// opens later (an editor, a worker Claude: noted as it opens them, see noteOpenedPane), any pane labeled "GlassGames
// ...", and the person's own panes: a command prompt they open or split by hand is theirs (owner, 2026-12-14: "I need
// to be able to open a new command prompt"). A pane is the person's when it runs a shell (Rex: the block's child is
// login, or a shell is its foreground or an ancestor; tmux: an empty or shell start command). It is closed only when
// the terminal says it was started as a program (`rex split -- PROGRAM`, `tmux split-window PROGRAM`). When that can't
// be told (the process call fails, times out or answers something unexpected) the pane stays: the person's work is
// never closed on a guess. Floating layers are never touched. Off with "ownWindows": false in workspace.json.
//
// A pane is closed only when two sweeps in a row find it foreign: a pane the studio has just opened, and not yet
// noted, is never caught in between (found in review: the editor and worker panes the studio splits off its own).
//
// The launcher passes the agent pane a fresh id (--own-window ID) and, once the layout is done, writes the panes it
// opened to windows/ID.json, the agent's pane first. The record is trusted only by the pane it names first: a pane
// whose own id (REX_BLOCK, TMUX_PANE) is not that one never guards, and nothing is closed while the agent's pane is
// not in the window looked at. So a stale or foreign record can only stop the guard, never turn it on the window's
// own panes. A layout split beside the person's own pane (half mode) gets no record: that window is theirs.
//
// tmux hands a closed pane's room to a neighbor (found live: the agent was left 39 columns of 200), so in tmux the
// window's layout is put back after a close: the last one seen with only the game's panes in it, else the one the
// launcher recorded. Rex gives the room back to the pane that was split.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { settingsPath } from "./saved.ts";

export const OWN_LABEL = /^GlassGames\b/;
export type GuardMux = "rex" | "tmux";

export interface WindowBlock {
  id: string;
  label?: string;
  /** In a tiled layer (a split) rather than a floating one. */
  tiled: boolean;
  /** How the pane was started, when the terminal's listing says (tmux): a shell the person opened, or a program. */
  kind?: PaneKind;
}

/** "shell": the person's command prompt. "program": started by another program. Unknown (undefined) is kept. */
export type PaneKind = "shell" | "program";

export interface WindowRecord {
  mux: GuardMux;
  /** The rex or tmux program the launcher used. */
  bin?: string;
  /** Every pane the layout opened, the agent's first. */
  blocks: string[];
  /** tmux: the window's layout as laid out (#{window_layout}), to put back after a close. */
  layout?: string;
}

// ---------- the record ----------

const ID = /^[0-9a-f]{16}$/;
const PANE: Record<GuardMux, RegExp> = { rex: /^block:[0-9a-f-]{36}$/, tmux: /^%\d+$/ };
const KEEP_DAYS = 7;

export const newWindowId = (): string => randomBytes(8).toString("hex");
export const recordDir = (file = settingsPath()) => path.join(path.dirname(file), "windows");
function recordPath(id: string, file?: string): string {
  if (!ID.test(id)) throw new Error("not a window id");
  return path.join(recordDir(file), `${id}.json`);
}

/** Write a window's record (and drop records older than a week: their windows are long gone). */
export function saveWindowRecord(id: string, rec: WindowRecord, file?: string, now = Date.now()): void {
  const dir = recordDir(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const f of fs.readdirSync(dir)) {
    const p = path.join(dir, f);
    try {
      if (now - fs.statSync(p).mtimeMs > KEEP_DAYS * 86_400_000) fs.rmSync(p, { force: true });
    } catch {
      // gone already
    }
  }
  const out = recordPath(id, file);
  const tmp = `${out}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(rec)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, out);
}

/** A window's record, or undefined while it isn't written (or isn't one). */
export function loadWindowRecord(id: string, file?: string): WindowRecord | undefined {
  try {
    const o = JSON.parse(fs.readFileSync(recordPath(id, file), "utf8")) as Record<string, unknown>;
    if (o.mux !== "rex" && o.mux !== "tmux") return undefined;
    const mux = o.mux;
    const blocks = Array.isArray(o.blocks) ? o.blocks.filter((b): b is string => typeof b === "string" && PANE[mux].test(b)) : [];
    if (!blocks.length) return undefined;
    const bin = typeof o.bin === "string" && path.isAbsolute(o.bin) && path.basename(o.bin) === mux ? o.bin : undefined;
    return { mux, blocks, ...(bin ? { bin } : {}), ...(typeof o.layout === "string" && o.layout && o.layout.length <= 20_000 ? { layout: o.layout } : {}) };
  } catch {
    return undefined;
  }
}

export function removeWindowRecord(id: string, file?: string): void {
  try {
    fs.rmSync(recordPath(id, file), { force: true });
  } catch {
    // not a window id: nothing was written
  }
}

const OPENED = "opened";
const OPENED_KEEP = 200;

/**
 * Note a pane GlassGames opened after the layout (the studio's editor or worker panes), so no window's guard closes it.
 * Rex block ids are unique, so one list serves every window; it keeps the newest 200.
 */
export function noteOpenedPane(block: string, file?: string): void {
  if (!PANE.rex.test(block)) return;
  const dir = recordDir(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const list = path.join(dir, OPENED);
  fs.appendFileSync(list, `${block}\n`, { mode: 0o600 });
  const lines = fs.readFileSync(list, "utf8").split("\n").filter(Boolean);
  if (lines.length > OPENED_KEEP * 2) {
    const tmp = `${list}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${lines.slice(-OPENED_KEEP).join("\n")}\n`, { mode: 0o600 });
    fs.renameSync(tmp, list);
  }
}

/** The panes GlassGames opened after a layout, by noteOpenedPane. */
export function openedPanes(file?: string): string[] {
  try {
    return fs.readFileSync(path.join(recordDir(file), OPENED), "utf8").split("\n").filter((l) => PANE.rex.test(l));
  } catch {
    return [];
  }
}

/** A window's record with the panes opened since added: what its guard keeps. The agent's pane stays first. */
export function liveRecord(id: string, file?: string): WindowRecord | undefined {
  const rec = loadWindowRecord(id, file);
  if (!rec || rec.mux !== "rex") return rec;
  const more = [...new Set(openedPanes(file))].filter((b) => !rec.blocks.includes(b));
  return more.length ? { ...rec, blocks: [...rec.blocks, ...more] } : rec;
}

/** The panes in the order the record keeps them: the agent's first. */
export function recordBlocks(all: readonly string[], agent: string | undefined): string[] {
  return agent ? [agent, ...all.filter((b) => b !== agent)] : [...all];
}

// ---------- what to close ----------

interface RexWindow {
  window_id?: string;
  label?: string;
  layers?: { kind?: string; blocks?: { block_id?: string; label?: string }[] }[];
}

function rexBlocks(w: RexWindow): WindowBlock[] {
  const out: WindowBlock[] = [];
  for (const layer of w.layers ?? [])
    for (const b of layer.blocks ?? []) if (typeof b.block_id === "string") out.push({ id: b.block_id, ...(b.label ? { label: b.label } : {}), tiled: layer.kind === "tiled" });
  return out;
}

/** The blocks of the window `block` is in, by `rex window ls --json`; undefined when no window has it. */
export function rexWindowOf(json: string, block: string): WindowBlock[] | undefined {
  try {
    const parsed = JSON.parse(json) as { windows?: unknown };
    const windows = Array.isArray(parsed?.windows) ? (parsed.windows as RexWindow[]) : [];
    for (const w of windows) {
      const blocks = rexBlocks(w);
      if (blocks.some((b) => b.id === block)) return blocks;
    }
  } catch {
    // not rex's JSON
  }
  return undefined;
}

export const SHELLS = new Set(["sh", "bash", "zsh", "fish", "dash", "ksh", "csh", "tcsh", "nu", "nushell", "pwsh", "powershell", "cmd", "xonsh", "elvish", "login"]);
const shellName = (v: unknown): boolean => typeof v === "string" && SHELLS.has(path.basename(v.trim().replace(/^-/, "")).replace(/\.exe$/i, "").toLowerCase());

/** The panes of a tmux window, by `list-panes -F '#{pane_id}\t#{pane_start_command}\t#{pane_current_command}'`: every one is tiled. */
export function tmuxWindowOf(out: string): WindowBlock[] {
  const blocks: WindowBlock[] = [];
  for (const line of out.split("\n")) {
    const [id, start, ...rest] = line.replace(/\r$/, "").split("\t");
    if (!PANE.tmux.test(id.trim())) continue;
    // Only a line with the start-command field says how the pane began; a bare id says nothing.
    if (start === undefined || rest.length === 0) {
      blocks.push({ id: id.trim(), tiled: true });
      continue;
    }
    const cmd = start.trim().replace(/^["']+/, "");
    const first = cmd.split(/\s+/)[0] ?? "";
    blocks.push({ id: id.trim(), tiled: true, kind: !cmd || shellName(first) ? "shell" : "program" });
  }
  return blocks;
}

/**
 * How a Rex block began, from `rex block call process --block ID`: {child, foreground, ancestors}. A shell the person opens has
 * the login process as its child with a shell among its ancestors or as the foreground; a sidecar's child is the program itself.
 * Anything else (not JSON, no child) is undefined: unknown, so kept.
 */
export function rexPaneKind(json: string): PaneKind | undefined {
  try {
    const o = JSON.parse(json) as { child?: unknown; foreground?: unknown; ancestors?: unknown };
    const proc = (v: unknown): { name?: unknown; argv0?: unknown } | undefined => (v && typeof v === "object" && !Array.isArray(v) ? (v as { name?: unknown; argv0?: unknown }) : undefined);
    const child = proc(o.child);
    if (!child || typeof child.name !== "string" || !child.name) return undefined;
    const others = [proc(o.foreground), ...(Array.isArray(o.ancestors) ? o.ancestors.map(proc) : [])];
    if ([child, ...others].some((p) => p && (shellName(p.name) || shellName(p.argv0)))) return "shell";
    return "program";
  } catch {
    return undefined;
  }
}

/**
 * The panes in a window that GlassGames didn't open: candidates only, the sweep closes just those known to be programs (see
 * GuardDeps.kind). Nothing is foreign until the record is known, and nothing
 * while the record's first pane (the agent's) is not in the window: the record is then not this window's.
 */
export function foreignBlocks(blocks: WindowBlock[], own: readonly string[] | undefined): WindowBlock[] {
  if (!own?.length || !blocks.some((b) => b.id === own[0])) return [];
  const mine = new Set(own);
  return blocks.filter((b) => b.tiled && !mine.has(b.id) && !(b.label && OWN_LABEL.test(b.label)));
}

export interface GuardDeps {
  /** How a candidate pane was started, when the window listing didn't say (Rex). Undefined: can't tell, so the pane is kept. */
  kind?: (mux: GuardMux, bin: string | undefined, pane: string) => Promise<PaneKind | undefined>;
  /** The panes of the window `pane` is in, or undefined when that can't be had. */
  window: (mux: GuardMux, bin: string | undefined, pane: string) => Promise<WindowBlock[] | undefined>;
  close: (mux: GuardMux, bin: string | undefined, pane: string) => Promise<void>;
  /** The window's layout now, where one can be put back (tmux). */
  layout?: (mux: GuardMux, bin: string | undefined, pane: string) => Promise<string | undefined>;
  restore?: (mux: GuardMux, bin: string | undefined, pane: string, layout: string) => Promise<void>;
}

/** What a guard remembers between sweeps. */
export interface GuardMemory {
  /** The window's layout the last time only the game's panes were in it. */
  clean?: string;
  /** The panes the last sweep found foreign: one is closed when the next sweep finds it foreign again. */
  seen?: string[];
  /** The panes found to be the person's own shells: not asked again (a spawn per pane per sweep). */
  shells?: Set<string>;
}

/**
 * Close what does not belong in the agent pane's window, once, and put the window's layout back where the terminal
 * doesn't. `me` is this pane's own id. Returns what it closed.
 */
export async function sweepWindow(rec: WindowRecord | undefined, me: string | undefined, deps: GuardDeps, mem: GuardMemory = {}): Promise<WindowBlock[]> {
  if (!rec || !me || rec.blocks[0] !== me) return [];
  const blocks = await deps.window(rec.mux, rec.bin, me);
  if (!blocks) return [];
  const foreign: WindowBlock[] = [];
  const shells = (mem.shells ??= new Set());
  const live = new Set(blocks.map((b) => b.id));
  for (const id of shells) if (!live.has(id)) shells.delete(id);
  for (const b of foreignBlocks(blocks, rec.blocks)) {
    if (shells.has(b.id)) continue;
    let kind = b.kind;
    if (!kind && deps.kind) {
      try {
        kind = await deps.kind(rec.mux, rec.bin, b.id);
      } catch {
        kind = undefined;
      }
    }
    if (kind === "shell") shells.add(b.id);
    else if (kind === "program") foreign.push(b);
  }
  const before = new Set(mem.seen ?? []);
  mem.seen = foreign.map((b) => b.id);
  if (!foreign.length) {
    // Only the game's panes: this is the layout to come back to (the person's own resizing included).
    if (deps.layout && blocks.some((b) => b.id === me)) mem.clean = (await deps.layout(rec.mux, rec.bin, me)) ?? mem.clean;
    return [];
  }
  const due = foreign.filter((b) => before.has(b.id));
  if (!due.length) return [];
  for (const b of due) await deps.close(rec.mux, rec.bin, b.id);
  mem.seen = mem.seen.filter((id) => !due.some((b) => b.id === id));
  const back = mem.clean ?? rec.layout;
  if (back && deps.restore) await deps.restore(rec.mux, rec.bin, me, back);
  return due;
}

/** This pane's own id in the terminal the record is for. */
export function ownPaneId(mux: GuardMux, env: NodeJS.ProcessEnv): string | undefined {
  return (mux === "rex" ? env.REX_BLOCK : env.TMUX ? env.TMUX_PANE : undefined)?.trim() || undefined;
}

// ---------- the real deps and the loop ----------

function run(bin: string, args: string[], timeoutMs: number): Promise<string | undefined> {
  return new Promise((resolve) => {
    let child;
    try {
      // Nothing reaches the terminal: the agent's screen is in it.
      child = spawn(bin, args, { stdio: ["ignore", "pipe", "ignore"] });
    } catch {
      resolve(undefined);
      return;
    }
    let out = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdout?.on("data", (d) => (out += d));
    child.on("error", () => {
      clearTimeout(timer);
      resolve(undefined);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve(code === 0 ? out : undefined);
    });
  });
}

export function realGuardDeps(env: NodeJS.ProcessEnv = process.env): GuardDeps {
  const binOf = (mux: GuardMux, bin: string | undefined) => bin ?? (mux === "rex" ? (env.REX_BIN_DIR ? path.join(env.REX_BIN_DIR, "rex") : "rex") : "tmux");
  return {
    window: async (mux, bin, pane) => {
      if (mux === "rex") {
        const out = await run(binOf(mux, bin), ["window", "ls", "--json"], 5_000);
        return out === undefined ? undefined : rexWindowOf(out, pane);
      }
      const out = await run(binOf(mux, bin), ["list-panes", "-t", pane, "-F", "#{pane_id}\t#{pane_start_command}\t#{pane_current_command}"], 5_000);
      return out === undefined ? undefined : tmuxWindowOf(out);
    },
    kind: async (mux, bin, pane) => {
      if (mux !== "rex") return undefined;
      const out = await run(binOf(mux, bin), ["block", "call", "process", "--block", pane], 3_000);
      return out === undefined ? undefined : rexPaneKind(out);
    },
    close: async (mux, bin, pane) => void (await run(binOf(mux, bin), mux === "rex" ? ["block", "close", pane] : ["kill-pane", "-t", pane], 5_000)),
    layout: async (mux, bin, pane) => (mux === "tmux" ? (await run(binOf(mux, bin), ["display-message", "-p", "-t", pane, "#{window_layout}"], 5_000))?.trim() || undefined : undefined),
    restore: async (mux, bin, pane, layout) => void (mux === "tmux" ? await run(binOf(mux, bin), ["select-layout", "-t", pane, layout], 5_000) : undefined),
  };
}

/**
 * Run `body` with the window guard on, when the launcher gave this pane a window (`own`) and the person hasn't turned
 * it off; the guard stops and the record goes when `body` ends, however it ends. A pane closed while its selector is
 * up ends on SIGHUP or SIGTERM with no `finally` (found live: the record stayed), so the record goes then too, and the
 * signal then does what it would have done: ends the process, or, while an agent runs, reaches the agent pane's own
 * handler, which passes it on to the agent.
 */
export async function withWindowGuard<T>(
  own: string | undefined,
  o: { settingsFile?: string; enabled: boolean; env: NodeJS.ProcessEnv; start?: typeof startWindowGuard; deps?: GuardDeps; reraise?: (sig: NodeJS.Signals) => void },
  body: () => Promise<T>,
): Promise<T> {
  const stop = own && o.enabled ? (o.start ?? startWindowGuard)({ record: () => liveRecord(own, o.settingsFile), env: o.env, deps: o.deps ?? realGuardDeps(o.env) }) : undefined;
  const sigs = ["SIGHUP", "SIGTERM"] as const;
  const onSignal = (sig: NodeJS.Signals) => {
    if (own) removeWindowRecord(own, o.settingsFile);
    if (process.listenerCount(sig) === 1) {
      // only ours: the default, as if nobody had listened
      for (const s of sigs) process.off(s, onSignal);
      (o.reraise ?? ((s) => process.kill(process.pid, s)))(sig);
    }
  };
  if (own) for (const s of sigs) process.on(s, onSignal);
  try {
    return await body();
  } finally {
    for (const s of sigs) process.off(s, onSignal);
    stop?.();
    if (own) removeWindowRecord(own, o.settingsFile);
  }
}

/**
 * Keep the agent pane's window the game's for as long as this process runs: a sweep at once and then every `everyMs`.
 * The record is read each time (the launcher writes it once the layout is done). Returns a stop function.
 */
export function startWindowGuard(opts: { record: () => WindowRecord | undefined; env: NodeJS.ProcessEnv; deps: GuardDeps; everyMs?: number; onClosed?: (b: WindowBlock) => void }): () => void {
  let busy = false;
  let stopped = false;
  const mem: GuardMemory = {};
  const tick = async () => {
    if (busy || stopped) return;
    busy = true;
    try {
      const rec = opts.record();
      for (const b of await sweepWindow(rec, rec ? ownPaneId(rec.mux, opts.env) : undefined, opts.deps, mem)) opts.onClosed?.(b);
    } catch {
      // a sweep that fails is tried again on the next tick
    } finally {
      busy = false;
    }
  };
  void tick();
  const timer = setInterval(() => void tick(), opts.everyMs ?? 1_500);
  timer.unref?.();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
