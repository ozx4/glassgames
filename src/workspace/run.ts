// `ggd workspace open`: the launcher. Onboarding (a floating Rex popup with the layout chooser) the first time,
// then the layout in Rex: beside you (half) or in its own tab (full). Outside Rex, in a terminal (a new computer's,
// or the window an installer opens), the studio itself opens in that terminal; with no terminal, the commands print.
//
//   ggd workspace open [--agent X] [--start] [--reset] [--setup] [--reopen] [--config FILE]
//   ggd workspace agent-pane [--config FILE]   the program in the agent pane
//   ggd workspace setup                        the layout chooser
//     --agent X   preselect an agent in the agent pane (claude, codex, gemini, opencode, antigravity, hermes, none)
//     --start     start the agent at once (the --agent one, else the saved default)
//     --reset     forget the saved default agent
//     --setup     choose the layout and window mode again
//     --reopen    close what the workspace opened and build it again with the current settings
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { gitBin } from "../save.ts";
import { defaultConfig, HUB_ROOT, selfArgv } from "../self.ts";
import { findSpec } from "./agents.ts";
import { newWindowId, recordBlocks, saveWindowRecord } from "./guard.ts";
import { buildLayout, manualCommands, q, type BuildOpts, type Built, type RexExec } from "./layout.ts";
import { paneArgv } from "./layouts.ts";
import { clearState, forgetDefault, loadSettings, loadState, parseRemote, saveSettings, saveState, settingsPath, type Settings } from "./saved.ts";
import { gameSettingsPath } from "../games.ts";
import { runSetup } from "./setup.ts";


export interface ProjectInfo {
  name: string;
  repo: string;
  configFile?: string;
}

/** The project's name and game repo from hub.json (project.repo, else the first source's repo); tolerant of a missing file. */
export function projectInfo(configArg: string | undefined, loader: (file: string) => { name: string; project?: { name: string; repo?: string }; sources: { repo: string }[] }): ProjectInfo {
  const file = path.resolve(configArg ?? defaultConfig());
  try {
    if (fs.existsSync(file)) {
      const cfg = loader(file);
      const repo = cfg.project?.repo ?? cfg.sources[0]?.repo;
      return { name: cfg.project?.name ?? cfg.name, repo: repo ?? process.cwd(), configFile: file };
    }
  } catch (e) {
    if (configArg) throw e;
  }
  return { name: "GlassGames Studio", repo: process.cwd() };
}

const rexReal: RexExec = (args) => execFileSync(process.env.REX_BIN ?? "rex", args, { encoding: "utf8", timeout: 15_000, stdio: ["ignore", "pipe", "pipe"] });
const sleepReal = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const readOf = (file: string) => () => {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return "";
  }
};

export interface WorkspaceDeps {
  rex?: RexExec;
  env?: NodeJS.ProcessEnv;
  settingsFile?: string;
  /** The chooser run inline (no Rex). Defaults to the terminal one. */
  setup?: () => Promise<unknown>;
  sleep?: (ms: number) => Promise<void>;
  /** The settings file's content, to see the popup saved (it changes on every save). */
  read?: () => string;
  out?: (line: string) => void;
  maxWaitMs?: number;
  /** The folder the command ran in, and whether a folder is a git checkout (remote mode). */
  cwd?: string;
  isGit?: (dir: string) => boolean;
  /** Whether this is a terminal a person is at (stdin and stdout both); the studio can run here only then. */
  tty?: boolean;
  /** Run a command in this terminal and wait for it; its exit code. */
  runHere?: (argv: string[], cwd: string) => number;
  platform?: NodeJS.Platform;
  /** The id a window of its own is recorded under (src/workspace/guard.ts). */
  newId?: () => string;
}

/** One argument as PowerShell reads it: bare when it is safe, else single-quoted (a quote inside doubled). */
const psq = (a: string): string => (/^[A-Za-z0-9_@%+=:,./\\-]+$/.test(a) ? a : `'${a.replace(/'/g, "''")}'`);

