// The agent pane: the program in the workspace's "agent" pane. A selector (emblem, numbered agents, checkboxes),
// then the chosen agent runs in this same pane; when it exits the selector comes back.
// The state machine and the render are pure; the runtime at the bottom drives a real terminal.
import { spawn } from "node:child_process";
import { needsStandUp, STAND_UP_PROMPT } from "../stage.ts";
import { choices, findSpec, hubMcpConfig, onPath, resolveLaunch, type Choice } from "./agents.ts";
import { DEP_IDS, DEPS, installDep, realDepsEnv, type DepId } from "../deps.ts";
import { selfArgv } from "../self.ts";
import { bold, cleanText, COLORS, dim, paint, phaseAt, promptMark, titleLine, visibleWidth } from "./emblem.ts";
import { withWindowGuard } from "./guard.ts";
import { loadSettings, saveSettings, type Settings } from "./saved.ts";
import { stripSupervision } from "../studio/switch.ts";
import { fitBox, loadMark, MarkDisplay, probeImages, type Region } from "./mark.ts";
import { effectiveBypass, fit, initial, parseKeys, press, result, type Key, type SelState } from "./select.ts";

export interface PaneState {
  sel: SelState;
  phase: "select" | "running";
}
export type PaneAction = { kind: "run"; agent: string; bypass: boolean; makeDefault: boolean } | { kind: "install"; agent: string } | { kind: "close" };

/** The settings an agent-opened pane reads: the saved default agent and bypass don't count, so nothing starts by itself. */
export const withoutAutoStart = (s: Settings): Settings => ({ ...s, default: false, bypass: false });

/**
 * The first state, and (when the saved default is on and installed) the agent to start right away.
 * Bypass is only ever pre-ticked, or used to start, for the saved default agent while the default is on.
 */
export function paneInit(list: Choice[], saved: Settings, o: { agent?: string; start?: boolean } = {}): { state: PaneState; action?: PaneAction } {
  const wanted = (o.agent ? findSpec(o.agent)?.name : undefined) ?? saved.agent;
  const bypass = saved.default === true && saved.bypass === true && wanted === saved.agent;
  const sel = initial(list, { agent: wanted, bypass, makeDefault: saved.default === true });
  const state: PaneState = { sel, phase: "select" };
  const auto = (saved.default === true || o.start === true) && wanted !== undefined && list.some((c) => c.spec.name === wanted && c.installed);
  if (!auto) return { state };
  return { state: { sel, phase: "running" }, action: { kind: "run", agent: result(sel).agent, bypass: result(sel).bypass, makeDefault: sel.makeDefault } };
}

export function paneKey(s: PaneState, k: Key): { state: PaneState; action?: PaneAction } {
  if (s.phase !== "select") return { state: s };
  const sel = press(s.sel, k);
  if (sel.done === "quit") return { state: { sel: { ...sel, done: undefined }, phase: "select" }, action: { kind: "close" } };
  if (sel.done === "install") return { state: { sel: { ...sel, done: undefined }, phase: "select" }, action: { kind: "install", agent: result(sel).agent } };
  if (sel.done === "confirm") {
    const r = result(sel);
    return { state: { sel: { ...sel, done: undefined }, phase: "running" }, action: { kind: "run", agent: r.agent, bypass: r.bypass, makeDefault: r.makeDefault } };
  }
  return { state: { sel, phase: "select" } };
}

/** The agent exited (or failed to start): back to the selector, with the amber notice. */
export function paneEnded(s: PaneState, label: string, how = "ended"): PaneState {
  return { phase: "select", sel: { ...s.sel, done: undefined, message: `${cleanText(label)} ${how}. Choose again, or q to close this pane.` } };
}

/** What to save when an agent starts: the default when ticked, else switch an old default off. */
export function settingsOnRun(a: Extract<PaneAction, { kind: "run" }>, prev: Settings): Settings | undefined {
  if (a.makeDefault) return { agent: a.agent, bypass: a.bypass, default: true };
  return prev.default || prev.bypass ? { default: false, bypass: false } : undefined;
}

export const noteFor = (c: Choice, hub = false, standUp = false): string =>
  !c.installed
    ? `not installed (no ${cleanText(c.spec.bin)} on PATH): press i to install it`
    : c.spec.name === "none"
      ? "a plain shell in the game folder"
      : standUp
        ? c.spec.takesPrompt
          ? `starts on the game's brief${c.spec.hubTools && hub ? ", with the hub's tools" : ""}`
          : "ask it to read AGENTS.md: it has the game's brief"
        : c.spec.hubTools && hub
          ? "gets the hub's tools for this session"
          : "works in the game's folder";

