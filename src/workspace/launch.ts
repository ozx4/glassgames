// Opening the workspace in the person's own terminal app from outside any terminal (the Mac app, once setup is done):
// Rex, else cmux, else tmux shown in a Terminal window, each laid out as the workspace's layout (the agent beside the
// studio). It says which it used, or none, and the caller then opens its own windows (owner, 2026-12-13: "auto-popup
// in Rex if a user has Rex, cmux, tmux").
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { newWindowId, recordBlocks, saveWindowRecord, type WindowRecord } from "./guard.ts";
import { buildLayout, q, type BuildOpts } from "./layout.ts";
import { firstLeaf, LAYOUTS, leaves, paneArgv, type Node, type PaneSpec } from "./layouts.ts";
import type { LayoutName } from "./saved.ts";

export type TerminalApp = "rex" | "cmux" | "tmux";
/** In the order they are tried. */
export const TERMINAL_APPS: readonly TerminalApp[] = ["rex", "cmux", "tmux"];
export const TERMINAL_NAMES: Record<TerminalApp, string> = { rex: "Rex", cmux: "cmux", tmux: "tmux" };

const REX_APP = "com.superlogical.rex";
const CMUX_APP = "com.cmuxterm.app";

export interface LaunchDeps {
  /** Runs a program; `ok` is false when it failed or isn't there. */
  exec: (cmd: string, args: string[], timeoutMs?: number) => { ok: boolean; out: string; err: string };
  /** A program on PATH, else in one of the folders in `also`. */
  which: (cmd: string, also?: string[]) => string | undefined;
  exists: (p: string) => boolean;
  sleep: (ms: number) => Promise<void>;
  writeScript: (file: string, text: string) => void;
  home: string;
  platform: NodeJS.Platform;
  /** The person's login shell, which gives a tmux pane their own PATH (claude, git, gh). */
  shell: string;
  /** A fresh id for the window's record, and writing it (src/workspace/guard.ts). */
  newId: () => string;
  saveRecord: (id: string, rec: WindowRecord) => void;
}

export interface LaunchOpts {
  /** The game's name: the session's or workspace's name. */
  name: string;
  /** The game's folder: every pane starts in it. */
  dir: string;
  layout: LayoutName;
  config?: string;
  agentArgs?: string[];
  remote?: string;
  /** The game (its id) the panes open on, when the studio holds several. */
  game?: string;
  /** Only this one (ggd workspace launch --terminal). */
  only?: TerminalApp;
  /** Lay it out without showing it (no app brought forward, no Terminal window). */
  quiet?: boolean;
}

export interface Launched {
  opened?: TerminalApp;
  /** Why an app that is here wasn't used, for each one tried. */
  notes: string[];
}

export async function launchWorkspace(o: LaunchOpts, d: LaunchDeps): Promise<Launched> {
  const notes: string[] = [];
  // The agent pane keeps a Rex or tmux window the game's (src/workspace/guard.ts): it is told its window's id, and
  // the panes laid out are written under that id once they are all open.
  const id = d.newId();
  const guarded: LaunchOpts = { ...o, agentArgs: [...(o.agentArgs ?? []), "--own-window", id] };
  for (const app of o.only ? [o.only] : TERMINAL_APPS) {
    try {
      const done = app === "rex" ? await inRex(guarded, d, id) : app === "cmux" ? await inCmux(o, d) : inTmux(guarded, d, id);
      if (done === true) return { opened: app, notes };
      if (done) notes.push(`${TERMINAL_NAMES[app]}: ${done}`);
    } catch (e) {
      notes.push(`${TERMINAL_NAMES[app]}: ${(e as Error).message.split("\n")[0]}`);
    }
  }
  return { notes };
}

/** Writing a record that fails leaves the window unguarded, never the launch undone. */
function record(d: LaunchDeps, id: string, rec: WindowRecord): void {
  try {
    d.saveRecord(id, rec);
  } catch {
    // the window opens all the same
  }
}
const agentLabel = (o: LaunchOpts): string | undefined => leaves(LAYOUTS[o.layout].tree).find((p) => p.kind === "agent")?.label;

const argvOf = (o: LaunchOpts) => (p: PaneSpec): string[] => paneArgv(p, { config: o.config, agentArgs: o.agentArgs, remote: o.remote, game: o.game });
const appInstalled = (d: LaunchDeps, name: string): boolean => ["/Applications", path.join(d.home, "Applications")].some((dir) => d.exists(path.join(dir, `${name}.app`)));
const must = (d: LaunchDeps, cmd: string, args: string[], what: string): string => {
  const r = d.exec(cmd, args, 30_000);
  if (!r.ok) throw new Error(`${what}: ${(r.err || r.out).trim().split("\n")[0] || "failed"}`);
  return r.out;
};