const runHereReal = (argv: string[], cwd: string): number => {
  const r = spawnSync(argv[0], argv.slice(1), { stdio: "inherit", cwd });
  if ((r.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT" && argv[0] === "ssh")
    throw new Error("The shared studio is reached with ssh, and this computer has none: on Windows add OpenSSH Client (Settings, System, Optional features); on Linux install openssh-client.");
  if (r.error) throw new Error(`couldn't start ${argv[0]}: ${r.error.message}`);
  return r.status ?? 1;
};

/**
 * Show the chooser in a floating layer over the current window and wait for it to save. Returns whether it saved.
 * The popup runs `workspace setup`; we poll the settings file (and whether the popup is still there).
 */
export async function onboard(rex: RexExec, o: { block: string; hubDir: string; config?: string; read: () => string; sleep: (ms: number) => Promise<void>; maxWaitMs?: number; cli?: string; node?: string; settingsFile?: string }): Promise<boolean> {
  const before = o.read();
  const command = [...(o.settingsFile ? ["env", `GLASSGAMES_SETTINGS=${o.settingsFile}`] : []), ...selfArgv(["workspace", "setup", ...(o.config ? ["--config", o.config] : [])], o)];
  const made = JSON.parse(
    rex(["api", "call", "-s", o.block, "session.new_layer", JSON.stringify({ bounds: [0.08, 0.08, 0.84, 0.84], focus: true, layout: { block: { flavor: "com.superlogical.terminal.shell", label: "workspace setup", options: { command, cwd: o.hubDir } } } })]),
  ) as { layer_id?: string; block_ids?: string[] };
  const popup = made.block_ids?.[0];
  let saved = false;
  try {
    for (let waited = 0; waited <= (o.maxWaitMs ?? 600_000); waited += 300) {
      if (o.read() !== before) {
        saved = true;
        break;
      }
      if (popup) {
        let alive = false;
        for (let tries = 0; tries < 3 && !alive; tries++) {
          try {
            rex(["block", "inspect", popup]);
            alive = true;
          } catch {
            if (tries < 2) await o.sleep(200); // a slow answer isn't a closed popup
          }
        }
        if (!alive) break; // gone without saving
      }
      await o.sleep(300);
    }
  } finally {
    if (made.layer_id) {
      try {
        rex(["api", "call", "-s", o.block, "session.close_layer", JSON.stringify({ layer_id: made.layer_id })]);
      } catch {
        // already closed when its program exited
      }
    }
  }
  return saved || o.read() !== before;
}

/**
 * Close the panes a previous run opened, one by one (never the whole window, which may hold panes the person added;
 * Rex closes a window itself when its last pane goes). `keep` is left open: it's the pane we are running in.
 */
export function closeOpened(rex: RexExec, state: { window?: string; blocks: string[] }, keep?: string): string[] {
  const closed: string[] = [];
  for (const b of state.blocks) {
    if (b === keep) continue;
    try {
      rex(["block", "close", b]);
      closed.push(b);
    } catch {
      // already gone
    }
  }
  return closed;
}

/** Is `dir` inside a git checkout? Asked of the git ggd carries when it has one (the Windows installer's): a new PC may
 * have no other, and the window the installer opens for "Open when installed" may not have git on its PATH yet. */
export const isGitCheckout = (dir: string): boolean => {
  try {
    // "true" only inside a work tree: a .git folder or a bare repo answers "false".
    return execFileSync(gitBin(), ["-C", dir, "rev-parse", "--is-inside-work-tree"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 }).trim() === "true";
  } catch {
    return false;
  }
};

/** Remote mode's game folder: --repo, else the saved one, else the folder the command ran in. It has to be a git checkout. */
export function resolveRepo(o: { repo?: string; saved?: string; cwd: string; isGit?: (dir: string) => boolean }): string {
  const dir = path.resolve(o.cwd, o.repo ?? o.saved ?? ".");
  if (!(o.isGit ?? isGitCheckout)(dir)) throw new Error(`${dir} isn't a git checkout. Run this from your clone of the game, or pass --repo PATH.`);
  return dir;
}

export async function runWorkspace(opt: { agent?: string; start?: boolean; reset?: boolean; setup?: boolean; reopen?: boolean; remote?: string; local?: boolean; repo?: string; game?: string }, info: ProjectInfo, deps: WorkspaceDeps = {}): Promise<number> {
  const out = deps.out ?? ((l: string) => console.log(l));
  const env = deps.env ?? process.env;
  const file = deps.settingsFile ?? settingsPath();
  const rex = deps.rex ?? rexReal;
  if (opt.reset) {
    out(forgetDefault(file) ? "Forgot the saved default agent." : "There was no saved default.");
    return 0;
  }
  if (opt.agent && !findSpec(opt.agent)) throw new Error(`Unknown agent "${opt.agent}".`);
  if (opt.remote !== undefined && opt.local) throw new Error("Use --remote or --local, not both.");
  // Remote mode: the studio panes show the shared studio over SSH; the agent works in the co-dev's own clone.
  const saved0 = loadSettings(file);
  const remote = opt.local ? undefined : opt.remote !== undefined ? parseRemote(opt.remote) : saved0.remote;
  if (opt.local && saved0.remote !== undefined) {
    saveSettings({ remote: undefined }, file);
    out("Back to the local studio.");
  }
  let repo: string | undefined;
  if (remote !== undefined) {
    repo = resolveRepo({ repo: opt.repo, saved: saved0.repo, cwd: deps.cwd ?? process.cwd(), isGit: deps.isGit });
    const keep: Settings = { remote, ...(opt.repo !== undefined ? { repo } : {}) };
    if (saved0.remote !== remote || (opt.repo !== undefined && saved0.repo !== repo)) saveSettings(keep, file);
    info = { name: info.name, repo };
  }
  const block = env.REX_BLOCK;
  let inRex = false;
  if (block) {
    try {
      rex(["whoami", "--json"]);
      inRex = true;
    } catch {
      inRex = false;
    }
  }
  // No Rex to lay panes out in, but a person at a terminal: open the studio right here (the shared one over ssh in
  // remote mode), rather than leave them a list of commands. The layout chooser waits for a terminal Rex runs.
  if (!inRex && !opt.setup && (deps.tty ?? (process.stdin.isTTY === true && process.stdout.isTTY === true))) {
    const where = { ...(info.configFile && remote === undefined ? { config: info.configFile } : {}), ...(remote !== undefined ? { remote } : {}), ...(opt.game ? { game: opt.game } : {}) };
    const agentArgs = [...(opt.agent ? ["--agent", opt.agent] : []), ...(opt.start ? ["--start"] : []), ...(remote !== undefined ? ["--repo", repo!] : [])];
    // The agent pane's command stays above the studio (which draws on the alternate screen), for a second terminal:
    // in PowerShell's words on Windows, where `cd X && 'Y'` doesn't run.
    const agent = paneArgv({ label: "agent", kind: "agent" }, { ...where, agentArgs });
    out(`Your coding agent, in another terminal: ${(deps.platform ?? process.platform) === "win32" ? `Set-Location ${psq(HUB_ROOT)}; & ${agent.map(psq).join(" ")}` : `cd ${q(HUB_ROOT)} && ${agent.map(q).join(" ")}`}`);
    out(`Opening the studio${remote !== undefined ? ` at ${remote}` : ""} in this terminal (in Rex, your workspace lays the agent out beside it).`);
    return (deps.runHere ?? runHereReal)(paneArgv({ label: "studio", kind: "studio" }, where), HUB_ROOT);
  }
  // A game's own settings (layout, window) over the workspace's.
  const gameFile = opt.game ? gameSettingsPath(opt.game, file) : undefined;
  const effective = (): Settings => (gameFile ? { ...loadSettings(file), ...loadSettings(gameFile) } : loadSettings(file));
  let settings: Settings = effective();
  if (opt.setup || !settings.layout) {
    let saved = false;
    if (inRex && block) {
      try {
        saved = await onboard(rex, { block, hubDir: HUB_ROOT, config: info.configFile, settingsFile: file, read: deps.read ?? readOf(file), sleep: deps.sleep ?? sleepReal, maxWaitMs: deps.maxWaitMs });
      } catch {
        saved = (await (deps.setup ?? (() => runSetup(file)))()) !== undefined; // no popup possible: ask here
      }
    } else saved = (await (deps.setup ?? (() => runSetup(file)))()) !== undefined;
    settings = effective();
    if (!saved || !settings.layout) return 0;
  }
  const layout = settings.layout!;
  const mode = settings.window === "full" || !inRex ? "full" : (settings.window ?? "half");
  const o: BuildOpts = { project: info.name, hubDir: HUB_ROOT, ...(info.configFile ? { config: info.configFile } : {}), agentArgs: [...(opt.agent ? ["--agent", opt.agent] : []), ...(opt.start ? ["--start"] : []), ...(remote !== undefined ? ["--repo", repo!] : [])], ...(remote !== undefined ? { remote } : {}), ...(opt.game ? { game: opt.game } : {}), mode, anchor: block };
  // A window of its own is the game's: the agent pane closes panes other tools open in it (src/workspace/guard.ts).
  // Beside the person's own pane (half), the window is theirs and gets no record.
  const own = inRex && mode === "full" ? (deps.newId ?? newWindowId)() : undefined;
  if (own) o.agentArgs = [...(o.agentArgs ?? []), "--own-window", own];
  if (!inRex) {
    out("Rex isn't running this terminal (no REX_BLOCK, or no rex command), so nothing was opened. Run these, one per terminal:");
    for (const l of manualCommands(layout, o)) out(l);
    return 0;
  }
  const old = opt.reopen ? loadState(file) : undefined;
  const alive = (b: string) => {
    try {
      rex(["block", "inspect", b]);
      return true;
    } catch {
      return false;
    }
  };
  // Beside the pane we're running in, unless that pane is one about to close: then the person's own pane, if it's still there.
  if (old && mode === "half" && block && old.blocks.includes(block) && old.origin && alive(old.origin)) o.anchor = old.origin;
  let partial: Built | undefined;
  let built: Built;
  try {
    built = buildLayout(rex, layout, o, (so_far) => (partial = so_far));
  } catch (e) {
    // keep a record of everything opened so far (and what was there before), so --reopen can close it all
    const blocks = [...new Set([...(old?.blocks ?? []), ...(partial?.blocks ?? [])])];
    saveState({ ...(partial?.window ? { window: partial.window } : old?.window ? { window: old.window } : {}), blocks, ...(partial?.origin ?? old?.origin ? { origin: (partial?.origin ?? old?.origin)! } : {}) }, file);
    throw e;
  }
  out(`Opened the ${layout} workspace ${mode === "half" ? "beside you" : "in its own window"}${remote ? `, showing the shared studio at ${remote}` : ""}.`);
  if (own) {
    try {
      saveWindowRecord(own, { mux: "rex", ...(process.env.REX_BIN && path.isAbsolute(process.env.REX_BIN) ? { bin: process.env.REX_BIN } : {}), blocks: recordBlocks(built.blocks, built.panes.agent) }, file);
    } catch {
      // the window stays open, unguarded
    }
  }
  if (old) {
    const closed = closeOpened(rex, old, block);
    out(`Closed ${closed.length} earlier pane${closed.length === 1 ? "" : "s"}.`);
  } else if (opt.reopen) out("There was nothing earlier to close.");
  saveState({ ...(built.window ? { window: built.window } : {}), blocks: built.blocks, ...(built.origin ? { origin: built.origin } : {}) }, file); // only now: the old panes are closed
  if (old && block && old.blocks.includes(block)) {
    try {
      rex(["block", "close", block]); // our own pane goes last; the new layout is already up
    } catch {
      // already gone
    }
  }
  return 0;
}

export { clearState };