/** The key line. */
export const keyLine = (n: number) => `↑↓ choose · ↵ start · 1-${n} pick · b bypass · d default · i install · q close this pane`;

/** The selector screen: `h` lines, each at most `w` visible columns. */
type PaneScreenOpts = { w: number; h: number; phase: number; project: string; hubTools?: boolean; standUp?: boolean; img?: { cellW: number; cellH: number } };
export const paneScreen = (s: PaneState, o: PaneScreenOpts): string[] => paneLayout(s, o).lines;

/** The screen, and (when the terminal draws images) the block of blank cells reserved for the real mark. */
export function paneLayout(s: PaneState, o: PaneScreenOpts): { lines: string[]; image?: Region } {
  const { w, h } = o;
  const m = 2;
  const sel = s.sel;
  const body: string[] = [];
  const name = fit(cleanText(o.project), Math.max(1, w - m));
  // Laid out as GlassMenace's and TerminalSOC's selectors are: the list between two rules, then the switches by key.
  const rule = dim("─".repeat(Math.max(1, Math.min(w - m - 1, 76))));
  body.push(bold(name), fit(o.standUp ? "A new game: choose who builds it with you." : "Choose who works on the game with you.", w - m), rule);
  const labelW = Math.min(16, Math.max(...sel.choices.map((c) => [...c.spec.label].length)));
  sel.choices.forEach((c, i) => {
    const on = i === sel.index;
    const label = [...cleanText(c.spec.label)].slice(0, labelW).join("").padEnd(labelW);
    const head = `${on ? "▸" : " "} ${i + 1}  ${label}  `;
    const room = Math.max(0, w - m - head.length);
    const note = fit(noteFor(c, o.hubTools === true, o.standUp === true), room);
    const head2 = on ? bold(paint(COLORS.mint, head)) : c.installed ? head : dim(head);
    body.push(head2 + dim(note));
  });
  body.push(rule);
  const cur = sel.choices[sel.index].spec;
  const can = cur.bypassLabel;
  const box = (on: boolean) => (on ? "[x]" : "[ ]");
  const bl = fit(`  b  ${box(effectiveBypass(sel))} Enable bypass permissions mode${can ? `  (${cleanText(can)})` : `  (${cleanText(cur.label)} has none)`}`, w - m);
  // The default starts by itself whenever this pane opens; the list comes back when it exits, to change it.
  const dl = fit(`  d  ${box(sel.makeDefault)} Make ${cleanText(cur.label)} my default${sel.makeDefault ? "  (starts by itself next time)" : ""}`, w - m);
  body.push(can ? bl : dim(bl), sel.makeDefault ? paint(COLORS.mint, dl) : dl, "");
  body.push(dim(fit(keyLine(sel.choices.length), w - m)));
  if (sel.message) body.push(paint(COLORS.amber, fit(cleanText(sel.message), w - m)));

  let head: string[];
  let image: Region | undefined;
  const imgRows = o.img ? Math.min(12, h - body.length - 2) : 0;
  if (o.img && imgRows >= 8 && w >= m + 24) {
    const mk = loadMark();
    const box = fitBox(mk.w, mk.h, imgRows, o.img.cellW, o.img.cellH);
    image = { x: m, y: 0, cols: box.cols, rows: imgRows };
    const mid = Math.floor(imgRows / 2) - 1;
    const room = Math.max(0, w - m - box.cols - 3);
    const side = [titleLine(cleanText(o.project).toUpperCase(), o.phase, room), titleLine("STUDIO", o.phase, room), "", dim("agent workspace")];
    head = Array.from({ length: imgRows }, (_, r) => (r >= mid && r - mid < side.length ? " ".repeat(box.cols + 3) + side[r - mid] : "")).concat("");
  } else if (w >= m + 12 && h >= 6 + body.length) {
    // No image here: the title alone, in its own lettering (no pixel copy of the hat).
    const room = Math.max(0, w - m - 1);
    head = ["", titleLine(cleanText(o.project).toUpperCase(), o.phase, room), titleLine("STUDIO", o.phase, room), "", dim("agent workspace"), ""];
  } else if (h >= 3 + body.length) head = [`${promptMark()}  ${dim("agent workspace")}`, ""];
  else head = [];
  const lines = [...head, ...body].map((l, i) => (i < head.length && image ? (l ? " ".repeat(m) + l : "") : visibleWidth(l) === 0 ? "" : " ".repeat(m) + l)).slice(0, h);
  return { lines, ...(image ? { image } : {}) };
}

