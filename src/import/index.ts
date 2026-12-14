// Import a game that already exists into the studio: `ggd games import GAME`, and automatically when setup makes the
// config, when `ggd games add` adds a game, and when the studio opens a game that has nothing configured.
//
// It only fills what is empty and records what it made (record.ts), so a re-run updates its own entries and never a
// person's: a name or description they changed, a task they moved, an art command they set. It reads the repo and, when
// gh is signed in, GitHub (read only). It never writes to the repo or to GitHub; what it writes is the studio's own
// hub.json entries, task list, and data folder.
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig, parseConfig, type HubConfig } from "../config.ts";
import { findGame, gamesOf, readRaw, slugId, withGame, writeRaw, type Game, type Raw } from "../games.ts";
import { ensureThumb } from "../game_thumb.ts";
import { flatten, workProvider } from "../project/work.ts";
import { tidy, type Ion, type State } from "../project/provider.ts";
import { runCapped } from "../run.ts";
import { selfArgv } from "../self.ts";
import { githubCandidates, realGh, type GhResult, type GhRun, type PhaseCand, type TaskCand } from "./data.ts";
import type { GameInfo } from "./detect.ts";
import { type Gathered, type WorkerJob } from "./gather.ts";
import { loadRecord, saveRecord, type ImportRecord } from "./record.ts";
import { SCANNER_REV, scanArgs } from "./scan.ts";

export const ART_TASK_KEY = "art-command";
export const SPEC_URL = "https://github.com/ozx4/glassgames/blob/main/docs/spec/assets-1.md";

export interface ImportDeps {
  /** The worker's command and deadline (tests pass a stuck one to see it killed). */
  workerCommand?: (job: WorkerJob) => string[];
  workerTimeoutMs?: number;
  gh?: GhRun;
  /** Runs a program: for the optional screenshot. */
  run?: (cmd: string, args: string[], o: { timeoutMs: number; cwd?: string }) => Promise<{ ok: boolean; out: string; err: string }>;
  platform?: NodeJS.Platform;
  now?: () => number;
  /** The scanner as a source command (a test passes a fixed one). */
  scanCommand?: () => string[];
}

export interface ImportOptions {
  config: string;
  /** The game's id, name or folder; the studio's first game when left out. */
  game?: string;
  /** No GitHub, even if gh is signed in. */
  offline?: boolean;
  /** Report what would be imported; change nothing. */
  dryRun?: boolean;
  /** Try to capture a screenshot of the running game (see capture()). Never automatic: it runs the game. */
  screenshot?: boolean;
  /** Fill only the game's empty name and description: no art source, no tasks or phases (what the studio does on first open of a game that already has art commands). */
  infoOnly?: boolean;
  /** The thumbnail is redrawn from what was imported (off in tests that don't build art). */
  thumbnail?: boolean;
}

export interface ImportReport {
  game: string;
  name: string;
  repo: string;
  dryRun: boolean;
  info: GameInfo;
  /** What went into hub.json. */
  config: { name?: string; description?: string; source?: "added" | "updated" | "removed" | "kept"; phases: string[] };
  assets: { total: number; images: number; sheets: number; animated: number; fonts: number; audio: number; models: number; listed: number; mgcb: number; fromCache: number; capped: string[] };
  tasks: { added: number; updated: number; unchanged: number; keptYours: number; alreadyInPlan: number; fromMarkdown: number; fromGithub: number; files: number };
  github: { repo?: string; skipped?: string; issues: number };
  codeDrawn: { detected: boolean; task: "added" | "exists" | "none"; screenshot?: string };
  picture?: { from: string };
  /** Things the importer chose not to do or couldn't, in plain sentences. */
  notes: string[];
  record?: string;
}

const norm = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const clip = (s: string, n: number): string => s.slice(0, n);

type Rec = Record<string, unknown>;

/** The project objects in hub.json that stand for this game (the game's own, and the studio's when this is its first). */
function rawProjects(raw: Raw, id: string): { projects: Rec[]; entry?: Rec; entries: Rec[] } {
  const list = Array.isArray(raw.games) && raw.games.length ? raw.games : undefined;
  if (!list) return { projects: raw.project ? [raw.project] : [], entries: [] };
  const i = list.findIndex((g) => g.id === id);
  const entry = list[i];
  const projects = [entry?.project as Rec | undefined, i === 0 ? (raw.project as Rec | undefined) : undefined].filter((p): p is Rec => !!p && typeof p === "object");
  return { projects: [...new Set(projects)], ...(entry ? { entry } : {}), entries: list };
}

