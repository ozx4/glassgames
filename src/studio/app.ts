// The studio: a game project's overview and editor browsers in a terminal pane. Fourteen tabs (Tab and Shift-Tab move
// through them), each a browser on the left, a picture or text on the right and an inspector under it:
//
//   1 Overview  progress and time to completion: donut charts per phase, BuildTime estimates
//   2 Phases    each phase's tasks, who holds them, their files and estimates
//   3 Claims    the task tree (Ions, and Ions under them): claim, release, move, add a sub-task
//   4 Assets    every animation, playing or as a contact sheet, with its checks and the code that draws it
//   5 Scenes    scenes on a timeline with their named moments: a guided tour, or walk through with a free camera
//   6 Code      the source repo's modules: outline, highlighted text, search, open in your editor
//   7 Palette   the color ramps, and which assets use a color
//   8 Checks    asset checks, each one jumping to its frames
//   9 Diff      what changed in the art between commits, or in the uncommitted copy
//   0 Live      a running game's stream (glassgames/live@1)
//
//   node src/studio/app.ts [--config hub.json] [--source ID] [--open trooper/run | scene/enabled] [--mode claims]
//   keys: Tab / Shift-Tab or 1-9, 0 · / filter · : command · ? help · q quit
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import { StringDecoder } from "node:string_decoder";
import os from "node:os";
import path from "node:path";
import { diffAssets, diffPicture, type ArtDiff } from "../core/diff.ts";
import { lintAssets, type Finding } from "../core/lint.ts";
import { load, type Loaded } from "../core/load.ts";
import { atLeast, loadConfig, type HubConfig, type Role } from "../config.ts";
import { BridgeClient, BridgeEstimator, BridgeGitHub, BridgeWork } from "../bridge.ts";
import { LiveScreen, MAX_LINE, parseLive } from "../live/protocol.ts";
import { RunError, runCapped } from "../run.ts";
import { Sources } from "../sources.ts";
import { animPicture, GROUNDS, guardPixels, kittyDelete, kittyDeleteAll, png, scenePicture, sceneRegion, type Ground, type Pic } from "../view/draw.ts";
import { animBox, sceneFrames, type Item, type VAnim, type VScene } from "../view/model.ts";
import { BuildTime, combine, duration, type Estimate, type Estimator } from "../project/buildtime.ts";
import { workProvider } from "../project/work.ts";
import { bar, donut, row as picRow, STATE_COLOR, STATE_LABEL } from "../project/charts.ts";
import { FeatureDump, FileFeedback, localName, type Feature } from "../project/features.ts";
import { GitHubCli, type GitHubProvider, type Thread, type ThreadDetail } from "../project/github.ts";
import { findTheme, THEMES, UNSORTED } from "../project/themes.ts";
import { brief, claudeCommand, type BriefInput } from "./brief.ts";
import { findCharacter, NO_INPUT, World, type Input, type Sprites } from "./world.ts";
import { kittyPlace } from "../workspace/mark.ts";
import { LAYOUT_NAMES, loadSettings, saveSettings, STUDIO_TABS, WINDOW_MODES, type LayoutName, type WindowMode } from "../workspace/saved.ts";
import { findGame, gamesOf, lastGame, type Game } from "../games.ts";
import { autoImport, importGame } from "../import/index.ts";
import { loadRecord, type ImportRecord } from "../import/record.ts";
import { pickStart } from "./start.ts";
import { applyTheme } from "./palettes.ts";
import { requestSwitch, SWITCH_EXIT, takeSupervision } from "./switch.ts";

/** Whether a ggd studio supervisor started this studio (read once, and out of the environment, so nothing it starts inherits it). */
const supervision = takeSupervision();
import { noteSplit, notify, osc52, osc7501, osc7577, osc8, RexLocal, type AgentStatus, type Status } from "./rex.ts";
import { defaultConfig, selfArgv, version } from "../self.ts";
import { STATES, Unavailable, type Ion, type State, type WorkProvider } from "../project/provider.ts";
import type { ProjectConfig } from "../config.ts";
import { highlight, listCode, outline, readCode, readCodeSafely, type Symbol } from "./code.ts";
import { at, BOLD, bg, C, clearRegion, fg, fit, fitZoom, parseKeys, picture, RESET, type Caps, type Key, type Region } from "./term.ts";

type Mode = "overview" | "phases" | "claims" | "features" | "activity" | "github" | "assets" | "scenes" | "world" | "code" | "palette" | "checks" | "diff" | "live";
const MODES: Mode[] = [...STUDIO_TABS];
const TITLES: Record<Mode, string> = { overview: "Overview", phases: "Phases", claims: "Claims", features: "Features", activity: "Activity", github: "GitHub", assets: "Assets", scenes: "Scenes", world: "World", code: "Code", palette: "Palette", checks: "Checks", diff: "Diff", live: "Live" };
const TEXT_MODES = new Set<Mode>(["overview", "code", "phases", "claims", "features", "activity", "github"]);
/**
 * One view per pane, for the workspace's panes (src/workspace): no tab bar, a label band, and the
 * view's list over its detail. The names the workspace uses, and the tab each one is.
 */
const PANES: Record<string, Mode> = { tasks: "claims", timeline: "activity", activity: "activity", features: "features", github: "github", world: "world", assets: "assets", scenes: "scenes", overview: "overview", phases: "phases", code: "code" };
/** Each tab's glyph and color: in the tab bar, its pane's header band, its headings and its selection. */
const THEME: Record<Mode, { glyph: string; color: string }> = {
  overview: { glyph: "◉", color: "#7792C6" },
  phases: { glyph: "▤", color: "#B48CF2" },
  claims: { glyph: "◩", color: "#EECB6A" },
  features: { glyph: "✦", color: "#FF93A4" },
  activity: { glyph: "≋", color: "#8FB3A6" },
  github: { glyph: "◇", color: "#6FE3F3" },
  assets: { glyph: "◆", color: "#7DCC96" },
  scenes: { glyph: "▶", color: "#F2A65A" },
  world: { glyph: "◈", color: "#9AD0FF" },
  code: { glyph: "≡", color: "#A3ABBA" },
  palette: { glyph: "◐", color: "#E879F9" },
  checks: { glyph: "✓", color: "#7DCC96" },
  diff: { glyph: "±", color: "#FF5DD6" },
  live: { glyph: "●", color: "#FF5D5D" },
};
const accent = () => THEME[st.mode].color;
/** A color between two, t of the way from a to b. */
function mix(a: string, b: string, t: number): string {
  const p = (h: string) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
  const [x, y] = [p(a), p(b)];
  return `#${x.map((v, i) => Math.round(v + (y[i] - v) * Math.max(0, Math.min(1, t))).toString(16).padStart(2, "0")).join("")}`;
}
/** The overview's donuts: one image id each (the big one, then one per phase). */
const OVERVIEW_IDS = Array.from({ length: 12 }, (_, i) => 4300 + i);
const IMG = 4209;

interface Row {
  label: string;
  key: string;
  header?: boolean;
  note?: string;
  color?: string;
}

const out = process.stdout;
const inp = process.stdin;
const args = process.argv.slice(2);
const flag = (n: string) => (args.includes(n) ? args[args.indexOf(n) + 1] : undefined);

// ---------- state ----------

const paneName = flag("--pane");
/** The view this studio shows alone, in one of the workspace's panes; undefined for the whole studio. */
const pane: Mode | undefined = paneName && Object.hasOwn(PANES, paneName) ? PANES[paneName] : undefined;

const st = {
  mode: (pane ?? (MODES.includes(flag("--mode") as Mode) ? flag("--mode") : "assets")) as Mode,
  loaded: undefined as Loaded | undefined,
  findings: [] as Finding[],
  at: undefined as string | undefined,
  lists: Object.fromEntries(MODES.map((m) => [m, { sel: 0, top: 0, filter: "" }])) as Record<Mode, { sel: number; top: number; filter: string }>,
  asset: { variant: 0, frame: 0, t: 0, playing: true, mirror: false, onion: false, ground: "dark" as Ground, zoomDelta: 0, sheet: false },
  scene: { frame: 0, t: 0, playing: true, walk: false, camX: 0, camY: 0, zoom: 3, tour: false, tourLeft: 0 },
  code: { files: [] as string[], file: "", lines: [] as string[], outline: [] as Symbol[], cursor: 0, top: 0, search: "", pane: "files" as "files" | "outline" | "text", outSel: 0 },
  palette: { color: 0 },
  diff: { from: "HEAD", to: undefined as string | undefined, before: undefined as Loaded | undefined, after: undefined as Loaded | undefined, result: undefined as ArtDiff | undefined, pick: 0 },
  live: { target: "127.0.0.1:7777", screen: new LiveScreen(), sock: undefined as net.Socket | undefined, status: "Not connected. Enter connects (start a game's dev build)." },
  project: {
    cfg: undefined as ProjectConfig | undefined,
    roots: [] as Ion[],
    flat: [] as Ion[],
    loaded: false,
    error: "",
    /** Why there are no estimates (BuildTime isn't installed), shown where they would be. */
    hint: "",
    estimates: new Map<string, Estimate>(),
    estimating: 0,
  },
  features: { list: [] as Feature[], loaded: false, error: "" },
  /** What the importer found in the game's repo (src/import), and the repo's short commit for the header. */
  info: undefined as ImportRecord | undefined,
  head: "",
  /** The timeline: what happened in the game's repo, its tasks, its ideas and on GitHub, newest first. */
  activity: { events: [] as { at: number; kind: string; text: string; detail: string; color: string }[], loaded: false, at: 0 },
  agents: {
    /** Claude Code panes the studio opened, by what they work on (task:ION, idea:ION, issue:N, pr:N). */
    tracked: new Map<string, { block: string; title: string }>(),
    status: new Map<string, AgentStatus>(),
  },
  github: { list: [] as Thread[], loaded: false, error: "", at: 0, details: new Map<string, ThreadDetail>(), top: 0 },
  input: undefined as { kind: ":" | "/"; text: string } | undefined,
  help: false,
  status: "",
};

let caps: Caps = { kitty: false, cellW: 8, cellH: 16 };
let work: WorkProvider | undefined;
let dump: FeatureDump | undefined;
let github: GitHubProvider | undefined;
/**
 * Who is at the keys. In the shared studio, the session launcher (src/studio/session.ts) says, from Tailscale: no
 * argument or key here can change it. On the owner's own computer it's the owner; --as LOGIN --role ROLE tries the
 * shared studio as someone else (only there, since a shared session's launcher never passes arguments).
 */
const session = (() => {
  const role = (r: string | undefined, fallback: Role): Role => (r === "owner" || r === "dev" || r === "viewer" ? r : fallback);
  const person = process.env.STUDIO_PERSON;
  if (person) return { shared: true, person, name: process.env.STUDIO_NAME || person, role: role(process.env.STUDIO_ROLE, "viewer") };
  const as = flag("--as");
  return { shared: !!as, person: as ?? "", name: as ?? "", role: role(flag("--role"), as ? "viewer" : "owner") };
})();
/** Whether the person at the keys may do something that needs a role; if not, says so in the status line. */
function may(need: Role, what: string): boolean {
  if (atLeast(session.role, need)) return true;
  st.status = `${what} needs the ${need} role; ask the hub's owner.`;
  render();
  return false;
}
let hubCfg: HubConfig | undefined;
/** The terminal is set up and the first frame drawn: later answers may redraw. */
let ready = false;
/** Rex on this computer, when it runs the studio here (never in the shared studio's container). */
let rex: RexLocal | undefined;
let lastStatus = "";
let lastLabel = "";
/** The studio's own status in Rex's tab and sidebar; reaches Rex through SSH too. */
function studioStatus(state: Status, msg = "", extra: { progress?: number; kind?: "permission" | "question" | "auth" } = {}) {
  const key = `${state}|${msg}|${extra.progress ?? ""}|${extra.kind ?? ""}`;
  if (key === lastStatus) return;
  lastStatus = key;
  out.write(osc7501({ state, id: "studio", msg, title: "Terminal Studio", ...extra }));
}
/** The games the shared studio may watch. */
const sharedLive = () => hubCfg?.shared?.live ?? ["127.0.0.1:7777"];
let shotsDir = "";

// ---------- presence: who else is in the shared studio ----------

let presenceDir = "";
let presence: { name: string; mode: Mode }[] = [];
let lastBeatMode = "";

/** Say we're here, and on which tab; read who else is. A file per session, gone when it ends (or goes quiet). */
function beat() {
  if (!presenceDir) return;
  try {
    fs.mkdirSync(presenceDir, { recursive: true });
    const tmp = path.join(presenceDir, `.${process.pid}.tmp`);
    fs.writeFileSync(tmp, JSON.stringify({ login: me(), name: session.name || me(), mode: st.mode, at: Date.now() }));
    fs.renameSync(tmp, path.join(presenceDir, `${process.pid}.json`));
    lastBeatMode = st.mode;
    const now = Date.now();
    const seen: { name: string; mode: Mode }[] = [];
    for (const f of fs.readdirSync(presenceDir)) {
      if (!/^\d+\.json$/.test(f) || f === `${process.pid}.json`) continue;
      try {
        const p = JSON.parse(fs.readFileSync(path.join(presenceDir, f), "utf8")) as { name?: unknown; mode?: unknown; at?: unknown };
        if (typeof p.at !== "number" || now - p.at > 20_000) {
          if (typeof p.at !== "number" || now - p.at > 120_000) fs.rmSync(path.join(presenceDir, f), { force: true });
          continue;
        }
        if (typeof p.name === "string" && MODES.includes(p.mode as Mode)) seen.push({ name: p.name.replace(/[^\w .@+-]/g, "").slice(0, 30), mode: p.mode as Mode });
      } catch {
        // Being written, or gone.
      }
    }
    presence = seen.sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    // Presence is a nicety: never in the way.
  }
}

/** Who is at this studio: the name their likes and comments are under (the owner's login, as the hub knows them). */
let myName = "someone";
const me = () => myName;
let buildtime: Estimator | undefined;
let sources: Sources;
let srcId = "";
/** The game this studio shows, and the others it could (only when the studio holds several). */
let gameHere: { game: Game; index: number; all: Game[] } | undefined;
let pngCache = new Map<string, Buffer>();

// ---------- layout ----------

function layout() {
  if (pane) return paneLayout();
  const cols = Math.max(60, out.columns || 100);
  const rows = Math.max(20, out.rows || 30);
  const listW = Math.min(36, Math.max(24, Math.floor(cols * 0.3)));
  const right = listW + 1;
  const width = cols - right;
  const inspectorRows = 7;
  return {
    cols,
    rows,
    list: { row: 2, col: 0, cols: listW, rows: rows - 3 } as Region,
    preview: { row: 2, col: right, cols: width, rows: Math.max(4, rows - 3 - inspectorRows) } as Region,
    inspector: { row: rows - 1 - inspectorRows, col: right, cols: width, rows: inspectorRows } as Region,
    text: { row: 2, col: right, cols: width, rows: rows - 3 } as Region,
  };
}

/** One view in a narrow pane: a picture over its notes, or a list over the selected item's detail. */
function paneLayout() {
  const cols = Math.max(24, out.columns || 60);
  const rows = Math.max(12, out.rows || 30);
  const body = rows - 3;
  if (!TEXT_MODES.has(st.mode)) {
    // The world's notes wrap in a narrow pane: give them a few more rows.
    const inspectorRows = Math.min(st.mode === "world" ? 8 : 6, Math.floor(body / 3));
    return {
      cols,
      rows,
      list: { row: 2, col: 0, cols, rows: 0 } as Region,
      preview: { row: 2, col: 0, cols, rows: body - inspectorRows } as Region,
      inspector: { row: rows - 1 - inspectorRows, col: 0, cols, rows: inspectorRows } as Region,
      text: { row: 2, col: 0, cols, rows: body } as Region,
    };
  }
  const listRows = Math.max(4, Math.floor(body * 0.55));
  return {
    cols,
    rows,
    list: { row: 2, col: 0, cols, rows: listRows } as Region,
    preview: { row: 2, col: 0, cols, rows: body } as Region,
    inspector: { row: rows - 2, col: 0, cols, rows: 1 } as Region,
    text: { row: 2 + listRows, col: 0, cols, rows: body - listRows } as Region,
  };
}

// ---------- the lists ----------

const items = (): Item[] => st.loaded?.assets.items ?? [];
const anims = (): VAnim[] => items().flatMap((i) => (i.kind === "anim" ? [i.anim] : []));
const scenes = (): VScene[] => items().flatMap((i) => (i.kind === "scene" ? [i.scene] : []));

function rampsOf(): { name: string; colors: number[] }[] {
  const pal = st.loaded?.manifest.palette ?? [];
  const names = st.loaded?.assets.colorNames ?? [];
  const ramps: { name: string; colors: number[] }[] = [];
  pal.forEach((_, i) => {
    const name = (names[i] ?? `#${i}`).replace(/\s+\d+$/, "");
    const last = ramps[ramps.length - 1];
    if (last?.name === name) last.colors.push(i);
    else ramps.push({ name, colors: [i] });
  });
  return ramps;
}

// ---------- the project ----------

interface PhaseView {
  id: string;
  name: string;
  ions: Ion[];
  counts: Partial<Record<State, number>>;
  open: Ion[];
  files: string[];
}

const GLYPH: Record<State, string> = { done: "✓", active: "▶", ready: "○", blocked: "⏸", backlog: "·", dropped: "×" };

function phases(): PhaseView[] {
  const cfg = st.project.cfg;
  if (!cfg) return [];
  const ids = [...cfg.phases.map((p) => p.id), "none"];
  return ids
    .map((id) => {
      const ions = st.project.roots.filter((i) => (id === "none" ? !cfg.phases.some((p) => p.id === i.phase) : i.phase === id));
      const all = ions.flatMap(function walk(i: Ion): Ion[] {
        return [i, ...i.children.flatMap(walk)];
      });
      const counts: Partial<Record<State, number>> = {};
      for (const i of ions) counts[i.state] = (counts[i.state] ?? 0) + 1;
      return { id, name: id === "none" ? "Not in a phase" : cfg.phases.find((p) => p.id === id)!.name, ions, counts, open: ions.filter((i) => i.state !== "done" && i.state !== "dropped"), files: [...new Set(all.flatMap((i) => i.files))].sort() };
    })
    .filter((p) => p.id !== "none" || p.ions.length);
}

const phaseInput = (p: PhaseView) => ({ title: `${st.project.cfg?.name ?? "Project"} phase ${p.id}: ${p.name}`, parts: p.open.map((i) => i.title), files: Math.max(2, p.files.length || p.open.length * 3) });
const ionInput = (i: Ion) => ({ title: i.title, parts: i.children.filter((c) => c.state !== "done" && c.state !== "dropped").map((c) => c.title), files: Math.max(1, i.files.length || 3) });