/** Waits up to 15 s for `up()`, opening the app first when it isn't. */
async function started(d: LaunchDeps, bundle: string, up: () => boolean): Promise<boolean> {
  if (up()) return true;
  d.exec("open", ["-g", "-b", bundle]);
  for (let i = 0; i < 30; i++) {
    await d.sleep(500);
    if (up()) return true;
  }
  return false;
}

// ---------- Rex: a session of its own, laid out by the workspace's own Rex builder, then shown in the app ----------

async function inRex(o: LaunchOpts, d: LaunchDeps, id: string): Promise<true | string | undefined> {
  const rex = d.which("rex", [path.join(d.home, "Library/Application Support/com.superlogical.rex/RexServer/Versions/Current/Rex Server.app/Contents/MacOS")]);
  if (!rex || d.platform !== "darwin" || !appInstalled(d, "Rex")) return undefined;
  let client: string | undefined;
  const look = (): boolean => {
    const r = d.exec(rex, ["client", "ls", "--json"], 10_000);
    try {
      const all = (JSON.parse(r.out) as { clients?: { client_id?: string; info?: { kind?: string }; connection_state?: string }[] }).clients ?? [];
      client = all.find((c) => c.info?.kind === "app" && c.connection_state === "connected")?.client_id;
    } catch {
      client = undefined;
    }
    return !!client;
  };
  if (!(await started(d, REX_APP, look)) || !client) return "the Rex app didn't start";
  const run = (args: string[]): string => must(d, rex, args, `rex ${args[0]}`);
  const first = firstLeaf(LAYOUTS[o.layout].tree);
  const created = JSON.parse(run(["new", o.name, "-c", o.dir, "--window", o.name, "--json", "--", ...argvOf(o)(first)])) as { session_id?: string; initial_windows?: { block_ids?: string[] }[] };
  const block = created.initial_windows?.[0]?.block_ids?.[0];
  if (!created.session_id || !block) throw new Error("rex new didn't say which session it made");
  const bo: BuildOpts = { project: o.name, hubDir: o.dir, mode: "full", opened: block, ...(o.config ? { config: o.config } : {}), ...(o.agentArgs ? { agentArgs: o.agentArgs } : {}), ...(o.remote ? { remote: o.remote } : {}), ...(o.game ? { game: o.game } : {}) };
  // Every later command names the new session: without it, rex looks for the pane in the caller's own session (found
  // live: run from inside Rex, the new session's first pane was "not found").
  const session = created.session_id;
  try {
    const built = buildLayout((args) => run(["-s", session, ...args]), o.layout, bo);
    const agent = agentLabel(o);
    record(d, id, { mux: "rex", bin: rex, blocks: recordBlocks(built.blocks, agent ? built.panes[agent] : undefined) });
  } catch (e) {
    // Half made is not made: the session goes, and the next app gets its turn.
    d.exec(rex, ["session", "kill", session], 10_000);
    throw e;
  }
  if (!o.quiet) {
    run(["-C", client, "do", "session.select", `session_id=${created.session_id}`]);
    d.exec("open", ["-b", REX_APP]);
  }
  return true;
}

// ---------- cmux: a workspace made with the layout in one call ----------

/** The layout as cmux's --layout JSON: splits with a share, and panes with the command each runs in its shell. */
export function cmuxLayout(n: Node, command: (p: PaneSpec) => string): unknown {
  if ("pane" in n) return { pane: { surfaces: [{ type: "terminal", command: command(n.pane) }] } };
  return { direction: n.split === "right" ? "horizontal" : "vertical", split: n.ratio, children: [cmuxLayout(n.a, command), cmuxLayout(n.b, command)] };
}

async function inCmux(o: LaunchOpts, d: LaunchDeps): Promise<true | string | undefined> {
  const cmux = d.which("cmux", ["/Applications/cmux.app/Contents/Resources/bin"]);
  if (!cmux || d.platform !== "darwin" || !appInstalled(d, "cmux")) return undefined;
  if (!(await started(d, CMUX_APP, () => d.exec(cmux, ["ping"], 5_000).ok))) return "the cmux app didn't start";
  const layout = cmuxLayout(LAYOUTS[o.layout].tree, (p) => argvOf(o)(p).map(q).join(" "));
  must(d, cmux, ["new-workspace", "--name", o.name, "--cwd", o.dir, "--layout", JSON.stringify(layout), "--focus", o.quiet ? "false" : "true"], "cmux new-workspace");
  if (!o.quiet) d.exec("open", ["-b", CMUX_APP]);
  return true;
}