/** Where the picture the importer kept lives. */
export const pictureFile = (cfg: Pick<HubConfig, "dataDir">, id: string): string => path.join(cfg.dataDir, "import", id, "picture.png");

const realRun: NonNullable<ImportDeps["run"]> = (cmd, args, o) =>
  new Promise((resolve) => execFile(cmd, args, { timeout: o.timeoutMs, maxBuffer: 4 << 20, encoding: "utf8", ...(o.cwd ? { cwd: o.cwd } : {}) }, (err, out, e) => resolve({ ok: !err, out: String(out), err: String(e || err?.message || "") })));

/**
 * A screenshot of the running game, only where it can be taken without a window on the person's screen: a Linux
 * computer with Xvfb (a virtual screen) and ImageMagick's `import`. Elsewhere it says why not. It runs the game (its
 * demo flag when the docs name one), so it is never part of the automatic import: only `--screenshot` asks for it.
 */
export async function capture(info: GameInfo, repo: string, out: string, deps: ImportDeps = {}): Promise<{ ok: boolean; why?: string }> {
  const run = deps.run ?? realRun;
  const platform = deps.platform ?? process.platform;
  const cmd = info.demo ?? info.run;
  if (!cmd) return { ok: false, why: "the game has no run command to capture" };
  // The game's command is words from the repo: it is never given to a shell as text. Each word must be plain, and the words
  // reach the fixed script below as its arguments ("$@"), so nothing in them is interpreted.
  const words = cmd.trim().split(/\s+/);
  if (words.length > 12 || !words.every((w) => /^[\w./=:@+-]{1,120}$/.test(w)) || words[0].startsWith("-")) return { ok: false, why: "the game's run command has characters a capture won't pass to a program" };
  if (platform !== "linux") return { ok: false, why: `a screenshot needs a screen the game can open a window on, and ${platform === "darwin" ? "macOS" : platform} has no virtual one: the game would open a window on your screen. Run it yourself and save a picture as ${path.basename(out)}, or give the game an art command (see the "Add a GlassGames art command" task)` };
  for (const tool of ["xvfb-run", "import"]) if (!(await run("sh", ["-c", `command -v ${tool}`], { timeoutMs: 5000 })).ok) return { ok: false, why: `needs ${tool} (Xvfb and ImageMagick) to capture without a window on a screen` };
  fs.mkdirSync(path.dirname(out), { recursive: true, mode: 0o700 });
  const script = '"$@" >/dev/null 2>&1 & pid=$!; sleep 12; import -window root "$GG_SHOT"; kill $pid 2>/dev/null; wait 2>/dev/null; true';
  const r = await run("env", [`GG_SHOT=${out}`, "xvfb-run", "-a", "-s", "-screen 0 1280x720x24", "sh", "-c", script, "sh", ...words], { timeoutMs: 90_000, cwd: repo });
  if (!fs.existsSync(out)) return { ok: false, why: `the capture made no picture${r.err ? ` (${r.err.split("\n")[0].slice(0, 100)})` : ""}` };
  return { ok: true };
}

/** The brief a person's coding agent gets as the art-command task. Kept under 800 characters (a task's next-action limit). */
export function artCommandBrief(): string {
  return `This game draws its art in code, so the studio has almost nothing to show. Write a command in this repo that prints a glassgames/assets@1 manifest as JSON on stdout (exit 0): render each sprite, model and animation frame with the game's own renderer offscreen, read the pixels back, map them to one shared palette of up to 255 colors (255 means clear), and print groups > anims > frames with w, h, ax, ay and px (base64 raw deflate of the palette indices). Spec: ${SPEC_URL} . Check it with the studio's Assets tab, then register it: ggd games asset-command GAME "<command> {repo}".`;
}