/** An error as one plain line for a status bar. */
const oneLine = (m: string) => m.split("\n")[0].slice(0, 200);

async function loadProject() {
  if (!work || !st.project.cfg) return;
  try {
    const roots = await work.list(st.project.cfg.refs);
    const keep = selected("claims")?.key;
    // Ideas still in the Feature Dump aren't work yet: they show in Features, and join Claims once put in the plan.
    st.project.roots = roots.filter((i) => !(i.state === "backlog" && i.refs.includes("kind:feature")));
    st.project.flat = st.project.roots.flatMap(function walk(i: Ion): Ion[] {
      return [i, ...i.children.flatMap(walk)];
    });
    st.project.loaded = true;
    st.project.error = "";
    if (keep) selectKeyQuiet("claims", keep);
    if (selectNext && st.project.flat.some((i) => i.id === selectNext)) selectKeyQuiet("claims", selectNext);
    selectNext = undefined;
  } catch (e) {
    // One line, said where the tasks would be; the rest of the studio keeps working.
    st.project.error = oneLine((e as Error).message);
    if (e instanceof Unavailable && !st.status) st.status = st.project.error;
  }
  await loadFeatures();
  void loadActivity();
  // What BuildTime already answered shows at once; the rest is asked in the background, one phase at a time.
  for (const p of phases()) {
    const hit = buildtime?.cached(phaseInput(p));
    if (hit) st.project.estimates.set(`phase:${p.id}`, hit);
  }
  render();
  void estimatePhases(false);
}

async function loadFeatures() {
  if (!dump) return;
  try {
    const keep = selected("features")?.key;
    st.features.list = await dump.list(me());
    st.features.loaded = true;
    st.features.error = "";
    if (keep) selectKeyQuiet("features", keep);
  } catch (e) {
    st.features.error = oneLine((e as Error).message);
  }
}

async function loadGitHub() {
  if (!github) return;
  try {
    const keep = selected("github")?.key;
    st.github.list = await github.list();
    st.github.loaded = true;
    st.github.error = "";
    st.github.at = Date.now();
    if (keep) selectKeyQuiet("github", keep);
  } catch (e) {
    st.github.error = `gh: ${(e as Error).message}`;
  }
  if (st.mode === "github") render();
  void loadThread();
}

const threadKey = (t: Pick<Thread, "kind" | "number">) => `${t.kind}:${t.number}`;
const curThread = (): Thread | undefined => st.github.list.find((t) => threadKey(t) === selected("github")?.key);

/** The selected issue's or pull request's text and comments, read once (again after a comment or refresh). */
async function loadThread(fresh = false) {
  const t = curThread();
  if (!github || !t || (!fresh && st.github.details.has(threadKey(t)))) return;
  try {
    st.github.details.set(threadKey(t), await github.detail(t));
  } catch (e) {
    st.status = `gh: ${(e as Error).message}`;
  }
  if (st.mode === "github" && curThread() === t) render();
}

/** Gather the timeline from what the studio already reads, plus the game repo's recent commits. */
async function loadActivity() {
  const ev: typeof st.activity.events = [];
  // The game's commits: from the art source's repo, or the project's when the game has no art source.
  const repo = sources?.find(srcId)?.repo ?? st.project.cfg?.repo;
  if (repo) {
    try {
      const log = await runCapped(["git", "--no-optional-locks", "-C", repo, "log", "-n", "40", "--format=%H%x09%at%x09%an%x09%s", "--end-of-options", "HEAD"], repo, { timeoutMs: 15_000, maxBytes: 1 << 20 });
      for (const l of log.split("\n").filter(Boolean)) {
        const [sha, at, who, subject] = l.split("\t");
        if (/^[0-9a-f]{40}$/.test(sha)) ev.push({ at: Number(at) * 1000, kind: "commit", text: `${(subject ?? "").slice(0, 160)}`, detail: `${who ?? ""} committed ${sha.slice(0, 10)}`, color: C.green });
      }
    } catch {
      // A source that isn't a git checkout has no commits to show.
    }
  }
  if (st.info) ev.push({ at: Date.parse(st.info.importedAt), kind: "import", text: `Imported from the game's repo: ${st.info.stats.assets} assets, ${st.info.stats.tasks} tasks${st.info.stats.phases ? `, ${st.info.stats.phases} phases` : ""}`, detail: `${[st.info.info.engine, st.info.info.language].filter(Boolean).join(", ") || "The game"}${st.info.github?.repo ? `; GitHub issues from ${st.info.github.repo}` : ""}. Run ggd games import to look again.`, color: THEME.overview.color });
  for (const f of st.features.list) {
    for (const c of f.comments) ev.push({ at: Date.parse(c.at), kind: "comment", text: `${c.by} on “${f.title.slice(0, 60)}”: ${c.text}`, detail: `A comment in the Feature Dump (${f.placement.theme.name})`, color: THEME.features.color });
    if (f.updatedAt) ev.push({ at: Date.parse(f.updatedAt), kind: "idea", text: `${f.title} · ▲${f.likes} ▼${f.dislikes}`, detail: `An idea by ${f.by}, ${f.state === "backlog" ? "not in the plan yet" : `in the plan: ${STATE_LABEL[f.state]}`}`, color: THEME.features.color });
  }
  for (const i of st.project.flat) {
    if (i.updatedAt) ev.push({ at: Date.parse(i.updatedAt), kind: "task", text: `${GLYPH[i.state]} ${i.title}${i.holders.length ? ` · ${i.holders.map((h) => h.holder.replace(/^(person|agent):/, "")).join(", ")}` : ""}`, detail: `A task, now ${STATE_LABEL[i.state]}${i.nextAction ? `. Next: ${i.nextAction}` : ""}`, color: STATE_COLOR[i.state] });
  }
  for (const t of st.github.list) {
    ev.push({ at: Date.parse(t.updatedAt), kind: t.kind === "pr" ? "pull" : "bug", text: `#${t.number} ${t.title}`, detail: `${t.kind === "pr" ? "A pull request" : "An issue"} by ${t.author}${t.kind === "pr" ? `, checks ${t.checks}` : ""}`, color: THEME.github.color });
  }
  st.activity.events = ev.filter((e) => Number.isFinite(e.at)).sort((a, b) => b.at - a.at).slice(0, 300);
  st.activity.loaded = true;
  st.activity.at = Date.now();
  if (st.mode === "activity") render();
}

const curFeature = (): Feature | undefined => st.features.list.find((f) => f.id === selected("features")?.key);

/** Likes and comments: written at once, then the list is read again. */
async function feedback(label: string, f: () => Promise<unknown>) {
  st.status = `${label}…`;
  render();
  try {
    await f();
    st.status = `${label}: done.`;
  } catch (e) {
    st.status = `${label} failed: ${(e as Error).message}`;
  }
  await loadFeatures();
  render();
}

async function estimatePhases(fresh: boolean) {
  if (!buildtime) return;
  for (const p of phases()) {
    if (!p.open.length) continue;
    if (!fresh && st.project.estimates.has(`phase:${p.id}`)) continue;
    st.project.estimating++;
    try {
      st.project.estimates.set(`phase:${p.id}`, await buildtime.estimate(phaseInput(p), fresh));
    } catch (e) {
      if (e instanceof Unavailable) {
        // Not installed: no estimates, one hint, and no more asking.
        st.project.hint = e.message;
        buildtime = undefined;
      } else st.status = `BuildTime: ${oneLine((e as Error).message)}`;
    } finally {
      st.project.estimating--;
    }
    if (!buildtime) return void render();
    if (["overview", "phases", "claims", "features"].includes(st.mode)) render();
  }
}

function eta(e: Estimate | undefined): string {
  return e ? `about ${duration(e.p50)} (P80 ${duration(e.p80)})` : st.project.estimating ? "estimating…" : buildtime ? "no estimate yet (e)" : st.project.hint;
}

/** A task's estimate: its own, if asked for, else its line in its phase's estimate. */
function ionEta(i: Ion): { p50: number; p80: number } | undefined {
  const own = st.project.estimates.get(i.id);
  if (own) return own;
  const pe = st.project.estimates.get(`phase:${i.phase ?? "none"}`);
  return pe?.parts.find((x) => x.title === i.title.slice(0, 120) || x.title === i.title);
}

async function act(label: string, f: () => Promise<unknown>) {
  st.status = `${label}…`;
  render();
  try {
    await f();
    st.status = `${label}: done.`;
  } catch (e) {
    st.status = `${label} failed: ${(e as Error).message}`;
  }
  await loadProject();
}

/** After the next load, select this task (a new one). */
let selectNext: string | undefined;
const selectAfter = (id: string) => void (selectNext = id);

const curIon = (): Ion | undefined => st.project.flat.find((i) => i.id === selected("claims")?.key);
const curPhase = (mode: Mode = st.mode): PhaseView | undefined => phases().find((p) => `phase:${p.id}` === selected(mode)?.key);

function wrap(text: string, width: number): string[] {
  const out: string[] = [];
  for (const para of text.split("\n")) {
    let line = "";
    for (const word of para.split(/\s+/)) {
      if (line && line.length + word.length + 1 > width) out.push(line), (line = "");
      line = line ? `${line} ${word}` : word;
    }
    out.push(line);
  }
  return out;
}

function rawRows(mode: Mode): Row[] {
  switch (mode) {
    case "overview":
    case "phases": {
      if (!st.project.cfg) return [{ label: "No project in hub.json", key: "none" }];
      const ps = phases();
      const all: Partial<Record<State, number>> = {};
      for (const p of ps) for (const [k, n] of Object.entries(p.counts)) all[k as State] = (all[k as State] ?? 0) + (n ?? 0);
      const total = (c: Partial<Record<State, number>>) => Object.values(c).reduce((n, x) => n + (x ?? 0), 0);
      const rowsOut: Row[] = ps.map((p) => ({ label: `${p.id === "none" ? "" : `P${p.id} `}${p.name}`, key: `phase:${p.id}`, note: `${p.counts.done ?? 0}/${total(p.counts)}` }));
      return mode === "overview" ? [{ label: `All of ${st.project.cfg.name}`, key: "all", note: `${all.done ?? 0}/${total(all)}` }, ...rowsOut] : rowsOut;
    }
    case "claims": {
      const out: Row[] = [];
      for (const p of phases()) {
        out.push({ label: `${p.id === "none" ? "" : `P${p.id} `}${p.name}`, key: `h:${p.id}`, header: true });
        const add = (i: Ion, depth: number) => {
          const held = i.holders.length ? (i.holders.some((h) => h.holder === work?.holder) ? " ●" : " ◐") : "";
          out.push({ label: `${"  ".repeat(depth)}${depth ? "└ " : ""}${GLYPH[i.state]} ${i.title.replace(/^Example Game (P\d: )?/, "")}${held}`, key: i.id, color: STATE_COLOR[i.state] });
          for (const c of i.children) add(c, depth + 1);
        };
        for (const i of p.ions) add(i, 0);
      }
      return out.length ? out : [{ label: st.project.error || (st.project.loaded ? "No tasks yet: N adds one" : "Loading…"), key: "none" }];
    }
    case "features": {
      if (!dump) return [{ label: "No project in hub.json", key: "none" }];
      if (!st.features.list.length) return [{ label: st.features.error || (st.features.loaded ? "No ideas yet: n adds one" : "Loading…"), key: "none" }];
      // Grouped by theme: the themes with the most support first (ties in the themes' own order), each idea under
      // its theme most liked first.
      const groups = [...THEMES, UNSORTED]
        .map((t) => ({ t, ideas: st.features.list.filter((f) => f.placement.theme.id === t.id) }))
        .filter((g) => g.ideas.length)
        .sort((a, b) => b.ideas.reduce((n, f) => n + f.likes - f.dislikes, 0) - a.ideas.reduce((n, f) => n + f.likes - f.dislikes, 0) || [...THEMES, UNSORTED].indexOf(a.t) - [...THEMES, UNSORTED].indexOf(b.t));
      return groups.flatMap((g): Row[] => [
        { label: `${g.t.glyph} ${g.t.name} (${g.ideas.length})`, key: `h:${g.t.id}`, header: true, color: g.t.color },
        ...g.ideas.map((f) => ({
          label: `${f.mine === 1 ? "▲" : f.mine === -1 ? "▼" : " "} ${f.title}`,
          key: f.id,
          note: `${f.likes - f.dislikes >= 0 ? "+" : ""}${f.likes - f.dislikes}${f.comments.length ? ` ✎${f.comments.length}` : ""}`,
          color: f.state === "backlog" ? undefined : STATE_COLOR[f.state],
        })),
      ]);
    }
    case "activity": {
      if (!st.activity.events.length) return [{ label: st.activity.loaded ? "Nothing has happened yet" : "Loading…", key: "none" }];
      const now = Date.now();
      const groups: [string, (at: number) => boolean][] = [
        ["Last hour", (at) => now - at < 3600_000],
        ["Today", (at) => now - at >= 3600_000 && new Date(at).toDateString() === new Date(now).toDateString()],
        ["Earlier", (at) => now - at >= 3600_000 && new Date(at).toDateString() !== new Date(now).toDateString()],
      ];
      return groups.flatMap(([name, inGroup]): Row[] => {
        const evs = st.activity.events.map((e, i) => ({ e, i })).filter(({ e }) => inGroup(e.at));
        if (!evs.length) return [];
        return [
          { label: `${name.toUpperCase()} (${evs.length})`, key: `h:${name}`, header: true },
          ...evs.map(({ e, i }) => ({ label: `${new Date(e.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false })} ${e.kind.padEnd(7)} ${e.text}`, key: `ev:${i}`, color: e.color })),
        ];
      });
    }
    case "github": {
      if (!github) return [{ label: 'Add "github": "owner/repo" to hub.json', key: "none" }];
      if (!st.github.list.length) return [{ label: st.github.error || (st.github.loaded ? "No open bugs or pull requests" : "Loading…"), key: "none" }];
      const issues = st.github.list.filter((t) => t.kind === "issue");
      const prs = st.github.list.filter((t) => t.kind === "pr");
      const out: Row[] = [{ label: `Bugs and issues (${issues.length} open)`, key: "h:issues", header: true }];
      for (const t of issues) out.push({ label: `#${t.number} ${t.title}`, key: threadKey(t), note: t.comments ? `✎${t.comments}` : "", color: t.labels.includes("bug") ? C.red : undefined });
      out.push({ label: `Pull requests (${prs.length} open)`, key: "h:prs", header: true });
      for (const t of prs) out.push({ label: `#${t.number} ${t.title}`, key: threadKey(t), note: t.draft ? "draft" : t.checks === "pass" ? "✓" : t.checks === "fail" ? "✗" : t.checks === "pending" ? "…" : "", color: t.checks === "fail" ? C.red : t.draft ? C.muted : undefined });
      return out;
    }
    case "assets": {
      const raw = items().flatMap((i): Row[] => (i.kind === "header" ? [{ label: i.label, key: `h:${i.label}`, header: true }] : i.kind === "anim" ? [{ label: i.anim.name, key: i.anim.key, note: `${i.anim.frames[0].length}` }] : []));
      // A heading with nothing under it (the scenes' heading, here) is left out.
      return raw.filter((r, i) => !r.header || (raw[i + 1] && !raw[i + 1].header));
    }
    case "scenes": {
      const list = scenes().map((s) => ({ label: s.name, key: s.key, note: `${(s.count / s.fps).toFixed(1)}s` }));
      // Art that came from the importer's scanner (or any source) with no scenes says so, instead of an empty pane.
      return list.length ? list : [{ label: st.loaded ? "No scenes yet" : sources?.find(srcId) ? "Loading…" : "No art source yet", key: "none" }];
    }
    case "code": {
      const rows: Row[] = [];
      let dir = "";
      for (const f of st.code.files) {
        const d = path.dirname(f);
        if (d !== dir) rows.push({ label: d === "." ? "(top)" : `${d}/`, key: `h:${d}`, header: true });
        dir = d;
        rows.push({ label: path.basename(f), key: f });
      }
      return rows;
    }
    case "palette":
      return rampsOf().map((r) => ({ label: r.name, key: r.name, note: `${r.colors.length}`, color: st.loaded?.manifest.palette[r.colors[Math.floor(r.colors.length / 2)]] }));
    case "checks":
      return st.findings.map((f, i) => ({ label: `${f.level === "error" ? "✗" : f.level === "warn" ? "!" : "·"} ${f.asset}: ${f.message}`, key: `${i}`, color: f.level === "error" ? C.red : f.level === "warn" ? C.amber : undefined }));
    case "diff":
      return (st.diff.result?.changes ?? []).map((c, i) => ({ label: `${c.key}`, key: `${i}`, note: `${c.status === "changed" ? `${c.changedFrames}/${c.totalFrames}` : c.status}` }));
    case "world": {
      const loot = world.w?.loot ?? [];
      return [{ label: `Schematics (${loot.length})`, key: "h:loot", header: true }, ...loot.map((l, i) => ({ label: `◈ ${l}`, key: `loot:${i}`, color: "#EECB6A" }))];
    }
    case "live":
      return [
        { label: st.live.sock ? `Disconnect from ${st.live.target}` : `Connect to ${st.live.target}`, key: "connect" },
      ];
  }
}

function rows(mode = st.mode): Row[] {
  const all = rawRows(mode);
  const f = st.lists[mode].filter.toLowerCase();
  if (!f) return all;
  // Keep a header when something under it matches.
  const outRows: Row[] = [];
  let header: Row | undefined;
  for (const r of all) {
    if (r.header) header = r;
    else if (`${r.label} ${r.key}`.toLowerCase().includes(f)) {
      if (header) outRows.push(header), (header = undefined);
      outRows.push(r);
    }
  }
  return outRows;
}

const selected = (mode = st.mode): Row | undefined => {
  const r = rows(mode);
  const l = st.lists[mode];
  if (l.sel >= r.length) l.sel = Math.max(0, r.length - 1);
  if (r[l.sel]?.header) l.sel = r.findIndex((x) => !x.header);
  return r[l.sel];
};
const curAnim = (): VAnim | undefined => anims().find((a) => a.key === selected("assets")?.key);
const curScene = (): VScene | undefined => scenes().find((s) => s.key === selected("scenes")?.key);

function move(d: number, mode = st.mode) {
  const r = rows(mode);
  const l = st.lists[mode];
  let i = l.sel;
  for (let n = 0; n < Math.abs(d); n++) {
    let j = i + Math.sign(d);
    while (j >= 0 && j < r.length && r[j].header) j += Math.sign(d);
    if (j < 0 || j >= r.length) break;
    i = j;
  }
  if (i !== l.sel) {
    l.sel = i;
    onSelect();
  }
}