// ---------- the runtime ----------

/**
 * What to write after an agent exits or crashes, so the selector (and the shell after it) isn't left in the agent's
 * terminal modes: pop any Kitty keyboard flags, mouse and focus reporting, bracketed paste, application cursor keys,
 * show the cursor, delete every Kitty image, and leave the alternate screen.
 */
export const TERMINAL_RESET = `${"\x1b[<u".repeat(8)}\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?1004l\x1b[?2004l\x1b[?1l\x1b[?25h\x1b_Ga=d,d=A,q=2\x1b\\\x1b[0m\x1b[?1049l`;

export interface PaneDeps {
  repo: string;
  project: string;
  settingsFile?: string;
  has?: (cmd: string) => boolean;
  agent?: string;
  start?: boolean;
  /** hub.json, when there is one: Claude Code is started with the hub's MCP tools. */
  config?: string;
  cli?: string;
  /** The id of the window the launcher laid out for this pane (--own-window): the pane keeps it the game's. */
  ownWindow?: string;
  /** The file the default agent is read from and saved to (a game's own, src/games.ts); settingsFile when left out. */
  agentFile?: string;
  /** The game the pane works on (its id): the hub tools it starts the agent with are that game's. */
  game?: string;
  /** Open on the selector whatever is saved: the saved default (and its bypass) doesn't start, and nothing saved is changed (an agent opened the workspace). */
  noAutoStart?: boolean;
}

function selectLoop(initialState: PaneState, project: string, caps: Awaited<ReturnType<typeof probeImages>>, hubTools: boolean, standUp: boolean): Promise<{ state: PaneState; action: PaneAction }> {
  return new Promise((resolve) => {
    const { stdin, stdout } = process;
    let s = initialState;
    const t0 = Date.now();
    const display = caps ? new MarkDisplay((x) => stdout.write(x), { w: caps.cellW, h: caps.cellH }) : undefined;
    const draw = () => {
      const ms = Date.now() - t0;
      const r = paneLayout(s, { w: stdout.columns || 80, h: stdout.rows || 24, phase: phaseAt(ms), project, hubTools, standUp, ...(caps ? { img: { cellW: caps.cellW, cellH: caps.cellH } } : {}) });
      stdout.write("\x1b[H" + r.lines.map((l) => `${l}\x1b[K`).join("\n") + "\x1b[J");
      display?.update(r.image, ms);
    };
    const stop = () => {
      clearInterval(timer);
      stdin.off("data", onData);
      stdout.off("resize", draw);
      stdin.setRawMode(false);
      stdin.pause();
      display?.clear();
      stdout.write("\x1b[?25h\x1b[?1049l");
    };
    const onData = (buf: Buffer) => {
      for (const k of parseKeys(buf.toString("utf8"))) {
        const r = paneKey(s, k);
        s = r.state;
        if (r.action) {
          stop();
          return resolve({ state: s, action: r.action });
        }
      }
      draw();
    };
    stdin.setRawMode(true);
    stdin.resume();
    stdout.write("\x1b[?1049h\x1b[?25l\x1b[2J");
    stdin.on("data", onData);
    stdout.on("resize", draw);
    const timer = setInterval(draw, 70);
    draw();
  });
}

/** Run a command in this pane (inherited stdio). SIGTERM and SIGHUP go on to the child, so closing the pane doesn't orphan it. */
export function runCommand(argv: string[], o: { cwd: string; env?: Record<string, string> }): Promise<"ended" | "could not start" | "terminated"> {
  return new Promise((resolve) => {
    let hit = false;
    const keep = () => {};
    const handlers = (["SIGTERM", "SIGHUP"] as const).map((sig) => {
      const h = () => {
        hit = true;
        c.kill(sig);
      };
      process.on(sig, h);
      return [sig, h] as const;
    });
    process.on("SIGINT", keep);
    const done = (how: "ended" | "could not start" | "terminated") => {
      process.off("SIGINT", keep);
      for (const [sig, h] of handlers) process.off(sig, h);
      resolve(hit ? "terminated" : how);
    };
    const c = spawn(argv[0], argv.slice(1), { cwd: o.cwd, stdio: "inherit", env: { ...stripSupervision(process.env), ...o.env } });
    c.on("error", () => done("could not start"));
    c.on("exit", () => done("ended"));
  });
}