// ---------- tmux: a session of its own, shown in a Terminal window ----------

/** tmux's session for a game: glassgames-NAME. */
export const tmuxSession = (name: string): string => `glassgames-${name.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "game"}`;

function inTmux(o: LaunchOpts, d: LaunchDeps, id: string): true | undefined {
  const tmux = d.which("tmux", ["/opt/homebrew/bin", "/usr/local/bin"]);
  // A Terminal window shows it: macOS only (elsewhere ggd open runs the studio in the person's own terminal).
  if (!tmux || d.platform !== "darwin") return undefined;
  const session = tmuxSession(o.name);
  const target = `=${session}`;
  if (!d.exec(tmux, ["has-session", "-t", target], 10_000).ok) {
    const t = (args: string[]) => must(d, tmux, args, `tmux ${args[0]}`).trim();
    // In the person's login shell, as a terminal of theirs would be: their PATH finds claude, git and gh.
    const cmd = (p: PaneSpec) => `exec ${q(d.shell)} -lc ${q(`exec ${argvOf(o)(p).map(q).join(" ")}`)}`;
    const tree = LAYOUTS[o.layout].tree;
    const panes: Record<string, string> = {};
    const realize = (n: Node, pane: string): void => {
      if ("pane" in n) {
        panes[n.pane.label] = pane;
        return;
      }
      const id = t(["split-window", "-t", pane, n.split === "right" ? "-h" : "-v", "-l", `${Math.round((1 - n.ratio) * 100)}%`, "-c", o.dir, "-P", "-F", "#{pane_id}", cmd(firstLeaf(n.b))]);
      realize(n.a, pane);
      realize(n.b, id);
    };
    realize(tree, t(["new-session", "-d", "-s", session, "-c", o.dir, "-x", "200", "-y", "50", "-P", "-F", "#{pane_id}", cmd(firstLeaf(tree))]));
    const agent = agentLabel(o);
    const lead = recordBlocks(Object.values(panes), agent ? panes[agent] : undefined);
    // The layout as laid out, for the agent pane to put back after it closes another tool's pane (tmux gives that
    // pane's room to a neighbor).
    const layout = d.exec(tmux, ["display-message", "-p", "-t", lead[0], "#{window_layout}"], 10_000);
    record(d, id, { mux: "tmux", bin: tmux, blocks: lead, ...(layout.ok && layout.out.trim() ? { layout: layout.out.trim() } : {}) });
    if (agent && panes[agent]) d.exec(tmux, ["select-pane", "-t", panes[agent]]);
  }
  if (!o.quiet) {
    // A .command file opens in Terminal (or whatever opens them here) with no permission asked.
    const file = path.join(d.home, "Library", "Caches", "dev.glassgames.setup", `${o.name.replace(/[/:]/g, "-")} (tmux).command`);
    d.writeScript(file, `#!/bin/zsh -l\nclear\nexec ${q(tmux)} attach -t ${q(target)}\n`);
    d.exec("open", [file]);
  }
  return true;
}

// ---------- the real deps ----------

export function realLaunchDeps(): LaunchDeps {
  const pathDirs = (process.env.PATH ?? "").split(":").filter(Boolean);
  return {
    exec: (cmd, args, timeoutMs = 30_000) => {
      const r = spawnSync(cmd, args, { encoding: "utf8", timeout: timeoutMs, stdio: ["ignore", "pipe", "pipe"] });
      return { ok: r.status === 0, out: r.stdout ?? "", err: r.stderr ?? (r.error ? String(r.error.message) : "") };
    },
    which: (cmd, also = []) => [...pathDirs, ...also].map((dir) => path.join(dir, cmd)).find((f) => {
      try {
        fs.accessSync(f, fs.constants.X_OK);
        return fs.statSync(f).isFile();
      } catch {
        return false;
      }
    }),
    exists: (p) => fs.existsSync(p),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    writeScript: (file, text) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text, { mode: 0o755 });
      fs.chmodSync(file, 0o755);
    },
    home: os.homedir(),
    platform: process.platform,
    shell: process.env.SHELL && path.isAbsolute(process.env.SHELL) ? process.env.SHELL : "/bin/zsh",
    newId: newWindowId,
    saveRecord: (id, rec) => saveWindowRecord(id, rec),
  };
}