function selectKey(mode: Mode, key: string): boolean {
  st.lists[mode].filter = "";
  const i = rows(mode).findIndex((r) => r.key.toLowerCase() === key.toLowerCase());
  if (i < 0) return false;
  st.lists[mode].sel = i;
  st.mode = mode;
  onSelect();
  return true;
}

function onSelect() {
  if (st.mode === "assets") Object.assign(st.asset, { frame: 0, t: 0, playing: true, variant: Math.min(st.asset.variant, (curAnim()?.variants.length ?? 1) - 1) });
  if (st.mode === "scenes") Object.assign(st.scene, { frame: 0, t: 0, playing: true, camX: 0, camY: 0, tour: false });
  if (st.mode === "code") {
    const f = selected("code")?.key;
    if (f && f !== st.code.file) openFile(f, 0, false);
  }
  if (st.mode === "diff") st.diff.pick = 0;
}

// ---------- code ----------

function openFile(file: string, line: number, focusText: boolean) {
  const src = sources.find(srcId);
  if (!src) return void (st.status = noArt());
  if (process.env.HUB_RUNNER) {
    // In the shared studio's container a file comes through the runner: show it when it arrives.
    st.code.lines = ["Reading…"];
    void readCodeSafely(src.repo, file).then(
      (lines) => {
        if (st.code.file !== file) return;
        st.code.lines = lines;
        st.code.outline = outline(file, lines);
        st.code.cursor = Math.max(0, Math.min(line, lines.length - 1));
        st.code.top = Math.max(0, st.code.cursor - 5);
        render();
      },
      (e) => ((st.code.lines = [`Can't open ${file}: ${(e as Error).message}`]), render()),
    );
  } else {
    try {
      st.code.lines = readCode(src.repo, file);
    } catch (e) {
      st.code.lines = [`Can't open ${file}: ${(e as Error).message}`];
    }
  }
  st.code.file = file;
  st.code.outline = outline(file, st.code.lines);
  st.code.outSel = 0;
  st.code.cursor = Math.max(0, Math.min(line, st.code.lines.length - 1));
  st.code.top = Math.max(0, st.code.cursor - 5);
  if (focusText) st.code.pane = "text";
}

/** Jump from an asset or scene to the code that draws it, at the first line naming it. */
function showCode(source: string | undefined, name: string) {
  if (!source) return void (st.status = "The source doesn't say which file draws this.");
  if (!st.code.files.includes(source)) return void (st.status = `${source} isn't among the source's code files.`);
  st.mode = "code";
  selectKey("code", source);
  const id = name.split("/").pop() ?? name;
  const at = st.code.lines.findIndex((l) => l.includes(`"${id}"`) || l.includes(`${id}:`) || l.includes(id));
  openFile(source, Math.max(0, at), true);
  st.code.search = id;
}

function openEditor(file: string, line: number) {
  // The shared studio runs on the hub: an editor there would be a shell for whoever is at the keys.
  if (session.shared) {
    st.status = `Open ${file}:${line + 1} in your own editor, in your clone of the repo.`;
    return;
  }
  const src = sources.find(srcId);
  if (!src) return void (st.status = noArt());
  const abs = path.join(src.repo, file);
  const editor = process.env.EDITOR || "nvim";
  if (process.env.REX_BLOCK) {
    // $EDITOR may carry its own arguments ("code -w"): the shell splits it as the person wrote it; the file is passed
    // as arguments, never spliced into the command.
    // The pane it opens is noted, so the workspace window's guard keeps it (src/workspace/guard.ts).
    const child = spawn("rex", ["split", "-b", process.env.REX_BLOCK, "--split=below", "--ratio", "55", `--label=${path.basename(file)}`, "--json", "--", "/bin/sh", "-c", `${editor} "$@"`, "sh", `+${line + 1}`, abs], { stdio: ["ignore", "pipe", "ignore"], detached: true });
    let said = "";
    child.stdout?.on("data", (d: Buffer) => (said += d.toString("utf8")));
    child.on("error", () => {});
    child.on("close", () => void noteSplit(said));
    child.unref();
    st.status = `Opened ${file}:${line + 1} in ${editor} below.`;
  } else st.status = `Open it with: ${editor} +${line + 1} ${abs}`;
}

// ---------- loading ----------

/** Said when an art action finds no art source: the setup hint only on the owner's own computer, where it can be acted on. */
const noArt = (): string => `No art here: hub.json names no art source${session.shared ? "." : " (give the game's art command to ggd setup --asset-command)."}`;

async function reload(force = false) {
  if (!sources.find(srcId)) return void ((st.status = noArt()), render());
  st.status = force ? "Rebuilding from the source's code…" : st.at ? `Building the art as ${st.at} drew it…` : "Building…";
  studioStatus("working", st.status);
  render();
  try {
    const keep = { assets: selected("assets")?.key, scenes: selected("scenes")?.key };
    st.loaded = await load(sources, srcId, st.at, { force, build: atLeast(session.role, "dev") });
    st.findings = lintAssets(st.loaded.assets, st.loaded.manifest.palette);
    pngCache = new Map();
    if (keep.assets) selectKeyQuiet("assets", keep.assets);
    if (keep.scenes) selectKeyQuiet("scenes", keep.scenes);
    const b = st.loaded.built;
    st.status = `${st.at ? `Viewing ${st.at} (${b.commit.slice(0, 7)})` : `Built ${new Date(b.builtAt).toLocaleTimeString()} from ${b.commit.slice(0, 7)}${b.commit.includes("+") ? " with uncommitted changes" : ""}`}`;
    studioStatus("idle", st.status);
  } catch (e) {
    st.status = e instanceof RunError ? `${e.message}: ${e.detail.slice(0, 160)}` : (e as Error).message;
    studioStatus("error", `The art didn't build: ${st.status}`);
  }
  render();
}

function selectKeyQuiet(mode: Mode, key: string) {
  const i = rows(mode).findIndex((r) => r.key === key);
  if (i >= 0) st.lists[mode].sel = i;
}

async function runDiff(from: string, to?: string) {
  if (!sources.find(srcId)) return void ((st.status = noArt()), render());
  st.mode = "diff";
  st.status = `Comparing ${from} → ${to ?? "uncommitted changes"}…`;
  render();
  try {
    st.diff.before = await load(sources, srcId, from, { build: atLeast(session.role, "dev") });
    st.diff.after = await load(sources, srcId, to, { build: atLeast(session.role, "dev") });
    st.diff.result = diffAssets(st.diff.before.assets, st.diff.after.assets, st.diff.before.manifest.palette, st.diff.after.manifest.palette);
    Object.assign(st.diff, { from, to, pick: 0 });
    st.lists.diff.sel = 0;
    const d = st.diff.result;
    st.status = `${from} → ${to ?? "uncommitted changes"}: ${d.changes.length} changed, ${d.unchanged} unchanged${d.paletteChanged ? `, ${d.paletteChanged} colors changed` : ""}`;
  } catch (e) {
    st.status = e instanceof RunError ? `${e.message}: ${e.detail.slice(0, 160)}` : (e as Error).message;
  }
  render();
}

// ---------- the World tab ----------

const world = {
  w: undefined as World | undefined,
  sprites: undefined as Sprites | undefined,
  /** Where the character art came from, or why there is none. */
  spritesFrom: "",
  /** Keys held now (Rex reports presses and releases while the World tab is open). */
  held: new Set<string>(),
  /** Terminals that report presses only: a key counts as held for a moment after each press or repeat. */
  pulses: new Map<string, number>(),
  /** Whether the terminal reports releases (the Kitty keyboard protocol). */
  releases: false,
  keyboardOn: false,
  jump: false,
  use: false,
  crouchToggle: false,
  lastFrame: 0,
};

const WORLD_KEYS: Record<number, string> = { 119: "w", 97: "a", 115: "s", 100: "d", 32: "space", 99: "c", 102: "f", 101: "e", 114: "r", 113: "q", 27: "esc", 9: "tab", 13: "enter" };

/** Ask Rex for every key's press and release (Kitty keyboard protocol), or give it back. */
function worldKeyboard(on: boolean) {
  if (on === world.keyboardOn) return;
  world.keyboardOn = on;
  // Flags 1 (unambiguous), 2 (press, repeat and release) and 8 (every key as a code); then ask what the terminal took.
  out.write(on ? "\x1b[>11u\x1b[?u" : "\x1b[<u");
  if (!on) world.held.clear();
}

/** A key in the World: pressed (1), repeated (2) or released (3). Returns a studio key for keys that leave the World. */
function worldKey(name: string, event: number, shift: boolean): Key | undefined {
  const down = event !== 3;
  if (event === 1 && (name === "space" || name === "up-space")) world.jump = true;
  if (event === 1 && name === "e") world.use = true;
  if (event === 1 && name === "r") newWorld();
  if (event === 1 && name === "c" && !world.releases) world.crouchToggle = !world.crouchToggle;
  if (down) world.held.add(name);
  else world.held.delete(name);
  // A press counts for a moment even when its release comes at once (a quick tap, or keys sent by a program); a
  // terminal that reports no releases keeps a key going while it repeats.
  if (event === 1 || (!world.releases && event === 2)) world.pulses.set(name, performance.now() + (world.releases ? 110 : 220));
  if (event !== 1) return undefined;
  if (name === "tab") return { name: shift ? "backtab" : "tab" };
  if (name === "q") return { name: "char", ch: "q" };
  if (name === "esc") return { name: "esc" };
  if (/^[0-9]$/.test(name)) return { name: "char", ch: name };
  if (name === "?") return { name: "char", ch: "?" };
  return undefined;
}