const FULL_BRIEF = (info: GameInfo, game: string) => `# Add a GlassGames art command to ${info.name ?? game}

${info.name ?? game} draws its art in code${info.engine ? ` (${info.engine}${info.language ? `, ${info.language}` : ""})` : ""}: ${info.rendererFiles} source files have a renderer in them and the repo has ${info.artFiles} art files. The studio's Assets and Scenes tabs show a game's art from an **asset manifest**, a JSON document a command in the game's repo prints. Without one the studio can only list the files it finds (fonts, images, models).

## What to build

A command, in this repo, that prints a \`glassgames/assets@1\` manifest on stdout and exits 0. The format and its rules are in ${SPEC_URL}. In short:

1. Draw each thing worth seeing (every character, prop, tile, effect, and the key frames of each animation) with the game's own renderer, offscreen (a render target, a headless canvas, or a software path), at its in-game size or a zoomed-in size.
2. Read the pixels back and map each to a shared palette of up to 255 colors (\`#rrggbb\`). The index 255 means clear.
3. Print \`groups\` (a set of related animations, with \`variants\` such as team colors), each with \`anims\`, each with \`frames\` (one list per variant): \`w\`, \`h\`, anchor \`ax\`/\`ay\`, and \`px\`, the base64 of the raw deflate of the \`w * h\` palette indices.
4. Keep it deterministic and fast (seconds); GlassGames runs it once per state of the repo, with a bare environment and a deadline.

## Register it

\`ggd games asset-command GAME "<your command> {repo}"\` makes it the game's art source ("{repo}" becomes the repo's path). Run \`ggd games assets GAME\` or open the studio's Assets tab to check what it shows. Add a test that parses the manifest if the game has a test suite.
`;

const EMPTY: Gathered = { info: { rendererFiles: 0, artFiles: 0, codeDrawn: false, evidence: [] }, scan: { stats: { files: 0, images: 0, sheets: 0, animated: 0, fonts: 0, audio: 0, models: 0, listed: 0, mgcb: 0, fromCache: 0 }, notes: [], count: 0 }, md: { tasks: [], phases: [], files: 0, notes: [] } };

/**
 * Reading the repo's files happens in a child process with a deadline and an output cap (gather.ts): its files are
 * untrusted, and a parser that hangs or blows up must not take the studio or the MCP server with it. A child that
 * fails or runs out of time is a note, and the import goes on without what it would have read.
 */
export async function runWorker<T>(job: WorkerJob, deps: ImportDeps, fallback: T, notes: string[]): Promise<T> {
  try {
    const cmd = deps.workerCommand?.(job) ?? selfArgv(["import-worker", JSON.stringify(job)]);
    const out = await runCapped(cmd, os.tmpdir(), { timeoutMs: deps.workerTimeoutMs ?? 90_000, maxBytes: 16 << 20 });
    return JSON.parse(out.trim().split("\n").pop() ?? "") as T;
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    notes.push(`Reading the repo's files ${/time|too long/i.test(why) ? "ran out of time" : "failed"} (${why.split("\n")[0].slice(0, 100)}): ${job.op === "gather" ? "no info, assets or plan were read from it" : "no picture"}.`);
    return fallback;
  }
}