/**
 * `i` on an agent that isn't installed: what installing it will do is shown, a yes is asked for (this is the person's own
 * click; nothing here installs by itself), then the vendor's installer or the pinned download runs, in this terminal.
 */
export async function installAgent(agent: string, o: { ask: (q: string) => Promise<string>; out: (l: string) => void; install?: typeof installDep } = { ask: askLine, out: (l) => console.log(l) }): Promise<string> {
  const spec = findSpec(agent);
  const id = spec ? (DEP_IDS.find((i) => DEPS[i].bin === spec.bin) as DepId | undefined) : undefined;
  if (!spec || !id) return `Nothing to install for ${agent}.`;
  const e = { ...realDepsEnv(o.out) };
  const plan = DEPS[id].plan({ platform: e.platform, arch: e.arch });
  o.out(`\n${DEPS[id].name}: ${plan.summary}.`);
  if (plan.kind === "manual") return `${spec.label}: ${plan.summary}: ${plan.url}`;
  const yes = /^y(es)?$/i.test((await o.ask("Go ahead? [y/N] ")).trim());
  const r = await (o.install ?? installDep)(id, e, { consent: yes });
  return r.message;
}

const askLine = async (q: string): Promise<string> => {
  const rl = (await import("node:readline/promises")).createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await rl.question(q);
  } finally {
    rl.close();
  }
};

export async function runAgentPane(d: PaneDeps): Promise<number> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("The agent pane needs a terminal.");
  const list = choices(d.has ?? onPath);
  const agentFile = d.agentFile ?? d.settingsFile;
  const first = paneInit(list, d.noAutoStart ? withoutAutoStart(loadSettings(agentFile)) : loadSettings(agentFile), { agent: d.agent, start: d.start });
  const [mcpNode, mcpCli] = selfArgv([], { cli: d.cli });
  const mcp = d.config ? hubMcpConfig(mcpNode, mcpCli, d.config, d.game) : undefined;
  process.stdin.setRawMode(true);
  process.stdin.resume();
  const caps = await probeImages();
  process.stdin.setRawMode(false);
  process.stdin.pause();
  let state = first.state;
  let action: PaneAction | undefined = first.action;
  // Other tools' panes (a sidecar a session-start hook opens) are closed in this window while the pane runs.
  return withWindowGuard(d.ownWindow, { settingsFile: d.settingsFile, enabled: loadSettings(d.settingsFile).ownWindows !== false, env: process.env }, async () => {
    for (;;) {
      if (!action) ({ state, action } = await selectLoop(state, d.project, caps, mcp !== undefined, needsStandUp(d.repo)));
      if (action.kind === "close") {
        process.stdout.write(TERMINAL_RESET);
        return 0;
      }
      if (action.kind === "install") {
        process.stdout.write(TERMINAL_RESET + "\x1b[2J\x1b[H");
        const message = await installAgent(action.agent);
        console.log(`\n${message}`);
        await askLine("Press Enter to go back to the list. ");
        const fresh = choices(d.has ?? onPath);
        state = { phase: "select", sel: { ...state.sel, choices: fresh, done: undefined, message } };
        action = undefined;
        continue;
      }
      const spec = findSpec(action.agent)!;
      const save = settingsOnRun(action, loadSettings(agentFile));
      if (save && !d.noAutoStart) saveSettings(save, agentFile);
      process.stdout.write("\x1b[2J\x1b[H");
      // A new game nobody has stood up yet: the agent starts on its brief (AGENTS.md), each time until it is stood up.
      const l = spec.launch(action.bypass, mcp, needsStandUp(d.repo) ? STAND_UP_PROMPT : undefined);
      const rl = resolveLaunch(l);
      const how = await runCommand(rl.argv, { cwd: d.repo, ...(rl.env ? { env: rl.env } : {}) });
      process.stdout.write(TERMINAL_RESET);
      if (how === "terminated") return 0;
      state = paneEnded(state, spec.label, how);
      action = undefined;
    }
  });
}