/** Read the World's keys from raw terminal input; whatever isn't the World's goes on to the studio. */
function worldInput(data: string): Key[] {
  const rest: Key[] = [];
  let i = 0;
  while (i < data.length) {
    const tail = data.slice(i);
    // The terminal's answer to the protocol query: it reports releases.
    const q = /^\x1b\[\?(\d+)u/.exec(tail);
    if (q) {
      world.releases = (Number(q[1]) & 2) === 2;
      i += q[0].length;
      continue;
    }
    const u = /^\x1b\[(\d+)(?::\d*)*(?:;(\d*)(?::(\d))?)?(?:;[\d:]*)?u/.exec(tail);
    if (u) {
      world.releases = true;
      const code = Number(u[1]);
      const mods = Math.max(0, Number(u[2] || 1) - 1);
      // Ctrl+C quits, as everywhere in the studio; ":" (shift and ;) opens the command line.
      if (Number(u[3] || 1) === 1 && code === 99 && mods & 4) {
        rest.push({ name: "char", ch: "c", ctrl: true });
        i += u[0].length;
        continue;
      }
      if (Number(u[3] || 1) === 1 && (code === 58 || (code === 59 && mods & 1))) {
        rest.push({ name: "char", ch: ":" });
        i += u[0].length;
        continue;
      }
      const name = code >= 48 && code <= 57 ? String.fromCharCode(code) : code === 47 && mods & 1 ? "?" : WORLD_KEYS[code];
      const k = name ? worldKey(name, Number(u[3] || 1), (mods & 1) === 1) : undefined;
      if (k) rest.push(k);
      i += u[0].length;
      continue;
    }
    const arrow = /^\x1b\[(?:1)?(?:;(\d*)(?::(\d))?)?([ABCD])/.exec(tail);
    if (arrow) {
      worldKey(({ A: "up", B: "down", C: "right", D: "left" } as Record<string, string>)[arrow[3]], Number(arrow[2] || 1), false);
      i += arrow[0].length;
      continue;
    }
    // Plain keys, from a terminal without the protocol: presses only.
    const ch = data[i];
    const name = ch === " " ? "space" : ch === "\t" ? "tab" : ch === "\x1b" ? "esc" : /[a-z0-9?]/.test(ch) ? ch : "";
    if (name) {
      const k = worldKey(name, 1, false);
      if (k) rest.push(k);
    }
    i++;
  }
  return rest;
}

const pressed = (...names: string[]) => names.some((n) => world.held.has(n) || (world.pulses.get(n) ?? 0) > performance.now());

/** A fresh arena; its terminals say the Feature Dump's most liked ideas. */
function newWorld() {
  const notes = st.features.list.slice(0, 3).map((f) => `Idea from the Feature Dump: ${f.title} (${f.likes - f.dislikes >= 0 ? "+" : ""}${f.likes - f.dislikes}).`);
  world.w = new World(7, 18, notes);
  world.crouchToggle = false;
}

/** The character art: from the source being shown, or another source that draws one in 8 directions. */
async function worldSprites() {
  if (world.sprites || world.spritesFrom === "looking") return;
  world.spritesFrom = "looking";
  const here = st.loaded ? findCharacter(st.loaded.assets) : undefined;
  if (here) {
    world.sprites = here;
    world.spritesFrom = srcId;
    return;
  }
  for (const s of sources.list()) {
    if (s.id === srcId) continue;
    try {
      const { assets } = await load(sources, s.id, undefined, { build: atLeast(session.role, "dev") });
      const found = findCharacter(assets);
      if (found) {
        world.sprites = found;
        world.spritesFrom = s.id;
        return;
      }
    } catch {
      // Not this one.
    }
  }
  world.spritesFrom = "none";
}

function worldStep(dt: number) {
  if (!world.w) newWorld();
  const input: Input = {
    ...NO_INPUT,
    up: pressed("w", "up"),
    down: pressed("s", "down"),
    left: pressed("a", "left"),
    right: pressed("d", "right"),
    crouch: world.releases ? pressed("c") : world.crouchToggle,
    shoot: pressed("f"),
    jump: world.jump,
    use: world.use,
  };
  world.jump = false;
  world.use = false;
  world.w!.step(dt, input);
  // About twenty pictures a second; the simulation runs at the studio's tick.
  const now = performance.now();
  if (now - world.lastFrame < 48) return;
  world.lastFrame = now;
  drawWorld();
  drawInspector();
}

function drawWorld() {
  if (!world.w) return;
  const L = layout();
  const areaW = caps.kitty ? L.preview.cols * caps.cellW : L.preview.cols;
  const areaH = caps.kitty ? L.preview.rows * caps.cellH : L.preview.rows * 2;
  // Big, square pixels: the arena is drawn small and scaled up by a whole number.
  let zoom = caps.kitty ? Math.max(2, Math.floor(Math.min(areaW / 300, areaH / 180))) : 1;
  const w = Math.max(80, Math.floor(areaW / zoom));
  const h = Math.max(50, Math.floor(areaH / zoom));
  const small = world.w.render(w, h, world.sprites);
  let pic = small;
  // With Kitty images the terminal scales the frame to the pane: send at most about a million pixels.
  if (caps.kitty) zoom = Math.max(1, Math.min(zoom, Math.floor(Math.sqrt(1_000_000 / (w * h)))));
  if (zoom > 1) {
    pic = { w: w * zoom, h: h * zoom, rgb: new Uint8Array(w * zoom * h * zoom * 3) };
    const row = new Uint8Array(w * zoom * 3);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) for (let k = 0; k < zoom; k++) row.set(small.rgb.subarray((y * w + x) * 3, (y * w + x) * 3 + 3), (x * zoom + k) * 3);
      for (let k = 0; k < zoom; k++) pic.rgb.set(row, (y * zoom + k) * w * zoom * 3);
    }
  }
  // Placed to fill exactly the pane's cells: the terminal scales it to them, whatever their real size in pixels.
  if (caps.kitty) out.write(`\x1b[?2026h${at(L.preview.row, L.preview.col)}${kittyPlace(png(pic), IMG, L.preview.cols, L.preview.rows)}\x1b[?2026l`);
  else out.write(`\x1b[?2026h${picture(caps, L.preview, pic, IMG)}\x1b[?2026l`);
}

function worldLines(): string[] {
  const w = world.w;
  if (!w) return [];
  const p = w.player;
  const width = Math.max(20, layout().inspector.cols - 1);
  const keys = world.releases ? "smooth" : "taps (hold to keep going; c toggles crouch)";
  // Each part wrapped to the pane's width in its own color: nothing is cut off.
  const part = (text: string, color: string, bold = false) => wrap(text, width).map((l) => `${bold ? BOLD : ""}${fg(color)}${l}${RESET}`);
  return [
    ...part(`WASD move · Space jump · C crouch · F shoot · E use · R new arena${pane ? "" : " · Tab leaves"}`, C.ink, true),
    ...(w.hint() ? part(w.hint(), C.amber) : []),
    ...part(w.messageT > 0 ? w.message : w.loot.length ? `Schematics: ${w.loot.join(", ")}` : "Open crates and down targets for artifacts; each one is a weapon schematic.", w.messageT > 0 ? C.ink : C.muted),
    ...part(`tile ${p.x.toFixed(1)}, ${p.y.toFixed(1)}${p.z > 0.01 ? ` · ${p.z.toFixed(2)} up` : ""}${p.crouch ? " · crouching" : ""} · facing ${["S", "SW", "W", "NW", "N", "NE", "E", "SE"][p.face]} · ${world.sprites ? `${world.sprites.idle.key.split("/")[0]} from ${world.spritesFrom}` : world.spritesFrom === "looking" ? "finding the character art…" : "a stand-in (no 8-direction character)"} · keys ${keys}`, C.dim),
  ];
}

// ---------- Claude Code ----------

const agentsFile = () => (hubCfg ? path.join(hubCfg.dataDir, "agents.json") : "");
function saveAgents() {
  try {
    if (agentsFile()) fs.writeFileSync(agentsFile(), JSON.stringify([...st.agents.tracked].map(([key, v]) => ({ key, ...v }))), { mode: 0o600 });
  } catch {
    // Only saves opening them again after a restart.
  }
}

/** What "work on it" means for the selected item of this tab. */
function workItem(): { key: string; b: BriefInput; ion?: Ion } | undefined {
  const project = st.project.cfg?.name ?? "the game";
  if (st.mode === "claims") {
    const i = curIon();
    if (!i) return undefined;
    return { key: `task:${i.id}`, ion: i, b: { project, kind: "task", ref: i.id, title: i.title, detail: i.nextAction, subtasks: i.children.filter((c) => c.state !== "done" && c.state !== "dropped").map((c) => c.title), files: i.files, person: session.name || me(), imported: i.refs.some((r) => r.startsWith("import:")) } };
  }
  if (st.mode === "features") {
    const f = curFeature();
    if (!f) return undefined;
    return { key: `idea:${f.id}`, b: { project, kind: "idea", ref: f.id, title: f.title, detail: f.pitch, person: session.name || me() } };
  }
  if (st.mode === "github") {
    const t = curThread();
    if (!t) return undefined;
    const d = st.github.details.get(threadKey(t));
    return { key: threadKey(t), b: { project, kind: t.kind === "pr" ? "pull request" : "bug", ref: `#${t.number}`, title: t.title, detail: d?.body.slice(0, 1500), person: session.name || me() } };
  }
  return undefined;
}

/** Open Claude Code on the selected task, idea or bug: beside the studio in Rex, or as a command on your clipboard. */
async function workOn() {
  const w = workItem();
  if (!w) return;
  const open = st.agents.tracked.get(w.key);
  if (open && rex && st.agents.status.get(w.key)?.state !== "gone") {
    await rex.focus(open.block).catch(() => undefined);
    st.status = "Claude is already on it: switched to its pane.";
    return render();
  }
  const text = brief(w.b);
  if (!rex) {
    // The shared studio runs on the hub: Claude runs on your own computer, in your clone.
    out.write(osc52(claudeCommand(text)));
    st.status = "Copied a Claude Code command for it: paste it in a terminal in your clone of the repo.";
    return render();
  }
  const repo = st.project.cfg?.repo ?? sources.find(srcId)?.repo ?? process.cwd();
  st.status = "Opening Claude Code on it…";
  render();
  try {
    // A task is claimed for whoever opens Claude on it, so the team sees it's taken.
    if (w.ion && work && atLeast(session.role, "dev") && !w.ion.holders.some((h) => h.holder === work!.holder)) await work.claim(w.ion.id).catch(() => undefined);
    const block = await rex.openClaude({ label: `Claude · ${w.b.title.slice(0, 40)}`, cwd: repo, brief: text });
    st.agents.tracked.set(w.key, { block, title: w.b.title });
    saveAgents();
    st.status = `Claude Code is on “${w.b.title.slice(0, 40)}”; the studio follows its status.`;
    void loadProject();
  } catch (e) {
    st.status = `Couldn't open Claude Code: ${(e as Error).message}`;
  }
  render();
}

/** Follow the Claude panes: their status, a notification when one needs you or finishes. */
async function pollAgents() {
  if (!rex) return;
  let needsYou = "";
  for (const [key, a] of st.agents.tracked) {
    const was = st.agents.status.get(key);
    const now = await rex.status(a.block).catch(() => undefined);
    if (!now) continue;
    st.agents.status.set(key, now);
    if (now.state === "gone") {
      st.agents.tracked.delete(key);
      saveAgents();
      continue;
    }
    if (now.state === "blocked") needsYou = a.title;
    if (was && was.state !== now.state) {
      if (now.state === "blocked") out.write(notify("Claude needs you", `${a.title}: ${now.msg || now.kind || "waiting"}`));
      else if (was.state === "working" && (now.state === "idle" || now.state === "done")) out.write(notify("Claude stopped", `${a.title}${now.msg ? `: ${now.msg}` : ""}`));
      else if (now.state === "error") out.write(notify("Claude hit an error", a.title));
    }
  }
  if (needsYou) studioStatus("blocked", `Claude needs you on “${needsYou.slice(0, 60)}”`, { kind: "permission" });
  else if (lastStatus.startsWith("blocked")) studioStatus("idle", "");
  if (["claims", "features", "github"].includes(st.mode)) render();
}

const AGENT_COLOR: Record<string, string> = { working: C.amber, blocked: C.red, error: C.red, idle: C.muted, done: C.green, gone: C.dim };
const AGENT_WORD: Record<string, string> = { working: "working", blocked: "waiting on you", error: "hit an error", idle: "idle", done: "done", gone: "closed" };

/** The line that says a Claude pane is on this item, if one is. */
function agentLine(key: string): string[] {
  const a = st.agents.tracked.get(key);
  if (!a) return rex ? [`${fg(C.dim)}w: work on it with Claude Code, beside the studio${RESET}`] : [`${fg(C.dim)}w: copy a Claude Code command for it${RESET}`];
  const s = st.agents.status.get(key);
  return [`${fg(s ? AGENT_COLOR[s.state] : C.muted)}● Claude ${s ? AGENT_WORD[s.state] : "starting"}${s?.msg ? `: ${s.msg}` : ""}${RESET}  ${fg(C.dim)}w: go to its pane${RESET}`];
}

// ---------- live ----------

function liveConnect() {
  const old = st.live.sock;
  st.live.sock = undefined;
  old?.destroy();
  const [host, port] = [st.live.target.slice(0, st.live.target.lastIndexOf(":")), Number(st.live.target.slice(st.live.target.lastIndexOf(":") + 1))];
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
    st.live.status = `"${st.live.target}" isn't a game's address: give host:port, like 127.0.0.1:7777.`;
    return render();
  }
  st.live.screen = new LiveScreen();
  st.live.status = `Connecting to ${st.live.target}…`;
  const sock = net.connect({ host, port }, () => (st.live.status = `Connected to ${st.live.target}`));
  st.live.sock = sock;
  let buf = "";
  const decoder = new StringDecoder("utf8");
  sock.on("data", (b) => {
    buf += decoder.write(b);
    if (buf.length > MAX_LINE * 2) return sock.destroy();
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      try {
        st.live.screen.apply(parseLive(line));
      } catch (e) {
        st.live.status = `Dropped: ${(e as Error).message}`;
        sock.destroy();
        return;
      }
    }
    if (st.mode === "live") drawPreview(), drawInspector();
  });
  sock.on("error", (e) => {
    if (st.live.sock === sock) st.live.status = `Can't reach ${st.live.target}: ${e.message}`;
  });
  sock.on("close", () => {
    if (st.live.sock !== sock) return;
    st.live.sock = undefined;
    if (!/^(Dropped|Can't)/.test(st.live.status)) st.live.status = "The game closed the stream.";
    render();
  });
}

// ---------- pictures ----------

function previewPic(): { pic?: Pic; key?: string } {
  try {
    return makePreview();
  } catch (e) {
    st.status = `Can't draw this: ${(e as Error).message}`;
    return {};
  }
}

function makePreview(): { pic?: Pic; key?: string } {
  const L = layout();
  const a = st.loaded?.assets;
  if (!a) return {};
  switch (st.mode) {
    case "assets": {
      const an = curAnim();
      if (!an) return {};
      const box = animBox(an);
      const v = Math.min(st.asset.variant, an.frames.length - 1);
      if (st.asset.sheet) {
        // The contact sheet: every frame of the plate, in rows that fit the pane.
        const n = an.frames[v].length;
        const across = Math.max(1, Math.min(n, Math.floor((L.preview.cols * (caps.kitty ? caps.cellW : 1)) / (box.w * 2))));
        const down = Math.ceil(n / across);
        const zoom = fitZoom(caps, L.preview, box.w * across, box.h * down, 8);
        const cell = (f: number) => animPicture(a, an, { variant: v, frame: f, zoom, mirror: st.asset.mirror, onion: false, ground: st.asset.ground }, box);
        const cw = box.w * zoom;
        const ch = box.h * zoom;
        guardPixels(cw * across, ch * down);
        const pic: Pic = { w: cw * across, h: ch * down, rgb: new Uint8Array(cw * across * ch * down * 3).fill(24) };
        for (let f = 0; f < n; f++) {
          const p = cell(f);
          const x0 = (f % across) * cw;
          const y0 = Math.floor(f / across) * ch;
          for (let y = 0; y < ch; y++) pic.rgb.set(p.rgb.subarray(y * cw * 3, (y + 1) * cw * 3), ((y0 + y) * pic.w + x0) * 3);
          // A thin line between frames, and the current one marked.
          for (let y = 0; y < ch; y++) pic.rgb.set(f === st.asset.frame ? [119, 146, 198] : [48, 53, 63], ((y0 + y) * pic.w + x0) * 3);
        }
        return { pic, key: `sheet|${an.key}|${v}|${zoom}|${st.asset.frame}|${+st.asset.mirror}|${st.asset.ground}|${L.preview.cols}` };
      }
      const zoom = Math.max(1, fitZoom(caps, L.preview, box.w, box.h, 14) + st.asset.zoomDelta);
      const o = { variant: v, frame: st.asset.frame % an.frames[v].length, zoom, mirror: st.asset.mirror, onion: st.asset.onion, ground: st.asset.ground };
      return { pic: animPicture(a, an, o, box), key: `anim|${an.key}|${o.variant}|${o.frame}|${zoom}|${+o.mirror}|${+o.onion}|${o.ground}` };
    }
    case "scenes": {
      const s = curScene();
      if (!s) return {};
      const px = sceneFrames(s)[Math.min(st.scene.frame, s.count - 1)];
      if (st.scene.walk) {
        const z = st.scene.zoom;
        const vw = Math.min(s.w, Math.floor((L.preview.cols * (caps.kitty ? caps.cellW : 1)) / z));
        const vh = Math.min(s.h, Math.floor((L.preview.rows * (caps.kitty ? caps.cellH : 2)) / z));
        st.scene.camX = Math.max(0, Math.min(s.w - vw, st.scene.camX));
        st.scene.camY = Math.max(0, Math.min(s.h - vh, st.scene.camY));
        return { pic: sceneRegion(a, px, s.w, s.h, st.scene.camX, st.scene.camY, vw, vh, z), key: `walk|${s.key}|${st.scene.frame}|${st.scene.camX}|${st.scene.camY}|${z}|${vw}|${vh}` };
      }
      const zoom = fitZoom(caps, L.preview, s.w, s.h, 6);
      return { pic: scenePicture(a, px, s.w, s.h, zoom), key: `scene|${s.key}|${st.scene.frame}|${zoom}` };
    }
    case "palette": {
      const ramps = rampsOf();
      const pal = st.loaded!.manifest.palette;
      const longest = Math.max(...ramps.map((r) => r.colors.length));
      const cellPx = Math.max(4, Math.min(28, Math.floor((L.preview.cols * (caps.kitty ? caps.cellW : 1)) / (longest + 1)), Math.floor((L.preview.rows * (caps.kitty ? caps.cellH : 2)) / (ramps.length + 1))));
      const W = cellPx * longest;
      const H = cellPx * ramps.length;
      const pic: Pic = { w: W, h: H, rgb: new Uint8Array(W * H * 3).fill(13) };
      const selRamp = selected("palette")?.key;
      ramps.forEach((r, ri) =>
        r.colors.forEach((c, ci) => {
          const n = parseInt(pal[c].slice(1), 16);
          const rgb = [(n >> 16) & 255, (n >> 8) & 255, n & 255];
          const mark = r.name === selRamp && ci === st.palette.color;
          for (let y = 1; y < cellPx - 1; y++)
            for (let x = 1; x < cellPx - 1; x++) {
              const edge = mark && (y < 3 || x < 3 || y >= cellPx - 3 || x >= cellPx - 3);
              pic.rgb.set(edge ? [255, 255, 255] : rgb, ((ri * cellPx + y) * W + ci * cellPx + x) * 3);
            }
        }),
      );
      return { pic, key: `pal|${selRamp}|${st.palette.color}|${cellPx}` };
    }
    case "checks": {
      const f = st.findings[Number(selected("checks")?.key ?? -1)];
      const an = anims().find((x) => x.key === f?.asset);
      if (!an) return {};
      const box = animBox(an);
      const n = an.frames[0].length;
      const zoom = fitZoom(caps, L.preview, box.w * n, box.h, 8);
      const cw = box.w * zoom;
      guardPixels(cw * n, box.h * zoom);
      const pic: Pic = { w: cw * n, h: box.h * zoom, rgb: new Uint8Array(cw * n * box.h * zoom * 3) };
      for (let i = 0; i < n; i++) {
        const p = animPicture(a, an, { variant: 0, frame: i, zoom, mirror: false, onion: false, ground: "dark" }, box);
        const flagged = f.frames?.includes(i + 1);
        for (let y = 0; y < p.h; y++) pic.rgb.set(p.rgb.subarray(y * p.w * 3, (y + 1) * p.w * 3), (y * pic.w + i * cw) * 3);
        if (flagged) for (let x = 0; x < cw; x++) for (const y of [0, 1, p.h - 2, p.h - 1]) pic.rgb.set([238, 203, 106], (y * pic.w + i * cw + x) * 3);
      }
      return { pic, key: `check|${selected("checks")?.key}|${zoom}` };
    }
    case "diff": {
      const c = st.diff.result?.changes[Number(selected("diff")?.key ?? -1)];
      if (!c || c.status !== "changed" || !st.diff.before || !st.diff.after) return {};
      const top = c.top[st.diff.pick % Math.max(1, c.top.length)];
      if (!top) return {};
      const zoom = c.kind === "scene" ? 2 : 3;
      const pic = diffPicture(st.diff.before.assets, st.diff.after.assets, c.key, top.frame, top.variant, zoom);
      return pic ? { pic, key: `diff|${c.key}|${top.frame}|${top.variant}|${zoom}|${st.diff.from}|${st.diff.to}` } : {};
    }
    case "live": {
      const h = st.live.screen.hello;
      const px = st.live.screen.px;
      if (!h || !px) return {};
      const rgb = new Uint8Array(256 * 3);
      h.palette.forEach((hex, i) => {
        const n = parseInt(hex.slice(1), 16);
        rgb.set([(n >> 16) & 255, (n >> 8) & 255, n & 255], i * 3);
      });
      return { pic: scenePicture({ name: h.name, clear: h.clear ?? 255, rgb, colorNames: [], items: [] }, px, h.w, h.h, fitZoom(caps, L.preview, h.w, h.h, 6)) };
    }
    default:
      return {};
  }
}

let lastPreviewKey = "";
function drawPreview() {
  if (TEXT_MODES.has(st.mode) || st.help) return;
  if (st.mode === "world") return drawWorld();
  const L = layout();
  const { pic, key } = previewPic();
  // Unchanged pictures aren't sent again (live frames have no key and always are).
  if (key && key === lastPreviewKey) return;
  lastPreviewKey = key ?? "";
  out.write(`\x1b[?2026h${picture(caps, L.preview, pic, IMG, pngCache, key)}\x1b[?2026l`);
}

// ---------- text ----------

function timeline(s: VScene, width: number): string {
  const w = Math.max(10, width - 2);
  const cells = Array.from({ length: w }, () => "─");
  for (const m of s.markers) cells[Math.min(w - 1, Math.floor((m.frame / s.count) * w))] = "┬";
  const pos = Math.min(w - 1, Math.floor((st.scene.frame / s.count) * w));
  const loop = Math.min(w - 1, Math.floor((s.loopFrom / s.count) * w));
  return `${fg(C.dim)}├${cells.map((c, i) => (i === pos ? `${fg(C.cyan)}●${fg(C.dim)}` : i === loop && s.loopFrom ? `${fg(C.amber)}↺${fg(C.dim)}` : c)).join("")}┤${RESET}`;
}

function inspectorLines(): string[] {
  const a = st.loaded?.assets;
  switch (st.mode) {
    case "assets": {
      const an = curAnim();
      if (!an) return [st.loaded ? "Pick an animation." : ""];
      const v = Math.min(st.asset.variant, an.frames.length - 1);
      const f = an.frames[v][st.asset.frame % an.frames[v].length];
      const mine = st.findings.filter((x) => x.asset === an.key);
      return [
        `${BOLD}${an.groupName} · ${an.name}${RESET}  ${an.key}`,
        `frame ${st.asset.frame + 1}/${an.frames[v].length} · ${Math.round(an.secs * 1000)} ms each · ${an.loop ? "loops" : "plays once in the game"} · ${f.w} × ${f.h} px, anchor (${f.ax}, ${f.ay})`,
        `plate ${an.variants[v]} (${v + 1}/${an.variants.length}) · ground ${st.asset.ground}${st.asset.mirror ? " · facing left" : ""}${st.asset.onion ? " · onion skin" : ""}${st.asset.sheet ? " · contact sheet" : ""}${st.asset.playing ? "" : " · paused"}`,
        mine.length ? mine.map((x) => `${x.level === "error" ? fg(C.red) + "✗" : x.level === "warn" ? fg(C.amber) + "!" : fg(C.muted) + "·"} ${x.message}${x.frames ? ` (frame ${x.frames.join(", ")})` : ""}${RESET}`).join("  ") : `${fg(C.green)}✓ checks pass${RESET}`,
        `${fg(C.muted)}drawn in ${an.source ?? "(the source doesn't say)"} · c code · e editor${RESET}`,
      ];
    }
    case "scenes": {
      const s = curScene();
      if (!s) return [scenes().length ? "Pick a scene." : st.loaded ? `${fg(C.muted)}No scenes yet. Scenes come from a game's own art command (docs/spec/assets-1.md); Assets has what the scanner found.${RESET}` : ""];
      const L = layout();
      const here = [...s.markers].reverse().find((m) => m.frame <= st.scene.frame);
      return [
        `${BOLD}${s.name}${RESET}  ${(st.scene.frame / s.fps).toFixed(2)} s · frame ${st.scene.frame + 1}/${s.count} · ${s.fps} fps · ${s.w} × ${s.h}${st.scene.playing ? "" : " · paused"}`,
        timeline(s, L.inspector.cols),
        here ? `${fg(C.cyan)}${st.scene.tour ? "Tour: " : ""}${here.label}${RESET}` : s.markers.length ? "" : `${fg(C.muted)}No named moments; walk through it with w.${RESET}`,
        st.scene.walk ? `${fg(C.amber)}Walking: arrows pan · +/− zoom (${st.scene.zoom}×) · , . step a frame · camera at (${st.scene.camX}, ${st.scene.camY})${RESET}` : `${fg(C.muted)}[ ] previous/next moment · t tour · w walk through · shift ←→ a second${RESET}`,
        `${fg(C.muted)}drawn in ${s.source ?? "(the source doesn't say)"} · c code${RESET}`,
      ];
    }
    case "palette": {
      const r = rampsOf().find((x) => x.name === selected("palette")?.key);
      if (!r || !a) return [];
      const c = r.colors[Math.min(st.palette.color, r.colors.length - 1)];
      const users = anims()
        .map((an) => ({ key: an.key, n: an.frames.reduce((k, v) => k + v.filter((f) => f.px.includes(c)).length, 0) }))
        .filter((u) => u.n > 0)
        .sort((p, q) => q.n - p.n);
      const hex = st.loaded!.manifest.palette[c];
      return [
        `${BOLD}${a.colorNames[c] ?? `#${c}`}${RESET}  index ${c} · ${hex} ${bg(hex)}      ${RESET}`,
        users.length ? `used by ${users.length} animation${users.length === 1 ? "" : "s"}: ${users.slice(0, 6).map((u) => `${u.key} (${u.n} frames)`).join(", ")}${users.length > 6 ? ", …" : ""}` : `${fg(C.muted)}no sprite uses it (a scene may)${RESET}`,
        `${fg(C.muted)}←→ pick a color in the ramp · enter opens the first animation using it${RESET}`,
      ];
    }
    case "checks": {
      const f = st.findings[Number(selected("checks")?.key ?? -1)];
      if (!f) return [st.findings.length ? "" : `${fg(C.green)}✓ every check passes${RESET}`];
      return [`${BOLD}${f.asset}${RESET} · ${f.rule}`, f.message, f.frames ? `frames ${f.frames.join(", ")} (marked)` : "", `${fg(C.muted)}enter opens it in Assets${RESET}`];
    }
    case "diff": {
      const d = st.diff.result;
      if (!d) return [`${fg(C.muted)}Compare with :diff FROM [TO] (default HEAD → uncommitted changes). Press enter to run the default.${RESET}`];
      const c = d.changes[Number(selected("diff")?.key ?? -1)];
      if (!c) return [`No art changed between ${st.diff.from} and ${st.diff.to ?? "the uncommitted copy"}.`];
      const top = c.top[st.diff.pick % Math.max(1, c.top.length)];
      return [
        `${BOLD}${c.name}${RESET}  ${c.status} · ${c.changedFrames} of ${c.totalFrames} frames`,
        top ? `frame ${top.frame}${top.variant ? `, plate ${top.variant}` : ""}: ${top.changedPixels} px changed (${(st.diff.pick % c.top.length) + 1} of the ${c.top.length} biggest; ←→ for others)` : "",
        c.meta.length ? `${fg(C.amber)}also: ${c.meta.join(" · ")}${RESET}` : "",
        `${fg(C.muted)}left: ${st.diff.from} · middle: ${st.diff.to ?? "uncommitted"} · right: what changed, in magenta · enter opens it in Assets${RESET}`,
      ];
    }
    case "world":
      return worldLines();
    case "live": {
      const s = st.live.screen;
      const state = s.state ? Object.entries(s.state).map(([k, v]) => `${k} ${typeof v === "object" ? JSON.stringify(v) : String(v)}`).join(" · ") : "";
      return [
        `${BOLD}${s.hello?.name ?? "Live"}${RESET}${s.hello ? `  ${s.hello.w} × ${s.hello.h} · tick ${s.tick}` : ""}`,
        s.hello ? state : `${fg(C.muted)}Live shows a running game: its dev build streams its pixels and a little state.${RESET}`,
        ...s.events.slice(-2).map((e) => `${fg(C.muted)}${e}${RESET}`),
        `${fg(C.muted)}${st.live.status} · :live HOST:PORT · s saves a PNG${RESET}`,
      ];
    }
    default:
      return [];
  }
}

function drawInspector() {
  if (TEXT_MODES.has(st.mode) || st.help) return;
  const L = layout();
  const lines = inspectorLines();
  let s = "\x1b[?2026h";
  for (let r = 0; r < L.inspector.rows; r++) s += `${at(L.inspector.row + r, L.inspector.col)}${RESET}${fit(lines[r] ?? "", L.inspector.cols)}`;
  out.write(`${s}${RESET}\x1b[?2026l`);
}

function drawList() {
  const L = layout();
  const r = rows();
  const l = st.lists[st.mode];
  const height = L.list.rows;
  if (l.sel < l.top) l.top = l.sel;
  if (l.sel >= l.top + height) l.top = l.sel - height + 1;
  let s = "";
  for (let i = 0; i < height; i++) {
    const row = r[l.top + i];
    let text = "";
    if (row?.header) text = `${fg(row.color ?? mix(accent(), C.muted, 0.35))}${BOLD}${row.label}${RESET}`;
    else if (row) {
      const swatch = row.color && st.mode === "palette" ? `${bg(row.color)}  ${RESET} ` : "";
      const note = row.note ? ` ${fg(C.dim)}${row.note}${RESET}` : "";
      const label = row.color && st.mode !== "palette" ? `${fg(row.color)}${row.label}${RESET}` : row.label;
      const focused = st.mode !== "code" || st.code.pane === "files";
      text = l.top + i === l.sel ? `${bg(focused ? mix(accent(), C.panel, 0.62) : C.well)}${BOLD}${fg(accent())}▌${RESET}${bg(focused ? mix(accent(), C.panel, 0.62) : C.well)}${BOLD}${swatch}${label}${note}` : ` ${swatch}${label}${note}`;
    }
    s += `${at(L.list.row + i, 0)}${RESET}${fit(text, L.list.cols)}${RESET}`;
  }
  out.write(s);
}

function drawCode() {
  const L = layout();
  const c = st.code;
  // The outline takes the lower part of the list column.
  const outlineRows = Math.min(c.outline.length + 1, Math.floor(L.list.rows * 0.45));
  let s = "";
  if (outlineRows > 1) {
    const top = Math.max(0, Math.min(c.outSel - Math.floor(outlineRows / 2), c.outline.length - (outlineRows - 1)));
    s += `${at(L.list.row + L.list.rows - outlineRows, 0)}${RESET}${fit(`${fg(C.muted)}${BOLD}Outline of ${path.basename(c.file)}${RESET}`, L.list.cols)}`;
    for (let i = 0; i < outlineRows - 1; i++) {
      const sym = c.outline[top + i];
      const icon = sym ? { function: "ƒ", class: "◆", type: "τ", const: "≡", method: "·", enum: "∈" }[sym.kind] : "";
      const text = sym ? `${top + i === c.outSel && c.pane === "outline" ? bg(C.sel) : ""} ${fg(C.accent)}${icon}${RESET}${top + i === c.outSel && c.pane === "outline" ? bg(C.sel) : ""} ${sym.name} ${fg(C.dim)}${sym.line + 1}` : "";
      s += `${at(L.list.row + L.list.rows - outlineRows + 1 + i, 0)}${RESET}${fit(text, L.list.cols)}${RESET}`;
    }
  }
  const T = L.text;
  if (c.cursor < c.top) c.top = c.cursor;
  if (c.cursor >= c.top + T.rows - 1) c.top = c.cursor - T.rows + 2;
  const gutter = String(c.lines.length).length + 1;
  const state = { inComment: false };
  // Carry block-comment state from the lines above the window.
  for (let i = Math.max(0, c.top - 200); i < c.top; i++) highlight(c.lines[i] ?? "", state);
  s += `${at(T.row, T.col)}${RESET}${fit(`${BOLD}${c.file || "Pick a file"}${RESET}${fg(C.muted)}  ${c.lines.length} lines${c.search ? ` · search "${c.search}" (n/N)` : ""}${c.pane === "text" ? " · e opens your editor here" : ""}${RESET}`, T.cols)}`;
  for (let i = 0; i < T.rows - 1; i++) {
    const n = c.top + i;
    const line = c.lines[n];
    if (line === undefined) {
      s += `${at(T.row + 1 + i, T.col)}${RESET}${" ".repeat(T.cols)}`;
      continue;
    }
    const hit = c.search && line.toLowerCase().includes(c.search.toLowerCase());
    const num = `${fg(n === c.cursor ? C.ink : C.dim)}${String(n + 1).padStart(gutter - 1)} ${RESET}`;
    const body = highlight(line, state);
    const mark = n === c.cursor && c.pane === "text" ? bg(C.well) : hit ? bg("#2A2E1C") : "";
    s += `${at(T.row + 1 + i, T.col)}${RESET}${mark}${fit(`${num}${mark}${body.replaceAll(RESET, RESET + mark)}`, T.cols)}${RESET}`;
  }
  out.write(s);
}

function textPane(title: string, lines: string[], link?: string) {
  const T = layout().text;
  // The pane's header: a band in the tab's color with its glyph. A title with a page behind it (a pull request, a bug)
  // is a link: Rex opens it on the person's own computer.
  const band = `${bg(mix(accent(), C.panel, 0.45))}${fg("#FFFFFF")}${BOLD} ${THEME[st.mode].glyph} ${title.replace(/\x1b\[[\d;]*m/g, "")} `;
  const fitted = `${fit(band, T.cols)}${RESET}`;
  let s = `${at(T.row, T.col)}${RESET}${link ? osc8(link, fitted) : fitted}`;
  // Headings (lines that start bold) take the tab's color.
  lines = lines.map((l) => (l.startsWith(BOLD) ? `${fg(accent())}${l}` : l));
  for (let i = 0; i < T.rows - 1; i++) s += `${at(T.row + 1 + i, T.col)}${RESET}${fit(lines[i] ?? "", T.cols)}${RESET}`;
  out.write(s);
}

/** The overview as a dashboard: a big donut with its legend and the time to finish, then a row per phase. */
function drawOverview() {
  const T = layout().text;
  const cfg = st.project.cfg;
  if (!cfg) return textPane(`${BOLD}Overview${RESET}`, [`${fg(C.muted)}Add a "project" section to hub.json (refs, phases) to see the project's progress here.${RESET}`]);
  const ps = phases();
  const sum = (c: Partial<Record<State, number>>) => Object.values(c).reduce((n, x) => n + (x ?? 0), 0);
  const all: Partial<Record<State, number>> = {};
  for (const p of ps) for (const [k, n] of Object.entries(p.counts)) all[k as State] = (all[k as State] ?? 0) + (n ?? 0);
  const pick = curPhase("overview");
  const counts = pick ? pick.counts : all;
  const slices = (c: Partial<Record<State, number>>) => STATES.filter((x) => x !== "dropped").map((x) => ({ value: c[x] ?? 0, color: STATE_COLOR[x] }));
  // A donut of `rows` text rows, square in pixels, and how many columns that takes.
  const square = (rows: number) => (caps.kitty ? Math.max(2, Math.round((rows * caps.cellH) / caps.cellW)) : rows * 2);
  const px = (rows: number) => (caps.kitty ? rows * caps.cellH : rows * 2);
  let s = clearRegion(T);
  const title = pick ? `${pick.id === "none" ? "" : `P${pick.id} `}${pick.name}` : cfg.name;
  s += `${at(T.row, T.col)}${fit(`${BOLD}${title}${RESET}  ${counts.done ?? 0} of ${sum(counts)} tasks done · ${counts.active ?? 0} in progress · ${counts.blocked ?? 0} waiting`, T.cols)}`;

  const inf = st.info?.info;
  if (inf) s += `${at(T.row + 1, T.col)}${fit(`${fg(C.muted)}${[[inf.engine, inf.language].filter(Boolean).join(", "), cfg.description ?? inf.description, inf.run && `play ${inf.run}`, inf.test && `test ${inf.test}`].filter(Boolean).join(" · ")}${RESET}`, T.cols)}`;
  // The big donut, and its legend beside it.
  const bigRows = Math.max(6, Math.min(14, Math.floor((T.rows - 4) * 0.42)));
  const bigCols = square(bigRows);
  s += picture(caps, { row: T.row + 2, col: T.col + 1, cols: bigCols, rows: bigRows }, donut(slices(counts), px(bigRows)), OVERVIEW_IDS[0]);
  const lx = T.col + bigCols + 4;
  const lw = Math.max(10, T.col + T.cols - lx);
  const legend: string[] = [];
  for (const x of STATES.filter((y) => y !== "dropped")) {
    const n = counts[x] ?? 0;
    legend.push(`${fg(STATE_COLOR[x])}●${RESET} ${STATE_LABEL[x].padEnd(14)}${String(n).padStart(3)}  ${fg(C.muted)}${sum(counts) ? Math.round((n / sum(counts)) * 100) : 0}%${RESET}`);
  }
  legend.push("");
  const ests = (pick ? [pick] : ps).map((p) => st.project.estimates.get(`phase:${p.id}`)).filter((e): e is Estimate => !!e);
  const total = ests.length ? combine(ests) : undefined;
  if (total) {
    legend.push(`${BOLD}Time to finish${RESET}`, `about ${duration(total.p50)} of work`, `${fg(C.muted)}likely at most ${duration(total.p80)} (P80)${RESET}`);
    if (pick && ests[0]) legend.push(`${fg(C.muted)}BuildTime: ${ests[0].confidence}, ${ests[0].references} similar builds${RESET}`);
    else legend.push(`${fg(C.muted)}BuildTime, from your own build history${RESET}`);
  } else legend.push(`${fg(C.muted)}${st.project.estimating ? "BuildTime is estimating…" : buildtime ? "e asks BuildTime for estimates" : st.project.hint}${RESET}`);
  if (st.project.error) legend.unshift(`${fg(C.red)}${st.project.error}${RESET}`, "");
  legend.forEach((l, i) => i < bigRows && (s += `${at(T.row + 2 + i, lx)}${fit(l, lw)}`));

  // A row per phase: a small donut, then the name, a bar, the counts and the estimate.
  const top = T.row + 3 + bigRows;
  const rowH = 3;
  const smallCols = square(rowH);
  const fits = Math.max(0, Math.floor((T.row + T.rows - top) / rowH));
  const sel = selected("overview")?.key;
  ps.slice(0, fits).forEach((p, i) => {
    const y = top + i * rowH;
    s += picture(caps, { row: y, col: T.col + 1, cols: smallCols, rows: rowH }, donut(slices(p.counts), px(rowH)), OVERVIEW_IDS[1 + i]);
    const x = T.col + smallCols + 3;
    const w = Math.max(10, T.col + T.cols - x);
    const on = sel === `phase:${p.id}`;
    const e = st.project.estimates.get(`phase:${p.id}`);
    s += `${at(y, x)}${fit(`${on ? bg(C.sel) : ""}${BOLD}${p.id === "none" ? "" : `P${p.id} `}${p.name}${RESET}`, w)}`;
    s += `${at(y + 1, x)}${fit(`${bar(p.counts, Math.min(28, w - 26))}  ${p.counts.done ?? 0}/${sum(p.counts)} done${p.counts.active ? ` · ${p.counts.active} in progress` : ""}${p.counts.blocked ? ` · ${p.counts.blocked} waiting` : ""}`, w)}`;
    s += `${at(y + 2, x)}${fit(`${fg(C.muted)}${p.open.length ? eta(e) : "finished"}${RESET}`, w)}`;
  });
  // Donuts left from a longer list (or an earlier, taller pane) go.
  if (caps.kitty) for (const id of OVERVIEW_IDS.slice(1 + Math.min(ps.length, fits))) s += kittyDelete(id);
  out.write(s);
}

function phaseLines(): string[] {
  const p = curPhase("phases");
  if (!p) return [st.project.cfg ? "Pick a phase." : `${fg(C.muted)}No project in hub.json.${RESET}`];
  const T = layout().text;
  const e = st.project.estimates.get(`phase:${p.id}`);
  const lines = [
    `${bar(p.counts, Math.min(40, T.cols - 30))}  ${p.counts.done ?? 0} of ${p.ions.length} done · ${p.counts.active ?? 0} in progress · ${p.counts.blocked ?? 0} waiting`,
    `${BOLD}Time to finish:${RESET} ${p.open.length ? `${eta(e)}${e ? ` · ${e.confidence}, from ${e.references} similar builds` : ""}` : "nothing left"}`,
    "",
    `${BOLD}Tasks${RESET}`,
  ];
  for (const i of p.ions) {
    const est = ionEta(i);
    const who = i.holders.map((h) => h.holder.replace(/^(person|agent):/, "")).join(", ");
    lines.push(`${fg(STATE_COLOR[i.state])}${GLYPH[i.state]}${RESET} ${i.title}${who ? `  ${fg(C.amber)}held by ${who}${RESET}` : ""}${est && i.state !== "done" ? `  ${fg(C.muted)}~${duration(est.p50)}${RESET}` : ""}${i.children.length ? `  ${fg(C.muted)}${i.children.filter((c) => c.state === "done").length}/${i.children.length} sub-tasks${RESET}` : ""}`);
  }
  if (p.files.length) {
    lines.push("", `${BOLD}Files${RESET} (named by its tasks)`);
    for (const f of p.files) lines.push(`  ${fg(C.cyan)}${f}${RESET}`);
  }
  lines.push("", `${fg(C.muted)}enter opens this phase in Claims · e re-asks BuildTime${RESET}`);
  return lines;
}

function claimLines(): string[] {
  const i = curIon();
  if (!i) return [st.project.error ? `${fg(C.red)}${st.project.error}${RESET}` : "Pick a task."];
  const T = layout().text;
  const parent = i.parent ? st.project.flat.find((x) => x.id === i.parent) : undefined;
  const est = ionEta(i);
  const mine = i.holders.some((h) => h.holder === work?.holder);
  const lines = [
    `${fg(STATE_COLOR[i.state])}${GLYPH[i.state]} ${STATE_LABEL[i.state]}${RESET}${i.phase ? ` · phase ${i.phase}` : ""}${parent ? ` · sub-task of “${parent.title}”` : ""}`,
    i.holders.length ? `${fg(C.amber)}Held by ${i.holders.map((h) => `${h.holder}${h.until ? ` until ${new Date(h.until).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}` : ""}`).join(", ")}${RESET}${mine ? " (you)" : ""}` : `${fg(C.green)}Free to take${RESET}`,
    est ? `${BOLD}Estimate:${RESET} about ${duration(est.p50)} of work (P80 ${duration(est.p80)})` : `${fg(C.muted)}${buildtime ? "No estimate yet: e asks BuildTime" : st.project.hint}${RESET}`,
    "",
  ];
  if (i.nextAction) lines.push(`${BOLD}Next${RESET}`, ...wrap(i.nextAction, T.cols - 2).map((l) => `  ${l}`), "");
  if (i.children.length) {
    lines.push(`${BOLD}Sub-tasks${RESET}`);
    for (const c of i.children) lines.push(`  ${fg(STATE_COLOR[c.state])}${GLYPH[c.state]}${RESET} ${c.title}${c.holders.length ? `  ${fg(C.amber)}${c.holders.map((h) => h.holder).join(", ")}${RESET}` : ""}`);
    lines.push("");
  }
  if (i.files.length) lines.push(`${BOLD}Files${RESET}  ${i.files.join("  ")}`);
  if (i.cards.length) lines.push(`${BOLD}Cards${RESET}  ${i.cards.slice(0, 8).join("  ")}`);
  lines.push(`${fg(C.dim)}${i.id}${RESET}`, "", `${fg(C.muted)}c claim · u release · > next state · < back · b waiting · n new sub-task · N new task · e estimate${RESET}`);
  return lines;
}

function featureLines(): string[] {
  const f = curFeature();
  if (!f) return [st.features.error ? `${fg(C.red)}${st.features.error}${RESET}` : "Pick an idea, or n to add one."];
  const T = layout().text;
  const w = Math.max(20, T.cols - 4);
  const names = (xs: string[]) => (xs.length ? xs.slice(0, 8).join(", ") + (xs.length > 8 ? `, and ${xs.length - 8} more` : "") : "nobody yet");
  const plan = f.state === "backlog" ? `${fg(C.muted)}an idea, not in the plan yet${RESET}` : `${fg(STATE_COLOR[f.state])}${GLYPH[f.state]} in the plan: ${STATE_LABEL[f.state]}${RESET}`;
  const p = f.placement;
  const why = p.chosen ? `${fg(C.muted)}chosen by hand (:theme auto gives it back to the ranker)${RESET}` : p.because.length ? `${fg(C.muted)}from: ${p.because.join(", ")}${RESET}` : `${fg(C.muted)}no theme's words in it: :theme NAME files it${RESET}`;
  const runners = p.scores.filter((x) => x.theme !== p.theme).slice(0, 3);
  const lines = [
    `${fg(C.muted)}added by ${f.by}${RESET} · ${plan}`,
    `${fg(p.theme.color)}${BOLD}${p.theme.glyph} ${p.theme.name}${RESET} ${fg(C.dim)}${p.score ? `score ${p.score}` : ""}${RESET}  ${why}`,
    ...(runners.length ? [`${fg(C.dim)}  also near: ${runners.map((r) => `${r.theme.glyph} ${r.theme.name} ${r.score}`).join(" · ")}${RESET}`] : []),
    "",
    `${fg(C.green)}▲ ${f.likes} like it${RESET}  ${fg(C.muted)}${names(f.likedBy)}${RESET}`,
    `${fg(C.red)}▼ ${f.dislikes} don't${RESET}  ${fg(C.muted)}${names(f.dislikedBy)}${RESET}`,
    f.mine ? `${fg(C.amber)}You ${f.mine === 1 ? "like" : "don't like"} it.${RESET}` : `${fg(C.muted)}You haven't voted.${RESET}`,
    "",
  ];
  if (f.pitch) lines.push(`${BOLD}The idea${RESET}`, ...wrap(f.pitch, w).map((l) => `  ${l}`), "");
  lines.push(`${BOLD}Comments${RESET} ${fg(C.muted)}(${f.comments.length})${RESET}`);
  if (!f.comments.length) lines.push(`  ${fg(C.muted)}None yet: c to add one.${RESET}`);
  // Newest first, so the latest reply is in view.
  for (const c of [...f.comments].reverse()) {
    const when = new Date(c.at);
    lines.push(`  ${fg(C.cyan)}${c.by}${RESET} ${fg(C.dim)}${Number.isNaN(when.getTime()) ? "" : when.toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}${RESET}`);
    for (const l of wrap(c.text, w - 2)) lines.push(`    ${l}`);
  }
  lines.push("", `${fg(C.dim)}${f.id}${RESET}`, `${fg(C.muted)}l like · d dislike (again: take it back) · c comment · n new idea · > put it in the plan · :theme${RESET}`);
  return lines;
}

function threadLines(): string[] {
  const t = curThread();
  if (!github) return [`${fg(C.muted)}Add "github": "owner/repo" to hub.json to see its bugs and pull requests here, through your own gh.${RESET}`];
  if (!t) return [st.github.error ? `${fg(C.red)}${st.github.error}${RESET}` : "Pick a bug or pull request, or n to file a bug."];
  const T = layout().text;
  const w = Math.max(20, T.cols - 4);
  const d = st.github.details.get(threadKey(t));
  const when = (at: string) => {
    const x = new Date(at);
    return Number.isNaN(x.getTime()) ? "" : x.toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  };
  const lines = [
    `${t.kind === "pr" ? "Pull request" : t.labels.includes("bug") ? `${fg(C.red)}Bug${RESET}` : "Issue"} #${t.number} · ${t.state.toLowerCase()} · by ${fg(C.cyan)}${t.author}${RESET} · updated ${when(t.updatedAt)}`,
    t.labels.length ? `${fg(C.amber)}${t.labels.join(" · ")}${RESET}` : "",
  ];
  if (t.kind === "pr") lines.push(`${fg(C.muted)}branch${RESET} ${t.branch}  ${fg(C.muted)}checks${RESET} ${t.checks === "pass" ? `${fg(C.green)}passing${RESET}` : t.checks === "fail" ? `${fg(C.red)}failing${RESET}` : t.checks === "pending" ? "running" : "none"}${t.review ? `  ${fg(C.muted)}review${RESET} ${t.review.toLowerCase().replace(/_/g, " ")}` : ""}${t.draft ? `  ${fg(C.muted)}draft${RESET}` : ""}`);
  lines.push("");
  if (!d) lines.push(`${fg(C.muted)}Reading it…${RESET}`);
  else {
    const body = d.body.trim() ? d.body.split("\n").flatMap((l) => wrap(l, w)) : [`${fg(C.muted)}(no description)${RESET}`];
    lines.push(...body.slice(0, 40).map((l) => `  ${l}`), ...(body.length > 40 ? [`  ${fg(C.muted)}… o opens the rest on GitHub${RESET}`] : []), "");
    if (d.files?.length) {
      lines.push(`${BOLD}Files${RESET} ${fg(C.muted)}(${d.files.length})${RESET}`);
      for (const f of d.files.slice(0, 12)) lines.push(`  ${fg(C.green)}+${f.additions}${RESET} ${fg(C.red)}-${f.deletions}${RESET} ${f.path}`);
      lines.push("");
    }
    lines.push(`${BOLD}Comments${RESET} ${fg(C.muted)}(${d.comments.length})${RESET}`);
    for (const c of [...d.comments].reverse()) {
      lines.push(`  ${fg(C.cyan)}${c.author}${RESET} ${fg(C.dim)}${when(c.at)}${RESET}`);
      for (const l of c.body.split("\n").flatMap((x) => wrap(x, w - 2)).slice(0, 12)) lines.push(`    ${l}`);
    }
  }
  lines.push("", `${fg(C.muted)}n file a bug · c comment · o open on GitHub · R read again${RESET}`);
  return lines;
}

function drawHelp() {
  const L = layout();
  const lines = [
    `${BOLD}Studio keys${RESET}`,
    "Tab / Shift-Tab, or 1-9 and 0: the tabs (Live: Tab or :live) · ↑↓ pick · / filter · : command · r rebuild · q quit",
    "",
    `${BOLD}Overview${RESET} donuts per phase, BuildTime's time to finish · e re-asks BuildTime`,
    `${BOLD}Phases${RESET}  a phase's tasks, holders, files, estimates · enter opens it in Claims`,
    `${BOLD}Claims${RESET}  c claim · u release · > next state (ready → in progress → done) · < back · b waiting · n new sub-task · N new task · e estimate`,
    `${BOLD}Features${RESET} the Feature Dump by theme, most liked first · l like · d dislike · c comment · n new idea · > put it in the plan · :theme NAME (or auto)`,
    `${BOLD}Activity${RESET} the timeline: commits, tasks, ideas and comments, GitHub, newest first`,
    `${BOLD}GitHub${RESET}  bugs, then pull requests (through your own gh) · n file a bug · c comment · o open on GitHub · R read again`,
    `${BOLD}Assets${RESET}  ←→ step · space play · v plate · m face left · o onion skin · b ground · s contact sheet · +− zoom · c code · e editor`,
    `${BOLD}Scenes${RESET}  ←→ step (shift: a second) · [ ] moments · t guided tour · w walk through (arrows pan, +− zoom, , . step) · c code`,
    `${BOLD}Code${RESET}    ←→: files, outline, text · enter open/jump · ↑↓ PgUp PgDn move · / search, n N next · e your editor at the line`,
    `${BOLD}Palette${RESET} ←→ a color · enter opens the first animation using it`,
    `${BOLD}Checks${RESET}  enter opens the asset at its frame`,
    `${BOLD}Diff${RESET}    enter runs HEAD → uncommitted · ←→ biggest changed frames · :diff FROM [TO]`,
    `${BOLD}World${RESET}   an isometric arena with the game's character: WASD move · Space jump · C crouch · F shoot · E use · R new arena`,
    `${BOLD}Live${RESET}    enter connects · s saves a PNG · :live HOST:PORT`,
    "",
    `${BOLD}Commands${RESET}  :open ASSET · :at REF (art as a commit drew it; :at alone returns) · :diff FROM [TO] · :live HOST:PORT · :shot [FILE] · :task TITLE | NEXT · :sub TITLE · :feature TITLE | PITCH · :comment TEXT (on an idea, bug or PR) · :bug TITLE | WHAT HAPPENED · :source ID · :game [NAME] (switch games; ctrl+g for the next) · :layout minimal|standard|verbose [half|full] · :q`,
    "",
    `${fg(C.muted)}? or esc closes this${RESET}`,
  ];
  let s = `${picture(caps, L.preview, undefined, IMG)}`;
  for (let r = 0; r < L.text.rows; r++) s += `${at(L.text.row + r, L.text.col)}${RESET}${fit(lines[r] ?? "", L.text.cols)}`;
  out.write(s);
  lastPreviewKey = "";
}

let tabChangedAt = 0;
let lastTab = "";
const SPIN = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";
/** Something is under way (the status line ends in an ellipsis). */
const busy = () => st.status.endsWith("…");

/** The active tab's label, with a bright band sweeping across it after a switch and now and then. */
function shimmer(text: string, color: string, now: number): string {
  const since = now - tabChangedAt;
  const phase = since < 700 ? since / 700 : (now % 9000) < 900 ? (now % 9000) / 900 : -1;
  let out = `${fg("#0D0F15")}${BOLD}`;
  [...text].forEach((ch, j, all) => {
    const k = phase < 0 ? 0 : Math.max(0, 1 - Math.abs(j / all.length - (phase * 1.4 - 0.2)) * 5) * 0.6;
    out += `${bg(mix(color, "#FFFFFF", k))}${ch}`;
  });
  return `${out}${RESET}`;
}

/** The top row: the studio, the source, who's here, and the tabs in their colors. */
function drawHeader(now = performance.now()) {
  const L = layout();
  if (pane) {
    // A pane's band: its name on its color, then the project and what it holds, and the time.
    const name = (paneName ?? TITLES[st.mode]).toUpperCase();
    const count = rows().filter((r) => !r.header && r.key !== "none").length;
    const time = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
    const spin = busy() ? ` ${SPIN[Math.floor(now / 90) % SPIN.length]}` : "";
    const band = `${shimmer(` ${name} `, accent(), now)}${bg(mix(accent(), C.panel, 0.78))}${fg(C.ink)} ${st.project.cfg?.name ?? sources?.find(srcId)?.name ?? ""} · ${count} ${({ claims: "tasks", activity: "events", features: "ideas", github: "open", world: "schematics" } as Record<string, string>)[st.mode] ?? "items"}${spin}`;
    out.write(`\x1b[?2026h${at(0, 0)}${fit(band, L.cols - 6)}${bg(mix(accent(), C.panel, 0.78))}${fg(C.muted)}${time.padStart(6)}${RESET}\x1b[?2026l`);
    return;
  }
  const src = sources?.find(srcId);
  const keyOf = (i: number) => (i < 9 ? String(i + 1) : i === 9 ? "0" : "·");
  const label = (m: Mode, i: number) => ` ${THEME[m].glyph} ${keyOf(i)} ${TITLES[m]} `;
  const tab = (m: Mode, i: number) => (m === st.mode ? shimmer(label(m, i), THEME[m].color, now) : `${fg(mix(THEME[m].color, C.muted, 0.55))}${label(m, i)}${RESET}`);
  let tabs = MODES.map(tab).join("");
  // Too narrow for every tab: the current one, with its neighbors' names.
  if (MODES.reduce((n, m) => n + TITLES[m].length + 6, 0) > L.cols - 40) {
    const i = MODES.indexOf(st.mode);
    const prev = MODES[(i + MODES.length - 1) % MODES.length];
    const next = MODES[(i + 1) % MODES.length];
    tabs = `${fg(mix(THEME[prev].color, C.muted, 0.55))}‹ ${THEME[prev].glyph} ${TITLES[prev]} ${RESET}${tab(st.mode, i)}${fg(mix(THEME[next].color, C.muted, 0.55))} ${THEME[next].glyph} ${TITLES[next]} ›${RESET}`;
  }
  const commit = st.loaded?.built.commit ?? st.head;
  const here = session.shared ? ` · ${fg(C.green)}${session.name} (${session.role})${RESET}${fg(C.muted)}${presence.length ? ` · here: ${presence.map((p) => `${p.name} (${TITLES[p.mode]})`).join(", ")}` : " · nobody else here"}` : ` · ${caps.kitty ? "pixels" : "half blocks"}`;
  const spin = busy() ? `${fg(accent())}${SPIN[Math.floor(now / 90) % SPIN.length]}${RESET}` : `${fg(accent())}◆${RESET}`;
  const title = `${spin}${BOLD} ${session.shared ? "Terminal Studio" : "Studio"}${RESET}${fg(C.muted)} · ${gameHere ? `${gameHere.game.name} ${gameHere.index + 1}/${gameHere.all.length}` : (src?.name || st.project.cfg?.name || hubCfg?.name || "")} · ${st.at ? `at ${st.at}` : commit ? `${commit.slice(0, 7)}${commit.includes("+") ? "+" : ""}` : "…"}${here}${RESET}`;
  out.write(`\x1b[?2026h${at(0, 0)}${bg(C.panel)}${fit(`${title}  ${tabs}`, L.cols)}${RESET}\x1b[?2026l`);
}

/** The rule under the tabs, over the right side, in the tab's color: it sweeps in when the tab changes. */
function drawRule(now = performance.now()) {
  const L = layout();
  const width = L.cols - L.text.col;
  const grown = Math.min(1, (now - tabChangedAt) / 320);
  const n = Math.floor(width * (1 - (1 - grown) ** 3));
  let line = "";
  for (let j = 0; j < n; j++) line += `${fg(mix(accent(), C.panel, (j / width) * 0.85))}━`;
  out.write(`\x1b[?2026h${at(1, L.text.col)}${line}${RESET}${" ".repeat(width - n)}\x1b[?2026l`);
}

/** The header's animations: a sweep after a tab switch, a shimmer now and then, a spinner while busy. */
let lastChrome = 0;
function animateChrome(now: number) {
  const since = now - tabChangedAt;
  const sweeping = since < 750;
  const shining = (now % 9000) < 950;
  if (!(sweeping || shining || busy()) || now - lastChrome < 33) return;
  lastChrome = now;
  drawHeader(now);
  if (since < 400) drawRule(now);
}

function render() {
  const L = layout();
  const now = performance.now();
  if (st.mode !== lastTab) {
    lastTab = st.mode;
    tabChangedAt = now;
  }
  if (session.shared && st.mode !== lastBeatMode) beat();
  worldKeyboard(st.mode === "world" && !st.help && !st.input);
  if (st.mode === "world") void worldSprites().then(() => st.mode === "world" && drawInspector());
  if (rex && !pane && st.mode !== lastLabel) {
    lastLabel = st.mode;
    void rex.label(rex.block, `Studio · ${TITLES[st.mode]}`).catch(() => undefined);
  }
  drawHeader(now);
  let s = "\x1b[?2026h";
  const filter = st.lists[st.mode].filter;
  s += `${at(1, 0)}${RESET}${fit(filter ? `${fg(C.amber)} filter: ${filter}${RESET}` : "", L.list.cols)}`;
  out.write(s);
  drawList();
  if (caps.kitty && (st.mode !== "overview" || st.help)) out.write(OVERVIEW_IDS.map((id) => kittyDelete(id)).join(""));
  if (st.help) drawHelp();
  else if (TEXT_MODES.has(st.mode)) {
    out.write(kittyDelete(IMG));
    lastPreviewKey = "";
    if (st.mode === "overview") drawOverview();
    else if (st.mode === "code") drawCode();
    else if (st.mode === "phases") textPane(`${BOLD}${curPhase("phases") ? `P${curPhase("phases")!.id} ${curPhase("phases")!.name}` : "Phases"}${RESET}`, phaseLines());
    else if (st.mode === "activity") {
      const e = st.activity.events[Number(selected("activity")?.key?.slice(3) ?? -1)];
      textPane(`${BOLD}${e ? `${e.kind} · ${new Date(e.at).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}` : "Activity"}${RESET}`, e ? [...wrap(e.text, layout().text.cols - 2), "", `${fg(C.muted)}${e.detail}${RESET}`] : [`${fg(C.muted)}What happened in the game: commits, tasks, ideas and comments, GitHub. It refreshes every half minute.${RESET}`]);
    } else if (st.mode === "features") textPane(`${BOLD}${curFeature()?.title ?? "Feature Dump"}${RESET}`, [...(curFeature() ? agentLine(`idea:${curFeature()!.id}`) : []), ...featureLines()]);
    else if (st.mode === "github") textPane(`${BOLD}${curThread()?.title ?? (github ? `GitHub · ${github.repo}` : "GitHub")}${RESET}`, [...(curThread() ? agentLine(threadKey(curThread()!)) : []), ...threadLines()], curThread()?.url);
    else textPane(`${BOLD}${curIon()?.title ?? "Claims"}${RESET}`, [...(curIon() ? agentLine(`task:${curIon()!.id}`) : []), ...claimLines()]);
  }
  else {
    // A picture tab clears what a text tab (Code, Phases, Claims) left in its area before drawing.
    out.write(`${at(1, L.preview.col)}${RESET}${" ".repeat(L.preview.cols)}${clearRegion(L.preview)}`);
    lastPreviewKey = "";
    drawPreview();
    drawInspector();
  }
  drawRule(now);
  // The last row: the command or filter being typed, else the status.
  const bottom = st.input ? `${fg(C.amber)}${st.input.kind}${RESET}${st.input.text}█` : `${fg(C.muted)}${st.status}${RESET}`;
  out.write(`${at(L.rows - 1, 0)}${bg(C.panel)}${fit(bottom, L.cols)}${RESET}\x1b[?2026l`);
}

// ---------- keys ----------

/**
 * Show another game: the studio starts again on it (its tasks, art and settings are the game's), once this one has put the
 * terminal back. `key` names a game; `step` (1 or -1) goes to the next or the one before.
 */
function switchGame(key: string | undefined, step = 0): void {
  if (session.shared) {
    st.status = "The shared studio shows its host's first game.";
    return render();
  }
  if (!gameHere) {
    st.status = "This studio holds one game: ggd games add brings another.";
    return render();
  }
  const { all, index } = gameHere;
  const hit = step ? all[(index + step + all.length) % all.length] : all.find((g) => g.id === key?.toLowerCase() || g.name.toLowerCase() === key?.toLowerCase() || g.id.startsWith(key?.toLowerCase() ?? "\0"));
  if (!hit) {
    st.status = `No game "${(key ?? "").slice(0, 30)}". Games: ${all.map((g) => g.id).join(", ")}`;
    return render();
  }
  if (hit.id === gameHere.game.id) {
    st.status = `${hit.name} is the game open.`;
    return render();
  }
  // The supervisor (ggd studio) starts the next studio once this one has exited and put the terminal back.
  if (!requestSwitch(hit.id, supervision)) {
    st.status = "Switching games needs the studio started by ggd studio.";
    return render();
  }
  process.exit(SWITCH_EXIT);
}

function command(text: string) {
  const [cmd, ...rest] = text.trim().split(/\s+/);
  const arg = rest.join(" ");
  switch (cmd) {
    case "q":
    case "quit":
      return process.exit(0);
    case "open":
      if (!selectKey(arg.startsWith("scene") ? "scenes" : "assets", arg.replace(/^scene:/, "scene/"))) st.status = `No asset "${arg}".`;
      break;
    case "at": {
      if (arg && !may("dev", "Building the art at a commit")) return;
      if (!sources.find(srcId)) return void (st.status = noArt());
      const was = st.at;
      st.at = arg || undefined;
      void reload().then(() => {
        if (st.loaded?.built && st.at && !st.status.startsWith("Viewing")) st.at = was;
      });
      return;
    }
    case "diff":
      void runDiff(rest[0] ?? "HEAD", rest[1]);
      return;
    case "source": {
      // Which art the studio shows (hub.json's sources; the first is the default).
      const next = sources.find(arg);
      if (!next) {
        st.status = sources.list().length ? `Sources: ${sources.list().map((x) => `${x.id}${x.id === srcId ? " (showing)" : ""}`).join(", ")}` : noArt();
        break;
      }
      srcId = next.id;
      st.at = undefined;
      st.diff.result = undefined;
      void listCode(next.repo, next.paths).then((files) => ((st.code.files = files), (st.code.file = ""), render()), () => undefined);
      void reload();
      return;
    }
    case "live":
      if (arg) {
        const target = arg.includes(":") ? arg : `127.0.0.1:${arg}`;
        // The shared studio connects only to the games its hub.json lists: never anywhere someone types.
        if (session.shared && !(sharedLive().includes(target))) {
          st.status = `The shared studio watches only ${sharedLive().join(", ")}.`;
          break;
        }
        st.live.target = target;
      }
      st.mode = "live";
      liveConnect();
      break;
    case "shot": {
      const { pic } = previewPic();
      if (!pic) st.status = "Nothing to save in this mode.";
      else {
        // In the shared studio a picture goes in the hub's shots folder, under a name it makes: never a path typed here.
        const file = session.shared ? path.join(shotsDir, `${me().replace(/[^\w.-]/g, "-")}-${st.mode}-${Date.now()}.png`) : path.resolve(arg || path.join(os.tmpdir(), `studio-${st.mode}-${Date.now()}.png`));
        if (session.shared) {
          fs.mkdirSync(shotsDir, { recursive: true });
          // The hub keeps the newest 200.
          const old = fs.readdirSync(shotsDir).sort().slice(0, -199);
          for (const f of old) fs.rmSync(path.join(shotsDir, f), { force: true });
        }
        fs.writeFileSync(file, png(pic), session.shared ? { flag: "wx" } : {});
        st.status = `Saved ${session.shared ? `${path.basename(file)} in the hub's shots` : file}`;
      }
      break;
    }
    case "help":
      st.help = true;
      break;
    case "task": {
      // A top-level task: in the phase of the one selected, or in none.
      if (!may("dev", "Adding a task")) return;
      if (!work || !st.project.cfg) st.status = "No project in hub.json.";
      else if (!arg) st.status = "Give the task a title: :task TITLE | what's next";
      else {
        const [title, ...next] = arg.split("|");
        const phase = curIon()?.phase ?? (curPhase()?.id !== "none" ? curPhase()?.id : undefined);
        const refs = [...st.project.cfg.refs, ...(phase ? [`phase:${phase}`] : [])];
        st.mode = "claims";
        void act(`Adding “${title.trim().slice(0, 40)}”`, async () => selectAfter(await work!.open(title, refs, "ready", next.join("|").trim() || undefined)));
        return;
      }
      break;
    }
    case "sub": {
      if (!may("dev", "Adding a task")) return;
      const parent = curIon();
      if (!work || !st.project.cfg) st.status = "No project in hub.json.";
      else if (!parent) st.status = "Pick a task in Claims first.";
      else if (!arg) st.status = "Give the sub-task a title: :sub TITLE";
      else {
        const refs = [...st.project.cfg.refs, `parent:${parent.id}`, ...(parent.phase ? [`phase:${parent.phase}`] : [])];
        void act(`Adding a sub-task to “${parent.title.slice(0, 40)}”`, () => work!.open(arg, refs, "ready"));
        return;
      }
      break;
    }
    case "feature": {
      if (!may("dev", "Adding an idea")) return;
      if (!dump) st.status = "No project in hub.json.";
      else if (!arg) st.status = "Name the idea: :feature a weapon crafting system | what it is and why";
      else {
        const [title, ...pitch] = arg.split("|");
        st.mode = "features";
        void feedback(`Adding “${title.trim().slice(0, 40)}” to the Feature Dump`, async () => {
          const id = await dump!.add(title, me(), pitch.join("|"));
          await loadFeatures();
          selectKeyQuiet("features", id);
        });
        return;
      }
      break;
    }
    case "bug": {
      if (!github) st.status = 'Add "github": "owner/repo" to hub.json first.';
      else if (!arg) st.status = "Say what's wrong: :bug TITLE | what happened, and how to make it happen";
      else {
        const [title, ...body] = arg.split("|");
        st.mode = "github";
        void feedback(`Filing “${title.trim().slice(0, 40)}” on ${github.repo}`, async () => {
          const n = await github!.fileBug(title, body.join("|").trim());
          await loadGitHub();
          selectKeyQuiet("github", `issue:${n}`);
        });
        return;
      }
      break;
    }
    case "game": {
      // Which game the studio shows (a studio can hold several): :game lists them, :game NAME switches.
      if (!gameHere) {
        st.status = "This studio holds one game: ggd games add brings another.";
        break;
      }
      if (!arg) {
        st.status = `Games: ${gameHere.all.map((g, i) => `${i === gameHere!.index ? "▸" : ""}${g.name}`).join(", ")}. :game NAME switches (ctrl+g for the next)`;
        break;
      }
      return switchGame(arg);
    }
    case "layout":
    case "window": {
      // The workspace's look: saved, then the workspace opens again with it (on this computer, in Rex).
      const now = loadSettings();
      const words = rest.map((w) => w.toLowerCase());
      const layout = words.find((w): w is LayoutName => (LAYOUT_NAMES as readonly string[]).includes(w));
      const window = words.find((w): w is WindowMode => (WINDOW_MODES as readonly string[]).includes(w)) ?? (words.includes("50/50") ? "half" : words.includes("full-scale") ? "full" : undefined);
      if (!layout && !window) {
        st.status = `Workspace: ${now.layout ?? "not set up yet"}, ${now.window === "full" ? "a full window" : now.window === "half" ? "50/50 beside you" : "no window mode yet"}. :layout minimal|standard|verbose [half|full] · :window half|full`;
        break;
      }
      if (session.shared || !process.env.REX_BLOCK) {
        st.status = "The workspace opens in Rex on your own computer: run :layout there.";
        break;
      }
      saveSettings({ ...(layout ? { layout } : {}), ...(window ? { window } : {}) });
      st.status = `Reopening your workspace: ${layout ?? now.layout ?? "standard"}, ${(window ?? now.window) === "full" ? "a full window" : "50/50 beside you"}…`;
      render();
      // The workspace builds the new layout first, then closes the old one, this pane included if it's one of them.
      const [reopen, ...reopenArgs] = selfArgv(["workspace", "--reopen", ...(flag("--config") ? ["--config", flag("--config")!] : [])]);
      spawn(reopen, reopenArgs, { detached: true, stdio: "ignore" }).unref();
      return;
    }
    case "theme": {
      if (!may("dev", "Filing an idea under a theme")) return;
      const f = curFeature();
      const t = arg === "auto" ? undefined : findTheme(arg);
      if (!dump) st.status = "No project in hub.json.";
      else if (st.mode !== "features" || !f) st.status = "Pick an idea in Features first.";
      else if (!arg || (arg !== "auto" && !t)) st.status = `Themes: ${THEMES.map((x) => x.id).join(", ")}, or auto`;
      else return void feedback(t ? `Filing it under ${t.name}` : "Handing it back to the ranker", () => dump!.setTheme(f.id, me(), t?.id ?? ""));
      break;
    }
    case "comment": {
      if (st.mode === "github") {
        // Comments go out under the owner's GitHub sign-in: devs only (anyone can file a bug).
        if (!may("dev", "Commenting on GitHub")) return;
        const t = curThread();
        if (!github || !t) st.status = "Pick a bug or pull request first.";
        else if (!arg) st.status = "Say something: :comment TEXT";
        else
          return void feedback(`Commenting on #${t.number}`, async () => {
            await github!.comment(t, arg);
            await loadThread(true);
          });
        break;
      }
      const f = curFeature();
      if (!dump) st.status = "No project in hub.json.";
      else if (st.mode !== "features" || !f) st.status = "Pick an idea in Features, or a bug or pull request in GitHub, first.";
      else if (!arg) st.status = "Say something: :comment TEXT";
      else return void feedback(`Commenting on “${f.title.slice(0, 40)}”`, () => dump!.comment(f.id, me(), arg));
      break;
    }
    default:
      st.status = `Unknown command "${cmd}". Press ? for help.`;
  }
  render();
}

function stepAsset(d: number) {
  const an = curAnim();
  if (!an) return;
  const n = an.frames[0].length;
  st.asset.playing = false;
  st.asset.frame = (st.asset.frame + d + n) % n;
  st.asset.t = st.asset.frame * an.secs;
}
function stepScene(d: number) {
  const s = curScene();
  if (!s) return;
  st.scene.playing = false;
  st.scene.tour = false;
  st.scene.frame = Math.max(0, Math.min(s.count - 1, st.scene.frame + d));
  st.scene.t = st.scene.frame / s.fps;
}
function toMarker(d: number) {
  const s = curScene();
  if (!s || !s.markers.length) return;
  const m = d > 0 ? s.markers.find((x) => x.frame > st.scene.frame) : [...s.markers].reverse().find((x) => x.frame < st.scene.frame);
  const target = m ?? (d > 0 ? s.markers[0] : s.markers[s.markers.length - 1]);
  st.scene.frame = target.frame;
  st.scene.t = target.frame / s.fps;
}

function onKey(k: Key) {
  // Typing a command or a filter.
  if (st.input) {
    const inpState = st.input;
    if (k.name === "esc") {
      if (inpState.kind === "/") st.lists[st.mode].filter = "";
      st.input = undefined;
    } else if (k.name === "enter") {
      st.input = undefined;
      if (inpState.kind === ":") return command(inpState.text);
      if (st.mode === "code" && st.code.pane === "text") {
        st.code.search = inpState.text;
        st.lists.code.filter = "";
        findNext(1);
      }
    } else if (k.name === "backspace") inpState.text = inpState.text.slice(0, -1);
    else if (k.name === "char" && !k.ctrl && k.ch) inpState.text += k.ch;
    if (inpState.kind === "/" && st.input && !(st.mode === "code" && st.code.pane === "text")) {
      st.lists[st.mode].filter = inpState.text;
      st.lists[st.mode].sel = 0;
      selected();
    }
    return render();
  }
  if (st.help && (k.name === "esc" || k.ch === "?")) return (st.help = false), render();
  const ch = k.name === "char" ? k.ch : undefined;
  if (k.ctrl && ch === "c") process.exit(0);
  if (k.ctrl && ch === "g" && !pane) return switchGame(undefined, 1);
  if (ch === "q") process.exit(0);
  const goTo = (m: Mode) => {
    st.mode = m;
    st.help = false;
    // GitHub is read when its tab opens, at most once a minute.
    if ((m === "github" || m === "activity") && github && Date.now() - st.github.at > 60_000) void loadGitHub().then(() => loadActivity());
    if (st.mode === "code" && !st.code.file) {
      const first = rows("code").find((r) => !r.header);
      if (first) selectKey("code", first.key);
    }
    render();
  };
  if (!pane && (k.name === "tab" || k.name === "backtab")) return goTo(MODES[(MODES.indexOf(st.mode) + (k.name === "tab" ? 1 : MODES.length - 1)) % MODES.length]);
  if (!pane && ch && /^[0-9]$/.test(ch)) return goTo(MODES[ch === "0" ? 9 : Number(ch) - 1]);
  if (ch === "?") return (st.help = !st.help), render();
  if (ch === ":") return (st.input = { kind: ":", text: "" }), render();
  if (ch === "/") return (st.input = { kind: "/", text: st.mode === "code" && st.code.pane === "text" ? "" : st.lists[st.mode].filter }), render();
  if (ch === "r") return void (may("dev", "Rebuilding") && reload(true));
  if (k.name === "esc") {
    st.lists[st.mode].filter = "";
    return render();
  }

  // The code mode has three panes.
  if (st.mode === "code") return codeKey(k);
  if (ch === "w" && (st.mode === "claims" || st.mode === "features" || st.mode === "github")) return void workOn();
  if (st.mode === "github") {
    if (k.name === "up" || ch === "k") return move(-1), render(), void loadThread();
    if (k.name === "down" || ch === "j") return move(1), render(), void loadThread();
    if (k.name === "pgup" || k.name === "pgdn") return move(k.name === "pgup" ? -10 : 10), render(), void loadThread();
    if (ch === "n") return (st.input = { kind: ":", text: "bug " }), render();
    if (ch === "R") {
      st.github.details.clear();
      st.status = "Reading GitHub again…";
      return render(), void loadGitHub();
    }
    const t = curThread();
    if (!t) return;
    if (ch === "c" || k.name === "enter") return (st.input = { kind: ":", text: "comment " }), render();
    if (ch === "o" && t.url && session.shared) {
      st.status = t.url;
      return render();
    }
    if (ch === "o" && t.url) {
      // Only the repo's own GitHub pages (checked when listed), opened as an argument, never through a shell.
      spawn(process.platform === "darwin" ? "open" : "xdg-open", [t.url], { stdio: "ignore", detached: true }).unref();
      st.status = `Opened #${t.number} in your browser.`;
      return render();
    }
    return;
  }
  if (st.mode === "features") {
    if (k.name === "up" || ch === "k") return move(-1), render();
    if (k.name === "down" || ch === "j") return move(1), render();
    if (k.name === "pgup" || k.name === "pgdn") return move(k.name === "pgup" ? -10 : 10), render();
    if (ch === "n") return void (may("dev", "Adding an idea") && ((st.input = { kind: ":", text: "feature " }), render()));
    const f = curFeature();
    if (!f || !dump) return;
    // Pressing the vote you already gave takes it back.
    if (ch === "l" || ch === "+") return void feedback(f.mine === 1 ? "Taking back your like" : "Liking it", () => dump!.vote(f.id, me(), f.mine === 1 ? 0 : 1));
    if (ch === "d" || ch === "-") return void feedback(f.mine === -1 ? "Taking back your dislike" : "Disliking it", () => dump!.vote(f.id, me(), f.mine === -1 ? 0 : -1));
    if (ch === "c" || k.name === "enter") return (st.input = { kind: ":", text: "comment " }), render();
    // Only an idea moves into the plan, and only a plan entry nobody has started moves back; the pitch stays.
    if ((ch === ">" || ch === "<") && !may("dev", "Changing the plan")) return;
    if (ch === ">" && work) {
      if (f.state !== "backlog") return (st.status = "It's in the plan already: move it on in Claims."), render();
      return void act(`Putting “${f.title.slice(0, 40)}” in the plan`, () => work!.move(f.id, "ready"));
    }
    if (ch === "<" && work) {
      if (f.state !== "ready") return (st.status = f.state === "backlog" ? "It's an idea already." : "Work on it has started: change it in Claims."), render();
      return void act(`Taking “${f.title.slice(0, 40)}” out of the plan`, () => work!.move(f.id, "backlog"));
    }
    return;
  }
  if (st.mode === "overview" || st.mode === "phases" || st.mode === "claims") {
    if (k.name === "up" || ch === "k") return move(-1), render();
    if (k.name === "down" || ch === "j") return move(1), render();
    if (k.name === "pgup" || k.name === "pgdn") return move(k.name === "pgup" ? -10 : 10), render();
    if (ch === "e") {
      if (!may("dev", "Asking BuildTime")) return;
      const i = st.mode === "claims" ? curIon() : undefined;
      if (i && buildtime) {
        st.status = `Asking BuildTime about “${i.title.slice(0, 50)}”…`;
        render();
        void buildtime.estimate(ionInput(i), true).then(
          (e) => (st.project.estimates.set(i.id, e), (st.status = `BuildTime: about ${duration(e.p50)} (P80 ${duration(e.p80)}), ${e.confidence}`), render()),
          (e) => {
            if (e instanceof Unavailable) (st.project.hint = e.message), (buildtime = undefined);
            st.status = e instanceof Unavailable ? e.message : `BuildTime: ${oneLine((e as Error).message)}`;
            render();
          },
        );
      } else if (!buildtime) st.status = st.project.hint || "BuildTime isn't set up.";
      else void estimatePhases(true);
      return render();
    }
    if (k.name === "enter" && st.mode !== "claims") {
      const p = curPhase();
      st.mode = "claims";
      const first = p?.ions[0];
      if (first) selectKeyQuiet("claims", first.id);
      return render();
    }
    if (st.mode === "claims" && work) {
      if (ch === "N") return (st.input = { kind: ":", text: "task " }), render();
      const i = curIon();
      if (!i) return;
      if ("cu><.,bn".includes(ch ?? "") && !may("dev", "Claiming and moving tasks")) return;
      const ladder: State[] = ["backlog", "ready", "active", "done"];
      const step = (d: number) => ladder[Math.max(0, Math.min(ladder.length - 1, (ladder.indexOf(i.state) < 0 ? 1 : ladder.indexOf(i.state)) + d))];
      if (ch === "c") return void act(`Claiming “${i.title.slice(0, 40)}”`, () => work!.claim(i.id));
      if (ch === "u") return void act(`Releasing “${i.title.slice(0, 40)}”`, () => work!.release(i.id));
      if (ch === ">" || ch === ".") return void act(`Moving to ${STATE_LABEL[step(1)]}`, () => work!.move(i.id, step(1)));
      if (ch === "<" || ch === ",") return void act(`Moving to ${STATE_LABEL[step(-1)]}`, () => work!.move(i.id, step(-1)));
      if (ch === "b") return void act("Marking it waiting", () => work!.move(i.id, "blocked"));
      if (ch === "n") return (st.input = { kind: ":", text: "sub " }), render();
    }
    return;
  }
  const walking = st.mode === "scenes" && st.scene.walk;
  if (!walking && (k.name === "up" || ch === "k")) return move(-1), render();
  if (!walking && (k.name === "down" || ch === "j")) return move(1), render();
  if (k.name === "pgup") return move(-10), render();
  if (k.name === "pgdn") return move(10), render();

  if (st.mode === "assets") {
    const an = curAnim();
    if (k.name === "left" || k.name === "right") stepAsset(k.name === "left" ? -1 : 1);
    else if (ch === " ") st.asset.playing = !st.asset.playing;
    else if (ch === "v" && an) st.asset.variant = (st.asset.variant + 1) % an.variants.length;
    else if (ch === "V" && an) st.asset.variant = (st.asset.variant - 1 + an.variants.length) % an.variants.length;
    else if (ch === "m") st.asset.mirror = !st.asset.mirror;
    else if (ch === "o") st.asset.onion = !st.asset.onion;
    else if (ch === "b") st.asset.ground = GROUNDS[(GROUNDS.indexOf(st.asset.ground) + 1) % GROUNDS.length];
    else if (ch === "s" || k.name === "enter") st.asset.sheet = !st.asset.sheet;
    else if (ch === "+" || ch === "=") st.asset.zoomDelta = Math.min(0, st.asset.zoomDelta + 1);
    else if (ch === "-") st.asset.zoomDelta--;
    else if (ch === "0") st.asset.zoomDelta = 0;
    else if (ch === "c" && an) return showCode(an.source, an.key), render();
    else if (ch === "e" && an?.source && !session.shared) {
      const lines = (() => {
        try {
          return readCode(sources.find(srcId)!.repo, an.source);
        } catch {
          return [];
        }
      })();
      const id = an.key.split("/").pop() ?? "";
      openEditor(an.source, Math.max(0, lines.findIndex((l) => l.includes(id))));
    } else return;
    return render();
  }

  if (st.mode === "scenes") {
    const s = curScene();
    if (walking && k.name === "up") st.scene.camY -= 8;
    else if (walking && k.name === "down") st.scene.camY += 8;
    else if (walking && k.name === "left") st.scene.camX -= k.shift ? 64 : 8;
    else if (walking && k.name === "right") st.scene.camX += k.shift ? 64 : 8;
    else if (walking && (ch === "," || ch === ".")) stepScene(ch === "," ? -1 : 1);
    else if (k.name === "left" || k.name === "right") stepScene((k.name === "left" ? -1 : 1) * (k.shift && s ? s.fps : 1));
    else if (ch === " ") (st.scene.playing = !st.scene.playing), (st.scene.tour = false);
    else if (ch === "[" || ch === "]") toMarker(ch === "[" ? -1 : 1);
    else if (ch === "t" && s?.markers.length) Object.assign(st.scene, { tour: !st.scene.tour, playing: true, frame: st.scene.tour ? st.scene.frame : s.markers[0].frame, t: st.scene.tour ? st.scene.t : s.markers[0].frame / s.fps });
    else if (ch === "w") Object.assign(st.scene, { walk: !st.scene.walk, zoom: Math.max(2, st.scene.zoom) });
    else if (walking && (ch === "+" || ch === "=")) st.scene.zoom = Math.min(12, st.scene.zoom + 1);
    else if (walking && ch === "-") st.scene.zoom = Math.max(1, st.scene.zoom - 1);
    else if (ch === "c" && s) return showCode(s.source, s.key), render();
    else return;
    return render();
  }

  if (st.mode === "palette") {
    const r = rampsOf().find((x) => x.name === selected("palette")?.key);
    if (r && (k.name === "left" || k.name === "right")) st.palette.color = Math.max(0, Math.min(r.colors.length - 1, st.palette.color + (k.name === "left" ? -1 : 1)));
    else if (r && k.name === "enter") {
      const c = r.colors[st.palette.color];
      const user = anims().find((an) => an.frames.some((v) => v.some((f) => f.px.includes(c))));
      if (user) selectKey("assets", user.key);
      else st.status = "No animation uses that color.";
    } else return;
    return render();
  }

  if (st.mode === "checks" && k.name === "enter") {
    const f = st.findings[Number(selected("checks")?.key ?? -1)];
    if (f && selectKey("assets", f.asset)) {
      st.asset.frame = Math.max(0, (f.frames?.[0] ?? 1) - 1);
      st.asset.playing = false;
    }
    return render();
  }

  if (st.mode === "diff") {
    const c = st.diff.result?.changes[Number(selected("diff")?.key ?? -1)];
    if (k.name === "enter" && !st.diff.result) return void runDiff("HEAD");
    if (c && (k.name === "left" || k.name === "right")) st.diff.pick = (st.diff.pick + (k.name === "left" ? -1 : 1) + c.top.length) % Math.max(1, c.top.length);
    else if (c && k.name === "enter" && st.at === undefined) selectKey(c.kind === "scene" ? "scenes" : "assets", c.key);
    else return;
    return render();
  }

  if (st.mode === "live") {
    if (k.name === "enter") st.live.sock ? (st.live.sock.destroy(), (st.live.status = "Disconnected.")) : liveConnect();
    else if (ch === "s") command("shot");
    else return;
    return render();
  }
}

function findNext(d: number) {
  const c = st.code;
  if (!c.search) return;
  const q = c.search.toLowerCase();
  for (let n = 1; n <= c.lines.length; n++) {
    const i = (c.cursor + d * n + c.lines.length * 2) % c.lines.length;
    if (c.lines[i].toLowerCase().includes(q)) {
      c.cursor = i;
      return;
    }
  }
  st.status = `"${c.search}" isn't in ${c.file}.`;
}

function codeKey(k: Key) {
  const c = st.code;
  const ch = k.name === "char" ? k.ch : undefined;
  if (k.name === "left" || k.name === "right") {
    // ←→ move between the panes: files, outline, text.
    const order: (typeof c.pane)[] = ["files", "outline", "text"];
    c.pane = order[Math.max(0, Math.min(2, order.indexOf(c.pane) + (k.name === "right" ? 1 : -1)))];
    if (c.pane === "outline" && !c.outline.length) c.pane = k.name === "right" ? "text" : "files";
    return render();
  }
  const T = layout().text;
  if (c.pane === "files") {
    if (k.name === "up" || ch === "k") move(-1);
    else if (k.name === "down" || ch === "j") move(1);
    else if (k.name === "pgup" || k.name === "pgdn") move(k.name === "pgup" ? -10 : 10);
    else if (k.name === "enter") c.pane = "text";
    else return;
  } else if (c.pane === "outline") {
    if (k.name === "up" || ch === "k") c.outSel = Math.max(0, c.outSel - 1);
    else if (k.name === "down" || ch === "j") c.outSel = Math.min(c.outline.length - 1, c.outSel + 1);
    else if (k.name === "enter" && c.outline[c.outSel]) {
      c.cursor = c.outline[c.outSel].line;
      c.top = Math.max(0, c.cursor - 3);
      c.pane = "text";
    } else return;
    // Moving in the outline follows in the text.
    if (c.outline[c.outSel]) {
      c.cursor = c.outline[c.outSel].line;
      c.top = Math.max(0, c.cursor - 3);
    }
  } else {
    if (k.name === "up" || ch === "k") c.cursor = Math.max(0, c.cursor - 1);
    else if (k.name === "down" || ch === "j") c.cursor = Math.min(c.lines.length - 1, c.cursor + 1);
    else if (k.name === "pgup") c.cursor = Math.max(0, c.cursor - (T.rows - 2));
    else if (k.name === "pgdn") c.cursor = Math.min(c.lines.length - 1, c.cursor + (T.rows - 2));
    else if (k.name === "home" || ch === "g") c.cursor = 0;
    else if (k.name === "end" || ch === "G") c.cursor = c.lines.length - 1;
    else if (ch === "n" || ch === "N") findNext(ch === "n" ? 1 : -1);
    else if (ch === "e" && c.file) openEditor(c.file, c.cursor);
    else if (k.name === "enter") c.pane = "files";
    else return;
  }
  render();
}

// ---------- the clock ----------

let last = performance.now();
function tick() {
  const now = performance.now();
  const dt = Math.min(0.1, (now - last) / 1000);
  last = now;
  animateChrome(now);
  if (st.mode === "world" && !st.help && !st.input) return worldStep(dt);
  if (st.help || !st.loaded) return;
  if (st.mode === "assets" && st.asset.playing && !st.asset.sheet) {
    const an = curAnim();
    if (!an) return;
    st.asset.t += dt;
    const n = an.frames[0].length;
    // Every animation repeats in the preview; one that plays once holds its last frame a moment first.
    const cycle = n * an.secs + (an.loop ? 0 : 0.6);
    const f = Math.min(n - 1, Math.floor((st.asset.t % cycle) / an.secs));
    if (f !== st.asset.frame) {
      st.asset.frame = f;
      drawPreview();
      drawInspector();
    }
  }
  if (st.mode === "scenes" && st.scene.playing) {
    const s = curScene();
    if (!s) return;
    st.scene.t += dt;
    let f = Math.floor(st.scene.t * s.fps);
    if (st.scene.tour) {
      // The tour plays from each moment to the next, then pauses a beat on the next moment's caption.
      const next = s.markers.find((m) => m.frame > st.scene.frame);
      if (next && f >= next.frame) {
        f = next.frame;
        st.scene.playing = false;
        st.scene.tourLeft = 1.2;
      }
    }
    if (f >= s.count) {
      f = s.loopFrom + ((f - s.loopFrom) % Math.max(1, s.count - s.loopFrom));
      st.scene.t = f / s.fps;
      if (st.scene.tour) st.scene.tour = false;
    }
    if (f !== st.scene.frame) {
      st.scene.frame = f;
      drawPreview();
      drawInspector();
    }
  }
  if (st.mode === "scenes" && st.scene.tour && !st.scene.playing) {
    st.scene.tourLeft -= dt;
    if (st.scene.tourLeft <= 0) st.scene.playing = true;
  }
}

// ---------- start ----------

async function main(): Promise<void> {
  if (!out.isTTY || !inp.isTTY) {
    console.error('The studio needs a terminal. In Rex: rex split -b "$REX_BLOCK" --split=right --ratio 60 -- ggd studio');
    // Which GlassGames the studio runs, for the joiner's ggd to compare with its own (src/setup.ts: studioVersionOf).
    console.error(`GlassGames studio ${version()}`);
    process.exit(2);
  }
  const cfgFile = flag("--config") ?? defaultConfig();
  let cfgAll = loadConfig(cfgFile);
  // A game that already exists and has nothing configured yet is filled from what its repo has (src/import): its name, art,
  // plan and thumbnail. Once, on the first open, with a deadline; ggd games import does it again on demand.
  if (!pane && !session.shared && !args.includes("--no-import")) {
    try {
      const all = gamesOf(cfgAll);
      const g = flag("--game") ? findGame(all, flag("--game")!) : lastGame(all);
      if (g.repo && !loadRecord(cfgAll.dataDir, g.id) && (!g.sources.length || !g.project?.phases.length)) {
        // A game that already has art commands of its own gets only its empty name and description filled.
        await Promise.race([autoImport(cfgFile, g.id, {}, { infoOnly: g.sources.length > 0 }), new Promise((r) => setTimeout(r, 25_000))]);
        cfgAll = loadConfig(cfgFile);
      }
    } catch {
      // the studio opens as it is
    }
  }
  // The studio shows one game of those it holds: --game, else the one this person opened last. A studio with one game
  // is that game's, as it has always been (src/studio/start.ts).
  const start = pickStart(cfgAll, { game: flag("--game"), shared: session.shared, mode: flag("--mode"), open: flag("--open"), pane: !!pane });
  const { game, cfg } = start;
  const gameList = start.all;
  if (game) gameHere = { game, index: start.index, all: gameList };
  if (start.theme) applyTheme(start.theme, C as unknown as Record<string, string>, THEME);
  hubCfg = cfg;
  {
    const g = (game ?? gamesOf(cfg)[0]) as Game;
    st.info = loadRecord(cfg.dataDir, g.id);
    // The header shows the repo's short commit when no art source gives one.
    const repo = g.repo ?? cfg.project?.repo;
    if (repo) {
      void (async () => {
        try {
          const head = (await runCapped(["git", "--no-optional-locks", "-C", repo, "rev-parse", "--short=7", "HEAD"], repo, { timeoutMs: 10_000, maxBytes: 1024 })).trim();
          const dirty = (await runCapped(["git", "--no-optional-locks", "-C", repo, "status", "--porcelain"], repo, { timeoutMs: 10_000, maxBytes: 1 << 20 })).trim();
          st.head = /^[0-9a-f]{7,40}$/.test(head) ? `${head}${dirty ? "+" : ""}` : "";
          if (ready) render();
        } catch {
          // not a git checkout
        }
      })();
      // Work the repo gained since the last import (a new checklist, an issue) is looked for again, in the background.
      if (st.info && st.info.mode !== "info" && !session.shared && !pane && !args.includes("--no-import") && Date.now() - Date.parse(st.info.importedAt) > 10 * 60_000) {
        void importGame({ config: cfgFile, game: g.id, thumbnail: false })
          .then((r) => {
            st.info = loadRecord(cfg.dataDir, g.id);
            if (r.config.phases.length) st.status = "New phases were imported: reopen the studio to see them.";
            void loadProject();
          })
          .catch(() => undefined);
      }
    }
  }
  shotsDir = path.join(cfg.dataDir, "shots");
  sources = new Sources(cfg);
  srcId = flag("--source") ?? cfg.sources[0]?.id ?? "";
  // A hub with no art source still opens (setup writes none for a game without an art command): tasks, the timeline,
  // GitHub and the world need no art. Only a source asked for by name must be there.
  const src = srcId ? sources.find(srcId) : undefined;
  if (srcId && !src) {
    console.error("No such source in hub.json.");
    process.exit(2);
  }
  inp.setRawMode(true);
  inp.resume();
  out.write("\x1b[?1049h\x1b[?25l\x1b[2J");
  caps = await probe2();
  for (const sig of ["SIGHUP", "SIGTERM", "SIGINT"] as const) process.on(sig, () => process.exit(0));
  process.on("exit", () => {
    worldKeyboard(false);
    out.write(`${caps.kitty ? kittyDeleteAll() : ""}${RESET}\x1b[?25h\x1b[?1049l`);
    try {
      inp.setRawMode(false);
    } catch {
      // Gone already.
    }
  });
  inp.on("data", (b: Buffer) => {
    const text = b.toString("utf8");
    if (st.mode === "world" && !st.input && !st.help) {
      for (const k of worldInput(text)) onKey(k);
      return;
    }
    for (const k of parseKeys(text)) onKey(k);
  });
  out.on("resize", () => {
    pngCache = new Map();
    out.write("\x1b[2J");
    render();
  });
  setInterval(tick, 1000 / 60);
  st.code.files = src ? await listCode(src.repo, src.paths).catch(() => []) : [];
  // Rex on this computer: Claude Code panes beside the studio, their status, and the studio's pane label.
  if (!process.env.STUDIO_PERSON) rex = await RexLocal.here();
  if (rex) {
    // Rex starts the studio again after a restart.
    const resume = osc7577(selfArgv(["studio", ...args.filter((a) => a !== "--no-watch")]), process.cwd());
    if (resume) out.write(resume);
    try {
      for (const a of JSON.parse(fs.readFileSync(path.join(cfg.dataDir, "agents.json"), "utf8")) as { key: string; block: string; title: string }[]) {
        if (typeof a.key === "string" && /^block:[0-9a-f-]{36}$/.test(a.block)) st.agents.tracked.set(a.key, { block: a.block, title: String(a.title).slice(0, 200) });
      }
    } catch {
      // None open yet.
    }
    setInterval(() => void pollAgents(), 3_000);
    process.on("exit", () => out.write(osc7501({ state: "clear", id: "studio" })));
  }
  // The shared studio reaches the owner's Mac only through the bridge, as the person at the keys.
  const bridge = session.shared && cfg.shared ? new BridgeClient(cfg.shared.bridge, fs.readFileSync(cfg.shared.tokenFile, "utf8").trim(), session.person, game?.id) : undefined;
  if (session.shared) {
    st.live.target = sharedLive()[0];
    // Who is here is per game: the games of one studio have their own people on their own tabs.
    presenceDir = path.join(cfg.dataDir, "presence", ...(game ? [game.id] : []));
    beat();
    setInterval(() => (beat(), render()), 5_000);
    process.on("exit", () => fs.rmSync(path.join(presenceDir, `${process.pid}.json`), { force: true }));
  }
  if (cfg.github) {
    github = bridge ? new BridgeGitHub(bridge, cfg.github) : new GitHubCli(cfg.github);
    if (st.mode === "github" || st.mode === "activity") void loadGitHub().then(() => loadActivity());
  }
  if (cfg.project) {
    st.project.cfg = cfg.project;
    if (!pane && !flag("--mode") && !flag("--open")) st.mode = "overview";
    work = bridge ? new BridgeWork(bridge) : workProvider(cfg, session.shared ? session.person : undefined);
    dump = new FeatureDump(work, new FileFeedback(path.join(cfg.dataDir, "features")), cfg.project.refs);
    myName = session.shared ? session.person : localName(cfg);
    buildtime = bridge ? new BridgeEstimator(bridge) : new BuildTime({ ...cfg.project.buildtime, cacheFile: path.join(cfg.dataDir, "buildtime.json") });
    void loadProject();
    // Claims change as people and agents work: look again every half minute (every ten seconds when shared).
    setInterval(() => void loadProject(), session.shared ? 10_000 : 30_000);
    // Someone else's like or comment shows at once.
    try {
      let t: NodeJS.Timeout | undefined;
      fs.mkdirSync(path.join(cfg.dataDir, "features"), { recursive: true });
      fs.watch(path.join(cfg.dataDir, "features"), () => {
        clearTimeout(t);
        t = setTimeout(() => void loadFeatures().then(() => st.mode === "features" && render()), 300);
      });
    } catch {
      // The ten-second look still catches it.
    }
  }
  // The game's own default tab, when nothing asked for another.
  if (start.tab) st.mode = start.tab;
  if (src) await reload();
  const open = flag("--open");
  if (open) selectKey(open.startsWith("scene") ? "scenes" : "assets", open.replace(/^scene:/, "scene/"));
  if (st.mode === "code") {
    const first = rows("code").find((r) => !r.header);
    if (first) selectKey("code", first.key);
  }
  ready = true;
  render();
  // Live: rebuild a moment after the source's files change (not while viewing a fixed commit).
  if (src && !args.includes("--no-watch")) {
    let timer: NodeJS.Timeout | undefined;
    const skip = /(^|[/\\])(\.git|node_modules|data|dist|build|bin|obj)([/\\]|$)/;
    try {
      fs.watch(src.repo, { recursive: true }, (_e, file) => {
        if (!file || skip.test(String(file)) || st.at) return;
        clearTimeout(timer);
        timer = setTimeout(() => {
          if (st.code.file) openFile(st.code.file, st.code.cursor, false);
          void reload(true);
        }, 700);
      });
    } catch {
      st.status = "Can't watch the source's folder; press r to rebuild.";
    }
  }
}

// The probe lives in term.ts; imported lazily so this file's top stays readable.
async function probe2(): Promise<Caps> {
  const { probe } = await import("./term.ts");
  return probe();
}

main().catch((e) => {
  out.write("\x1b[?25h\x1b[?1049l");
  console.error((e as Error).message);
  process.exit(1);
});