/** Run the import. Never throws for a missing optional input (no gh, no README); it says so in `notes`. */
export async function importGame(o: ImportOptions, deps: ImportDeps = {}): Promise<ImportReport> {
  const file = path.resolve(o.config);
  const now = deps.now ?? Date.now;
  let cfg = loadConfig(file);
  const games = gamesOf(cfg);
  const game: Game = o.game ? findGame(games, o.game) : games[0];
  const repo = game.repo;
  if (!repo) throw new Error(`${game.name} has no folder on this computer to import from`);
  if (!fs.statSync(repo, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`${repo} isn't a folder`);
  const notes: string[] = [];
  const old = loadRecord(cfg.dataDir, game.id);

  const g = await runWorker<Gathered>({ op: "gather", repo, noCache: o.dryRun === true, infoOnly: o.infoOnly === true, findPicture: true }, deps, EMPTY, notes);
  const { info, md } = g;
  const scan = { entries: { length: g.scan.count }, stats: g.scan.stats, notes: g.scan.notes };
  let gh: GhResult = { tasks: [], phases: [], files: 0, notes: [], skipped: "offline" };
  if (o.infoOnly) gh = { tasks: [], phases: [], files: 0, notes: [], skipped: "info only" };
  else if (!o.offline) {
    const repoSlug = game.github ?? (await githubFromRemote(repo, deps));
    gh = await githubCandidates(repoSlug, deps.gh ?? realGh);
    if (gh.skipped) notes.push(`GitHub issues and milestones weren't imported: ${gh.skipped}.`);
  } else notes.push("GitHub issues and milestones weren't imported (--offline).");
  if (o.infoOnly) notes.length = 0;
  for (const n of [...scan.notes, ...md.notes, ...gh.notes]) notes.push(n);

  // ---- the picture: a screenshot the repo carries, or one captured on request ----
  let picture: { from: string } | undefined = old?.picture;
  let shot: string | undefined;
  let shotMsg: string | undefined;
  const shotFile = path.join(cfg.dataDir, "import", game.id, "screenshot.png");
  if (o.screenshot && !o.dryRun) {
    const r = await capture(info, repo, shotFile, deps);
    if (r.ok) shot = shotFile;
    else (shotMsg = r.why), notes.push(`No screenshot: ${r.why}.`);
  } else if (fs.existsSync(shotFile)) shot = shotFile;
  const found = g.found;
  const useFound = !shot && !!found && (!old?.picture || old.picture.from.startsWith("the repo's"));
  if (!o.dryRun) {
    // The picture is decoded in the worker too: image files are untrusted input.
    const from = shot ? "a screenshot of the running game" : useFound ? `the repo's ${found}` : undefined;
    if (from) {
      const r = await runWorker<{ png?: string }>({ op: "picture", file: shot ?? path.join(repo, found!) }, deps, {}, notes);
      if (r.png) {
        fs.mkdirSync(path.dirname(pictureFile(cfg, game.id)), { recursive: true, mode: 0o700 });
        fs.writeFileSync(pictureFile(cfg, game.id), Buffer.from(r.png, "base64"));
        picture = { from };
      }
    }
  } else if (found) picture = { from: `the repo's ${found}` };

  // ---- hub.json: name, description, phases, the art source ----
  const raw = readRaw(file);
  const { projects, entry, entries } = rawProjects(raw, game.id);
  const set: ImportRecord["set"] = { ...(old?.set ?? {}) };
  const cfgReport: ImportReport["config"] = { phases: [] };
  const project = projects[0];
  const baseName = path.basename(repo);
  const curName = String(project?.name ?? game.name);
  const defaultName = !curName || norm(curName) === norm(baseName) || norm(curName) === norm(game.id) || curName === "Project" || curName === set.name;
  // A one-game studio's id is made from the project's name, so it is renamed only when the id stays the same.
  if (info.name && defaultName && info.name !== curName && (entry || slugId(info.name) === game.id) && !entries.some((g) => g !== entry && String(g.name).toLowerCase() === info.name!.toLowerCase())) {
    for (const p of projects) p.name = info.name;
    if (entry) entry.name = info.name;
    set.name = info.name;
    cfgReport.name = info.name;
  }
  const curDesc = typeof project?.description === "string" ? project.description : "";
  if (info.description && (!curDesc || curDesc === set.description) && info.description !== curDesc) {
    for (const p of projects) p.description = info.description;
    set.description = info.description;
    cfgReport.description = info.description;
  }

  // The art source: only when the game has none of its own.
  const sourcesRaw = (raw.sources ??= []) as Rec[];
  const mine = old?.source ? sourcesRaw.find((s) => s.id === old.source!.id) : undefined;
  const ids: string[] = Array.isArray(entry?.sources) ? (entry!.sources as string[]) : sourcesRaw.map((s) => String(s.id));
  // It is the importer's while it still holds the command the importer wrote. One a person edited in place is theirs.
  const ours = mine && old?.source && JSON.stringify(mine.command) === JSON.stringify(old.source.command) ? mine : undefined;
  const others = ids.filter((id) => !(ours && id === old?.source?.id));
  const hasArt = !o.infoOnly && (scan.entries.length > 0 || !!picture);
  let source = old?.source;
  const cmdBase = deps.scanCommand?.() ?? ["ggd", ...scanArgs()];
  const command = shot ? [...cmdBase, "--shot", shot, "--shot-at", String(Math.round(fs.statSync(shot).mtimeMs))] : cmdBase;
  if (o.infoOnly) cfgReport.source = undefined;
  else if (others.length) {
    if (ours) {
      // They set their own art command: ours steps aside.
      raw.sources = sourcesRaw.filter((s) => s !== ours);
      if (entry && Array.isArray(entry.sources)) entry.sources = (entry.sources as string[]).filter((id) => id !== old!.source!.id);
      source = undefined;
      cfgReport.source = "removed";
    } else (cfgReport.source = "kept"), (source = undefined);
  } else if (ours) {
    if (JSON.stringify(ours.command) !== JSON.stringify(command)) (ours.command = command), (cfgReport.source = "updated");
    ours.repo = repo;
    source = { id: String(ours.id), command };
  } else if (hasArt) {
    let sid = game.id;
    const taken = new Set(sourcesRaw.map((s) => String(s.id)));
    for (let n = 2; taken.has(sid); n++) sid = `${game.id.slice(0, 36)}-${n}`;
    sourcesRaw.push({ id: sid, name: cfgReport.name ?? game.name, repo, command });
    if (entry) entry.sources = [...((entry.sources as string[] | undefined) ?? []), sid];
    source = { id: sid, command };
    cfgReport.source = "added";
  }

  // Phases: the same name is the same phase.
  const phaseCands: PhaseCand[] = [...md.phases, ...gh.phases];
  const phaseIds = new Map<string, { id: string; name: string; created: boolean }>(Object.entries(old?.phases ?? {}));
  const projectPhases = (project && Array.isArray(project.phases) ? project.phases : project ? (project.phases = []) : []) as { id: string; name: string }[];
  const usedIds = new Set(projectPhases.map((p) => p.id));
  for (const pc of phaseCands) {
    if (phaseIds.has(pc.key) && projectPhases.some((p) => p.id === phaseIds.get(pc.key)!.id)) continue;
    const same = projectPhases.find((p) => norm(p.name) === norm(pc.name));
    if (same) {
      phaseIds.set(pc.key, { id: same.id, name: same.name, created: false });
      continue;
    }
    let n = 1;
    for (const id of usedIds) if (/^\d+$/.test(id)) n = Math.max(n, Number(id) + 1);
    const id = String(n);
    for (const p of projects) {
      const list = (Array.isArray(p.phases) ? p.phases : (p.phases = [])) as { id: string; name: string }[];
      if (!list.some((x) => x.id === id)) list.push({ id, name: pc.name });
    }
    usedIds.add(id);
    phaseIds.set(pc.key, { id, name: pc.name, created: true });
    cfgReport.phases.push(pc.name);
  }

  if (!o.dryRun) {
    writeRaw(file, raw);
    cfg = loadConfig(file);
  }

  // ---- tasks ----
  const cands: TaskCand[] = [...gh.tasks, ...md.tasks];
  const codeDrawn = info.codeDrawn && others.length === 0 && !o.infoOnly;
  const artKey = ART_TASK_KEY;
  if (codeDrawn) cands.push({ key: artKey, title: "Add a GlassGames art command", state: "ready", next: artCommandBrief() });
  const sub = withGame(cfg, game.id);
  const refs = sub.project?.refs ?? [];
  const rep: ImportReport["tasks"] = { added: 0, updated: 0, unchanged: 0, keptYours: 0, alreadyInPlan: 0, fromMarkdown: md.tasks.length, fromGithub: gh.tasks.length, files: md.files };
  const tasks: ImportRecord["tasks"] = { ...(old?.tasks ?? {}) };
  let artTask: ImportReport["codeDrawn"]["task"] = codeDrawn ? "added" : "none";
  if (sub.project && !o.dryRun) {
    const work = workProvider(sub);
    let existing: Ion[] = [];
    try {
      existing = flatten(await work.list(refs));
    } catch (e) {
      notes.push(`The task list couldn't be read (${(e as Error).message.split("\n")[0].slice(0, 120)}): no tasks were imported.`);
      cands.length = 0;
      artTask = "none";
    }
    const byKey = new Map<string, Ion>();
    for (const i of existing) for (const r of i.refs) if (r.startsWith("import:")) byKey.set(r.slice(7), i);
    const titles = new Set(existing.filter((i) => !i.refs.some((r) => r.startsWith("import:"))).map((i) => norm(i.title)));
    const idOf = new Map<string, string>();
    for (const c of cands) {
      const note = tasks[c.key];
      const ion = byKey.get(c.key) ?? (note ? existing.find((i) => i.id === note.id) : undefined);
      const next = tidy(c.next, 800);
      if (c.key === artKey) artTask = ion ? "exists" : "added";
      if (ion) {
        idOf.set(c.key, ion.id);
        if (note && ion.state === note.state && ion.nextAction === note.next) {
          if (c.state !== ion.state || next !== ion.nextAction) {
            try {
              await work.move(ion.id, c.state, next);
              tasks[c.key] = { id: ion.id, state: c.state, next };
              rep.updated++;
            } catch (e) {
              notes.push(`Couldn't update "${clip(c.title, 40)}": ${(e as Error).message.split("\n")[0].slice(0, 100)}`);
            }
          } else rep.unchanged++;
        } else {
          if (!note) tasks[c.key] = { id: ion.id, state: ion.state, next: ion.nextAction };
          else rep.keptYours++;
        }
        continue;
      }
      if (c.key !== artKey && titles.has(norm(c.title))) {
        rep.alreadyInPlan++;
        continue;
      }
      const phase = c.phase ? phaseIds.get(c.phase) : undefined;
      const parent = c.parent ? idOf.get(c.parent) : undefined;
      const tref = [...refs, `import:${c.key}`, ...(phase ? [`phase:${phase.id}`] : []), ...(c.file && /^[\w./:@-]{1,120}$/.test(c.file) ? [`file:${c.file}`] : []), ...(parent ? [`parent:${parent}`] : [])];
      try {
        const id = await work.open(c.title, tref, c.state, next);
        tasks[c.key] = { id, state: c.state, next };
        idOf.set(c.key, id);
        titles.add(norm(c.title));
        rep.added++;
      } catch (e) {
        notes.push(`Couldn't add "${clip(c.title, 40)}": ${(e as Error).message.split("\n")[0].slice(0, 100)}`);
      }
    }
  } else if (o.dryRun) {
    rep.added = cands.length;
    if (codeDrawn) artTask = "added";
  } else notes.push("The game has no project in hub.json, so no tasks were imported.");

  // ---- the record, and the thumbnail ----
  const stats = scan.stats;
  const record: ImportRecord = {
    version: 1,
    game: game.id,
    importedAt: new Date(now()).toISOString(),
    scanner: SCANNER_REV,
    info,
    set,
    ...(source ? { source } : {}),
    phases: Object.fromEntries([...phaseIds].filter(([k]) => phaseCands.some((p) => p.key === k) || old?.phases[k])),
    tasks,
    ...(o.infoOnly ? { mode: "info" as const } : {}),
    ...(picture ? { picture } : {}),
    ...(gh.repo ? { github: { repo: gh.repo, issues: gh.tasks.length, ...(gh.skipped ? { skipped: gh.skipped } : {}) } } : {}),
    stats: { assets: scan.entries.length, fonts: stats.fonts, images: stats.images, audio: stats.audio, models: stats.models, tasks: Object.keys(tasks).length, phases: phaseCands.length, mgcb: stats.mgcb, capped: scan.notes },
  };
  const head = await gitHead(repo, deps);
  if (head) record.commit = head;
  let recordPath: string | undefined;
  if (!o.dryRun) {
    saveRecord(cfg.dataDir, record);
    recordPath = path.join(cfg.dataDir, "import", `${game.id}.json`);
    if (codeDrawn) fs.writeFileSync(path.join(cfg.dataDir, "import", `${game.id}.art-command.md`), FULL_BRIEF(info, game.name), { mode: 0o600 });
    if (o.thumbnail !== false) await ensureThumb(cfg, findGame(gamesOf(cfg), game.id), { build: true, force: true }).catch(() => undefined);
  }
  return {
    game: game.id,
    name: cfgReport.name ?? game.name,
    repo,
    dryRun: o.dryRun === true,
    info,
    config: cfgReport,
    assets: { total: scan.entries.length, images: stats.images, sheets: stats.sheets, animated: stats.animated, fonts: stats.fonts, audio: stats.audio, models: stats.models, listed: stats.listed, mgcb: stats.mgcb, fromCache: stats.fromCache, capped: scan.notes },
    tasks: rep,
    github: { ...(gh.repo ? { repo: gh.repo } : {}), ...(gh.skipped ? { skipped: gh.skipped } : {}), issues: gh.tasks.length },
    codeDrawn: { detected: info.codeDrawn, task: artTask, ...(shot ? { screenshot: shot } : shotMsg ? {} : {}) },
    ...(picture ? { picture } : {}),
    notes,
    ...(recordPath ? { record: recordPath } : {}),
  };
}

async function gitHead(repo: string, deps: ImportDeps): Promise<string | undefined> {
  const r = await (deps.run ?? realRun)("git", ["-C", repo, "rev-parse", "HEAD"], { timeoutMs: 10_000 });
  return r.ok && /^[0-9a-f]{40}$/.test(r.out.trim()) ? r.out.trim() : undefined;
}

async function githubFromRemote(repo: string, deps: ImportDeps): Promise<string | undefined> {
  const r = await (deps.run ?? realRun)("git", ["-C", repo, "remote", "get-url", "origin"], { timeoutMs: 10_000 });
  const m = r.ok ? /github\.com[:/]([\w.-]+)\/([\w.-]+?)(?:\.git)?\s*$/.exec(r.out.trim()) : null;
  return m ? `${m[1]}/${m[2]}` : undefined;
}

/**
 * The import a setup step, `ggd games add` and the studio's first open make: quiet, never throws, and only when there is
 * something to fill (no record yet), so opening a game doesn't redo work each time. Returns the report, or undefined.
 */
export async function autoImport(config: string, game?: string, deps: ImportDeps = {}, o: Partial<ImportOptions> = {}): Promise<ImportReport | undefined> {
  try {
    const cfg = loadConfig(config);
    const g = game ? findGame(gamesOf(cfg), game) : gamesOf(cfg)[0];
    if (!g.repo || loadRecord(cfg.dataDir, g.id)) return undefined;
    return await importGame({ config, game: g.id, ...o }, deps);
  } catch {
    return undefined;
  }
}

/** A short text for `ggd games import`. */
export function describeReport(r: ImportReport): string[] {
  const out: string[] = [`${r.dryRun ? "Would import" : "Imported"} ${r.name} (${r.game}) from ${r.repo}`];
  const i = r.info;
  out.push(`  game     ${[i.engine, i.language].filter(Boolean).join(", ") || "engine not recognized"}${i.description ? `: ${i.description}` : ""}`);
  const cmds = [i.run && `play ${i.run}`, i.build && `build ${i.build}`, i.test && `test ${i.test}`, i.demo && `demo ${i.demo}`].filter(Boolean);
  if (cmds.length) out.push(`  commands ${cmds.join(" · ")}`);
  const a = r.assets;
  out.push(`  assets   ${a.total} (${[a.images && `${a.images} images${a.sheets ? ` (${a.sheets} sheets)` : ""}${a.animated ? `, ${a.animated} animated` : ""}`, a.fonts && `${a.fonts} fonts`, a.audio && `${a.audio} audio`, a.models && `${a.models} models`].filter(Boolean).join(", ") || "none found"})${r.config.source ? ` · art source ${r.config.source}` : ""}${a.capped.length ? ` · ${a.capped.join("; ")}` : ""}`);
  const t = r.tasks;
  out.push(`  plan     ${t.added} tasks added, ${t.updated} updated, ${t.unchanged} unchanged${t.keptYours ? `, ${t.keptYours} you changed (left alone)` : ""}${t.alreadyInPlan ? `, ${t.alreadyInPlan} already in your plan` : ""}${r.config.phases.length ? ` · phases: ${r.config.phases.join(", ")}` : ""}`);
  if (r.codeDrawn.detected) out.push(`  art      drawn in code (${i.rendererFiles} renderer files, ${i.artFiles} art files): task "Add a GlassGames art command" ${r.codeDrawn.task}`);
  if (r.picture) out.push(`  picture  ${r.picture.from}`);
  for (const n of r.notes) out.push(`  note     ${n}`);
  return out;
}

