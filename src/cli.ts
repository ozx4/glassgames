#!/usr/bin/env node
// ggd: GlassGames' command line, for people and their agents.
//
//   ggd workspace open [--setup] [--reopen] [--agent X]  the multi-terminal Rex workspace: the agent and the studio
//   ggd workspace launch [--terminal rex|cmux|tmux] [--layout L] [--agent X] [--start] [--json]   the workspace in Rex, cmux or tmux, from outside a terminal
//                      [--remote user@host --repo PATH | --local]   (remote: the shared studio over SSH; the agent in your own clone)
//   ggd studio [--open ASSET] [--mode claims] [--game G] the studio: overview, phases, claims, features, assets, world… (on one game)
//   ggd games [list|add|remove|rename|open|settings|hero|thumb|assets|import|asset-command] [--json]   the games in this studio, each with its own settings (ggd games help)
//   ggd scan REPO [--shot FILE] [--no-cache] [--stats]   the built-in asset scanner: a glassgames/assets@1 manifest from a repo's images, fonts, audio and models
//   ggd features [--full]                                the Feature Dump, most liked first
//   ggd feature add TITLE [--pitch TEXT]                 add an idea (you like it)
//   ggd feature like|dislike|unvote ID                   vote on an idea (ID: its last 4+ characters)
//   ggd feature comment ID TEXT                          comment on an idea
//   ggd feature show ID                                  an idea with its votes and comments
//   ggd task add TITLE [--next TEXT] [--phase N] [--parent ID]  add a task (--parent: a sub-task)
//   ggd task list [--all] [--json]                       the tasks, who holds them (--all: done ones too)
//   ggd task claim|release ID [--minutes N]              take a task for a while (a lease), or give it back
//   ggd task move ID STATE [--next TEXT]                 STATE: active, ready, blocked, backlog, done, dropped
//   ggd task status                                      where the tasks live, and whether that is set up
//   ggd list [--at REF]                                  every asset, with its frames and timing
//   ggd shot ASSET [--frame N] [--plate P] [--zoom N]    a PNG of a frame, a strip (--strip) or a scene moment (--time S)
//   ggd check [--at REF] [--json]                        asset checks (exit 1 on an error)
//   ggd diff [FROM] [TO] [--json] [--show N]             what changed in the art (default: HEAD → uncommitted)
//   ggd export [--at REF] [-o DIR]                       sprite sheet: atlas.png + atlas.json
//   ggd live [HOST:PORT]                                 watch a running game's stream in this terminal
//   ggd view [--open ASSET]                              the asset viewer, in this terminal
//   ggd bridge install|status|restart|uninstall          on the owner's Mac: the shared studio's bridge, as a service
//   ggd update [--check] [--yes] [--json] [--rollback]   update ggd in place (checks the release signature, the hash and Drycraf's platform signature; keeps the old one)
//   ggd update settings [--auto-check on|off] [--auto-install on|off]   look for updates once a day; install them when nobody is connected
//   ggd host up [--people LOGIN=ROLE,…] [--devices TAG=LOGIN,…] [--auth-key-file F] [--hostname N] [--tags tag:x] [--engine colima|podman|docker] [--allow-wsl] [--no-open]
//                      host the shared studio in the background: the service, the container, the Tailscale sign-in
//   ggd host status [--json]                             the service, the engine, the container, Tailscale, the mirror, who may join
//   ggd host down|logs [--follow]|remove [--purge]       stop the container; its log; remove it (--purge: its data too)
//   ggd host people add LOGIN ROLE|remove LOGIN|list     who may join (roles: viewer, dev, owner)
//   ggd host devices add TAG LOGIN|remove TAG|list       tagged devices that count as a person (a tailnet that tags them)
//   ggd host invite ROLE [--email ADDR] [--github USER] [--tailscale-api-key-file F]
//                      bring a co-dev in: a one-use Tailscale share invite (and a GitHub repo invite with --github), and the one line to send them
//   ggd host tailnet [list] | allow KEY --role R [--after-deny] | deny KEY    who is on the studio's tailnet: Allow or Deny (Deny is the default)
//   ggd host tailscale move [--auth-key-file F] [--no-wait]    sign the studio's machine out of its tailnet and in to another
//   ggd host invite list|revoke ID                       invites waiting (accepted ones are let in with their role); revoke one
//   ggd open                                             the studio: your workspace, after setting up first if this computer isn't yet
//   ggd join CODE [--peek] [--json] [--popout]           join a studio with the invite code your host sent: the code is all you need (--peek: what it says, nothing done)
//   ggd setup [--host | --join HOST] [--invite URL] [--yes] [--json] [--open-studio]    the one setup: host a studio or join one; resumable; see ggd skill show for the flags
//   ggd setup status [--json]                            each setup step: done, needed, blocked, and the command that does it
//   ggd skill show                                       a guide for coding agents: setting up and using GlassGames
//   ggd serve                                            the web hub
//   ggd mcp                                              the MCP server, for agents
//   ggd sources                                          the sources in hub.json
//   ggd init [--game PATH] [--asset-command CMD]         write a starter hub.json (--people login=role,… --force)
//   ggd deps [--json]                                    each program GlassGames uses, and whether it is here
//   ggd deps install ID [--yes] [--json]                 put one in place (gh, git, tailscale, docker, claude, codex, gemini, opencode, hermes); it asks first
//   ggd doctor                                           what this computer has: node, git, gh, the config, optional tools
//   ggd save [MESSAGE] [--dir PATH]                      keep what you changed in the game folder (no git needed)
//   ggd sync [--mine F|--theirs F] [--dir PATH]          save, bring in everyone's saves, share yours (the studio or GitHub)
//   ggd changes [--dir PATH]                             what changed since your last save, and what isn't shared yet
//   ggd engine install|status|update|remove|register [--license-file F] [--yes] [--mcp] [--json]   the GlassGames Engine, for your license
//   ggd history [N] [--dir PATH]                         the last saves: when, whose, what
//   ggd --version
//
// Every command takes --config FILE (default: hub.json beside this repo, or in ~/.config when installed) and --source ID (default: the first).
// ASSET is set/animation (trooper/run, grunt/alert, effects/blast) or scene/ID (scene/enabled).
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildAtlas } from "./core/atlas.ts";
import { diffAssets, diffPicture } from "./core/diff.ts";
import { lintAssets, type Finding } from "./core/lint.ts";
import { load } from "./core/load.ts";
import { assetKeys, shot } from "./core/shot.ts";
import { loadConfig } from "./config.ts";
import { describeFeature, findByTail, findFeature, localDump } from "./project/features.ts";
import { STATES, tree, Unavailable, type State } from "./project/provider.ts";
import { describeItems, flatten, workProvider, workRefs } from "./project/work.ts";
import { RunError } from "./run.ts";
import { defaultConfig, packaged, readAsset, selfArgv, version } from "./self.ts";
import { Sources } from "./sources.ts";
import { CHILD_ENV } from "./studio/switch.ts";
import { png, type Ground } from "./view/draw.ts";


/** A command in a floating Rex window over the pane this runs in (ggd manage --popout, ggd join CODE --popout). */
async function rexPopout(command: string[], label: string): Promise<number> {
  const { execFileSync } = await import("node:child_process");
  execFileSync(process.env.REX_BIN ?? "rex", ["api", "call", "-s", process.env.REX_BLOCK!, "session.new_layer", JSON.stringify({ bounds: [0.1, 0.08, 0.8, 0.84], focus: true, layout: { block: { flavor: "com.superlogical.terminal.shell", label, options: { command, cwd: process.cwd() } } } })], { stdio: ["ignore", "ignore", "pipe"], timeout: 15_000 });
  return 0;
}

export function parseArgs(argv: string[]): { pos: string[]; opt: Record<string, string | true> } {
  const pos: string[] = [];
  const opt: Record<string, string | true> = {};
  const flags = new Set(["all", "mirror", "strip", "json", "show", "help", "full", "start", "reset", "setup", "reopen", "local", "version", "force", "no-open", "follow", "purge", "allow-wsl", "host", "yes", "no-agent", "invite-github", "apply-tailscale-policy", "add-claude-mcp", "claim-devices", "new-workspace", "open-studio", "public", "quiet", "link", "no-wait", "popout", "peek", "after-deny", "refresh", "new", "no-auto-start", "mcp", "stats", "no-cache", "screenshot", "dry-run", "offline", "if-mine"]);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    // After "--" every word is plain text (a comment that starts with "--").
    if (a === "--") {
      pos.push(...argv.slice(i + 1));
      break;
    }
    if (a === "-o") opt.o = argv[++i] ?? "";
    else if (a.startsWith("--")) {
      const [k, v] = a.slice(2).split(/=(.*)/s);
      if (v !== undefined) opt[k] = v;
      else if (flags.has(k) && !(k === "show" && /^\d+$/.test(argv[i + 1] ?? ""))) opt[k] = true;
      else opt[k] = argv[++i] ?? "";
    } else pos.push(a);
  }
  return { pos, opt };
}

/**
 * Every option `ggd setup` and `ggd open` take. Anything else is refused: an app or agent newer than this ggd that
 * passes a flag it doesn't know is told so, instead of setup going on without it (found live, 2026-12-13: an older ggd
 * ran past --new-github and made no game).
 */
export const SETUP_OPTIONS = ["host", "join", "code", "no-wait", "yes", "json", "only", "done", "repo", "github", "dir", "config", "asset-command", "tasks", "people", "github-users", "hostname", "tags", "auth-key-file", "engine", "allow-wsl", "no-open", "invite-github", "apply-tailscale-policy", "tailscale-api-key-file", "tailnet", "invite", "add-claude-mcp", "no-agent", "install-missing", "claim-devices", "new-workspace", "name", "new-github", "public", "open-studio"];

export function checkSetupOptions(opt: Record<string, string | true>, ggdVersion: string): void {
  const unknown = Object.keys(opt).find((k) => !SETUP_OPTIONS.includes(k));
  if (unknown !== undefined) throw new Error(`ggd setup doesn't know --${unknown}: this is ggd ${ggdVersion}, and whatever passed it expects a newer one (install the newer GlassGames, then run setup again)`);
}

/** Show a PNG in this terminal, if it draws Kitty images (Rex, Ghostty, Kitty, WezTerm). */
export function inlineImage(bytes: Buffer): string {
  const b64 = bytes.toString("base64");
  let out = "";
  for (let at = 0; at < b64.length; at += 4096) {
    const more = at + 4096 < b64.length ? 1 : 0;
    out += at === 0 ? `\x1b_Ga=T,f=100,q=2,m=${more};${b64.slice(at, at + 4096)}\x1b\\` : `\x1b_Gm=${more};${b64.slice(at, at + 4096)}\x1b\\`;
  }
  return `${out}\n`;
}

const canShow = () => process.stdout.isTTY && /^(rex|ghostty|kitty|wezterm)/i.test(process.env.TERM_PROGRAM ?? process.env.TERM ?? "");
const num = (v: string | true | undefined): number | undefined => (typeof v === "string" && v !== "" && !Number.isNaN(Number(v)) ? Number(v) : undefined);
const str = (v: string | true | undefined): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);
const GROUNDS = ["dark", "light", "checker"];

function describe(f: Finding): string {
  const mark = f.level === "error" ? "✗" : f.level === "warn" ? "!" : "·";
  return `${mark} ${f.asset}${f.frames ? ` (frame${f.frames.length > 1 ? "s" : ""} ${f.frames.join(", ")})` : ""}: ${f.message} [${f.rule}]`;
}

/** `ggd task ...`: the project's work, in whatever provider holds it. A missing GlassWitness or connector is said in a line. */
async function taskCommand(cfg: ReturnType<typeof loadConfig>, sub: string, pos: string[], opt: Record<string, string | true>): Promise<number> {
  const work = workProvider(cfg);
  const refs = workRefs(cfg);
  try {
    if (sub === "status") {
      console.log(`Tasks live in: ${work.label ?? "the project's work source"}${refs.length ? ` (refs ${refs.join(", ")})` : ""}`);
      console.log(work.check ? await work.check() : `${flatten(await work.list(refs)).length} tasks`);
      return 0;
    }
    if (sub === "add") {
      const title = pos.join(" ");
      if (!title) throw new Error("ggd task add TITLE [--next TEXT] [--phase N] [--parent ID]");
      const phase = str(opt.phase);
      if (phase !== undefined && !/^[\w-]{1,20}$/.test(phase)) throw new Error("--phase is a phase id like 1");
      const parent = str(opt.parent) ? findByTail(flatten(await work.list(refs)), str(opt.parent)!, "task").id : undefined;
      const state = str(opt.state) ?? "ready";
      if (!(STATES as readonly string[]).includes(state)) throw new Error(`--state is one of ${STATES.join(", ")}`);
      const id = await work.open(title, [...refs, ...(phase ? [`phase:${phase}`] : []), ...(parent ? [`parent:${parent}`] : [])], state as State, str(opt.next));
      console.log(`Added ${id}`);
      return 0;
    }
    const all = flatten(await work.list(refs));
    if (sub === "list") {
      const shown = opt.all === true ? all : all.filter((i) => i.state !== "done" && i.state !== "dropped");
      if (opt.json) console.log(JSON.stringify(shown.map(({ children: _c, ...i }) => i), null, 2));
      else console.log(shown.length ? describeItems(tree(shown), work.holder).join("\n") : "No tasks yet: ggd task add \"Draw the first slime\"");
      return 0;
    }
    if (sub === "claim" || sub === "release" || sub === "move") {
      const target = findByTail(all, pos.shift() ?? "", "task");
      if (sub === "claim") {
        const minutes = num(opt.minutes);
        await work.claim(target.id, minutes);
        console.log(`Claimed ${target.id}: ${target.title}`);
      } else if (sub === "release") {
        await work.release(target.id);
        console.log(`Released ${target.id}: ${target.title}`);
      } else {
        const state = pos.shift() ?? "";
        if (!(STATES as readonly string[]).includes(state)) throw new Error(`ggd task move ID STATE (${STATES.join(", ")})`);
        await work.move(target.id, state as State, str(opt.next));
        console.log(`${target.id}: ${state}`);
      }
      return 0;
    }
    throw new Error(`Unknown: task ${sub}. See: ggd help`);
  } catch (e) {
    if (e instanceof Unavailable) {
      console.error(e.message);
      return 1;
    }
    throw e;
  }
}

export async function main(argv: string[]): Promise<number> {
  const { pos, opt } = parseArgs(argv);
  let cmd = pos.shift() ?? "help";
  if (cmd === "--version" || cmd === "version" || opt.version) {
    console.log(version());
    return 0;
  }
  if (cmd === "help" || opt.help) {
    // The help is this file's opening comment.
    const lines = (readAsset("src/cli.ts") ?? fs.readFileSync(new URL(import.meta.url))).toString("utf8").split("\n").slice(1);
    process.stdout.write(lines.slice(0, lines.findIndex((l) => !l.startsWith("//"))).map((l) => l.slice(3)).join("\n") + "\n");
    return 0;
  }
  // Each of these is its own program: a child `node` from source; in this process when packaged (a single
  // executable has no script files to start). `bridge-serve` is the bridge itself, what the service runs.
  type Script = [file: string, load?: () => Promise<unknown>];
  const scripts: Record<string, Script> = {
    view: ["view.ts", () => import("./view.ts")],
    serve: ["server.ts", () => import("./server.ts")],
    studio: ["studio/app.ts", () => import("./studio/app.ts")],
    live: ["live/view.ts", () => import("./live/view.ts")],
    "bridge-serve": ["bridge.ts", () => import("./bridge.ts")],
  };
  // The studio runs under a supervisor, so switching games starts the next studio after this one has exited: one
  // studio at a time, however many switches (src/studio/switch.ts).
  if (cmd === "studio" && process.env[CHILD_ENV] !== "1" && !argv.includes("--pane") && process.stdout.isTTY) {
    const { runSupervised } = await import("./studio/switch.ts");
    return runSupervised(argv.slice(1), { packaged, execPath: process.execPath, appPath: path.resolve(import.meta.dirname, "studio/app.ts") });
  }
  if (Object.hasOwn(scripts, cmd)) {
    const [file, load] = scripts[cmd];
    if (packaged) {
      if (!load) throw new Error(`${cmd} isn't part of the packaged build`);
      process.argv = [process.argv[0], process.argv[1] ?? process.argv[0], ...argv.slice(1)];
      (globalThis as { __ggdEntry?: string }).__ggdEntry = file; // what the build's `import.meta.main` compares with
      await load();
      return await new Promise<number>(() => undefined); // it runs until it exits the process itself
    }
    return await new Promise<number>((resolve) => {
      const c = spawn(process.execPath, [path.resolve(import.meta.dirname, file), ...argv.slice(1)], { stdio: "inherit" });
      // A service manager stops this process; the program under it goes too.
      for (const sig of ["SIGTERM", "SIGHUP"] as const) process.on(sig, () => c.kill(sig));
      c.on("error", () => resolve(1));
      c.on("exit", (code) => resolve(code ?? 1));
    });
  }
  if (cmd === "init") {
    const { initCommand } = await import("./init.ts");
    const file = await initCommand({ game: str(opt.game), command: str(opt["asset-command"]), name: str(opt.name), people: str(opt.people), force: opt.force === true }, path.resolve(str(opt.config) ?? defaultConfig()));
    console.log(`Wrote ${file}. Next: ggd doctor, then ggd list`);
    return 0;
  }
  if (cmd === "save" || cmd === "sync" || cmd === "changes" || cmd === "history") {
    // The git-less commands (src/save.ts): plain words over the game folder's own git.
    const g = await import("./save.ts");
    const dir = path.resolve(str(opt.dir) ?? process.cwd());
    if (cmd === "save") {
      console.log((await g.save(dir, pos.join(" ") || undefined)).text);
      return 0;
    }
    if (cmd === "sync") {
      // One file, or several separated by commas.
      const files = (v: string | undefined) => (v ? v.split(",").map((f) => f.trim()).filter(Boolean) : []);
      const r = await g.sync(dir, { mine: files(str(opt.mine)), theirs: files(str(opt.theirs)) });
      console.log(r.text);
      return r.code;
    }
    if (cmd === "changes") {
      console.log(await g.changes(dir));
      return 0;
    }
    const n = pos[0] === undefined ? 20 : Number(pos[0]);
    if (!Number.isInteger(n) || n < 1) throw new Error("ggd history [N]: how many saves to show");
    console.log(await g.history(dir, n));
    return 0;
  }
  // `ggd engine ...`: license-checked delivery of the GlassGames Engine (src/engine_install.ts).
  if (cmd === "engine") {
    const { engineCommand } = await import("./engine_cmd.ts");
    return engineCommand(pos, opt);
  }
  if (cmd === "deps") {
    const d = await import("./deps.ts");
    const json = opt.json === true;
    const out = (l: string): void => void (json ? process.stderr.write(`${l}\n`) : console.log(l));
    const e = d.realDepsEnv(out);
    const sub = pos[0] ?? "list";
    if (sub === "list" || sub === "status") {
      const rows = d.status(e);
      if (json) console.log(JSON.stringify(rows));
      else for (const r of rows) console.log(`${r.found ? "ok" : "--"}  ${r.name.padEnd(14)} ${r.found ? r.path : `missing: ${r.how}`}`);
      return 0;
    }
    const id = pos[1] as import("./deps.ts").DepId | undefined;
    if (!id || !(d.DEP_IDS as readonly string[]).includes(id)) throw new Error(`ggd deps ${sub} ID: one of ${d.DEP_IDS.join(", ")}`);
    if (sub === "path") {
      const p = d.find(id, e);
      console.log(json ? JSON.stringify({ id, path: p ?? null }) : p ?? "");
      return p ? 0 : 1;
    }
    if (sub !== "install") throw new Error("ggd deps [list] | install ID [--yes] | path ID");
    // A yes is a flag, or a terminal's answer after the plan is shown: nothing installs without one.
    let consent = opt.yes === true;
    const plan = d.DEPS[id].plan({ platform: e.platform, arch: e.arch });
    if (!consent && e.tty && !json && plan.kind !== "none" && plan.kind !== "manual" && !d.find(id, e)) {
      const rl = (await import("node:readline/promises")).createInterface({ input: process.stdin, output: process.stdout });
      try {
        consent = /^y(es)?$/i.test((await rl.question(`${d.DEPS[id].name}: ${plan.summary}. Go ahead? [y/N] `)).trim());
      } finally {
        rl.close();
      }
    }
    const r = await d.installDep(id, e, { consent });
    if (json) console.log(JSON.stringify(r));
    else console.log(r.message);
    return r.ok || r.pending ? 0 : 1;
  }
  if (cmd === "update") {
    // Its own option reading: --check and --yes are flags here, and parseArgs would have them take a value.
    const { realUpdateDeps, updateCommand } = await import("./update_cmd.ts");
    const deps = await realUpdateDeps();
    try {
      return await updateCommand(argv.slice(argv.indexOf("update") + 1), deps);
    } finally {
      fs.rmSync(deps.tmpRoot, { recursive: true, force: true });
    }
  }
  if (cmd === "doctor") {
    const { doctor } = await import("./doctor.ts");
    const svc = await import("./bridge_service.ts");
    const host = await import("./host.ts");
    const report = await doctor({ config: path.resolve(str(opt.config) ?? defaultConfig()), service: () => svc.status(), host: () => host.summary(host.realDeps()), update: () => import("./update_cmd.ts").then((m) => m.dailyUpdateLine()) });
    console.log(report.lines.join("\n"));
    return report.ok ? 0 : 1;
  }
  if (cmd === "host") {
    // Hosting the shared studio on this computer: the background service, its Docker container, its Tailscale sign-in.
    const { hostCommand } = await import("./host.ts");
    return hostCommand(pos, { config: path.resolve(str(opt.config) ?? defaultConfig()), people: str(opt.people), devices: str(opt.devices), authKeyFile: str(opt["auth-key-file"]), hostname: str(opt.hostname), tags: str(opt.tags), engine: str(opt.engine), allowWsl: opt["allow-wsl"] === true, noOpen: opt["no-open"] === true, json: opt.json === true, follow: opt.follow === true, purge: opt.purge === true, email: str(opt.email), github: str(opt.github), game: str(opt.game), tailscaleApiKeyFile: str(opt["tailscale-api-key-file"]), role: str(opt.role), check: str(opt.check), ...(str(opt.hours) !== undefined ? { hours: Number(str(opt.hours)) } : {}), link: opt.link === true, afterDeny: opt["after-deny"] === true, noWait: opt["no-wait"] === true });
  }
  // `ggd open` is setup that ends in the studio: what the Start menu's GlassGames and the installers' last page run.
  // `ggd manage [--popout]`: the host's management screen; in Rex, --popout floats it over the workspace.
  if (cmd === "manage") {
    const config = path.resolve(str(opt.config) ?? defaultConfig());
    if (opt.popout === true && process.env.REX_BLOCK) return rexPopout(selfArgv(["manage", "--config", config]), "GlassGames manage");
    const { runManage, realExtras } = await import("./manage.ts");
    const { hostCommand, realDeps } = await import("./host.ts");
    const { settingsCommand } = await import("./workspace/saved.ts");
    const { hostDir, readState } = await import("./host_state.ts");
    return runManage({
      host: async (p, o = {}) => {
        const lines: string[] = [];
        await hostCommand(p, { config, json: true, ...o }, { ...realDeps(), out: (l) => lines.push(l) });
        return JSON.parse(lines.at(-1) ?? "{}") as Record<string, unknown>;
      },
      settings: (p) => settingsCommand(p),
      hosting: () => !!readState(hostDir()).run,
      ...realExtras(config),
    });
  }
  // `ggd settings [set KEY VALUE]`: the workspace's settings (what ggd manage and the Mac app's Manage window change).
  if (cmd === "settings") {
    const { settingsCommand } = await import("./workspace/saved.ts");
    const r = settingsCommand(pos);
    console.log(opt.json === true ? JSON.stringify(r) : Object.entries(r).map(([k, v]) => `${k}\t${v}`).join("\n") || "Nothing set yet.");
    return 0;
  }
  // `ggd scan REPO`: the built-in asset scanner, which prints a glassgames/assets@1 manifest for a repo's art files.
  if (cmd === "scan") {
    const { scanCommand } = await import("./import/scan.ts");
    return scanCommand(pos, opt, (l) => process.stdout.write(`${l}\n`), (l) => console.error(l));
  }
  // The importer's worker: reads a game repo's files in this child process, never in the studio (src/import/gather.ts).
  if (cmd === "import-worker") {
    const { workerMain } = await import("./import/gather.ts");
    process.stdout.write(`${workerMain(pos[0] ?? "")}\n`);
    return 0;
  }
  // `ggd games ...`: the studio's library of games, and your settings for each (src/games_cmd.ts).
  if (cmd === "games" || cmd === "game") {
    const config = path.resolve(str(opt.config) ?? defaultConfig());
    if (pos[0] === "help") {
      const lines = (readAsset("src/games_cmd.ts") ?? fs.readFileSync(new URL("./games_cmd.ts", import.meta.url))).toString("utf8").split("\n").slice(1);
      process.stdout.write(lines.slice(0, lines.findIndex((l) => !l.startsWith("//"))).map((l) => l.slice(3)).join("\n") + "\n");
      return 0;
    }
    const { gamesCommand } = await import("./games_cmd.ts");
    const { readState, hostDir } = await import("./host_state.ts");
    return gamesCommand(pos, { json: opt.json === true, refresh: opt.refresh === true, folder: str(opt.folder), github: str(opt.github), newGithub: str(opt["new-github"]), public: opt.public === true, description: str(opt.description), newGame: opt.new === true, name: str(opt.name), assetCommand: str(opt["asset-command"]), all: opt.all === true, offline: opt.offline === true, dryRun: opt["dry-run"] === true, screenshot: opt.screenshot === true }, {
      config,
      out: (l) => console.log(l),
      hosting: () => !!readState(hostDir()).run,
      // The workspace opened on the game, with your settings for it (src/games_open.ts).
      open: async (id) => {
        const { openGame } = await import("./games_open.ts");
        const { TERMINAL_NAMES } = await import("./workspace/launch.ts");
        const r = await openGame(config, id, { terminal: str(opt.terminal), quiet: opt.quiet === true });
        if (opt.json === true) console.log(JSON.stringify(r));
        else if (r.opened) console.log(`Opened ${r.name} in ${TERMINAL_NAMES[r.opened]}.`);
        else console.log(`No Rex, cmux or tmux to open it in${r.notes.length ? ` (${r.notes.join("; ")})` : ""}: ggd studio --game ${r.game} runs the studio in this terminal.`);
        return r.opened ? 0 : 1;
      },
    });
  }
  // `ggd join CODE`: setup for joining, with the studio, the repo and the share link taken from an invite code.
  if (cmd === "join") {
    if (pos.length !== 1) throw new Error("ggd join CODE: the invite code your host sent (XXXX-XXXX-XXXX-XXXX)");
    // --peek: what the code says (the studio, the game, the role), for the setup windows to show before the person goes on.
    if (opt.peek === true) {
      const { inviteApi, peekCode } = await import("./host_join.ts");
      try {
        const p = await peekCode(pos[0], inviteApi());
        if (opt.json === true) console.log(JSON.stringify({ ok: true, invite: p }));
        else console.log([`Invite code ${p.code}: ${p.game ?? "a game"} at ${p.studio}, as ${p.role} once your host approves you.`, p.repo ? `  repo: ${p.repo}` : "  no repo: you start a local workspace", p.share ? "  it carries a Tailscale share: accept it in your browser when setup opens it" : ""].filter(Boolean).join("\n"));
        return 0;
      } catch (e) {
        if (opt.json !== true) throw e;
        console.log(JSON.stringify({ ok: false, error: (e as Error).message.split("\n")[0] }));
        return 1;
      }
    }
    // In Rex, --popout runs the join in a floating window over the agent, where the person sees it wait for the host.
    if (opt.popout === true && process.env.REX_BLOCK) {
      const { formatCode, parseCode } = await import("./host_join.ts");
      const code = parseCode(pos[0]);
      if (!code) throw new Error("That isn't an invite code: it looks like XXXX-XXXX-XXXX-XXXX (16 letters and digits).");
      return rexPopout(selfArgv(["join", formatCode(code)]), "GlassGames join");
    }
    opt.code = pos[0];
    pos.length = 0;
    cmd = "setup";
  }
  if (cmd === "setup" || cmd === "open") {
    if (cmd === "open" && pos.length) throw new Error("ggd open takes no words: it opens the studio, setting up first if needed");
    checkSetupOptions(opt, version());
    const { realDeps, setupCommand } = await import("./setup.ts");
    const setupOpt = {
      host: opt.host === true, join: str(opt.join), ...(str(opt.code) ? { code: str(opt.code) } : {}), noWait: opt["no-wait"] === true, yes: opt.yes === true, json: opt.json === true, only: str(opt.only), done: str(opt.done), repo: str(opt.repo), github: str(opt.github), dir: str(opt.dir), config: str(opt.config),
      assetCommand: str(opt["asset-command"]), tasks: str(opt.tasks), people: str(opt.people), githubUsers: str(opt["github-users"]), hostname: str(opt.hostname), tags: str(opt.tags), authKeyFile: str(opt["auth-key-file"]), engine: str(opt.engine), allowWsl: opt["allow-wsl"] === true,
      noOpen: opt["no-open"] === true, inviteGithub: opt["invite-github"] === true, applyTailscalePolicy: opt["apply-tailscale-policy"] === true, tailscaleApiKeyFile: str(opt["tailscale-api-key-file"]), tailnet: str(opt.tailnet),
      invite: str(opt.invite), addClaudeMcp: opt["add-claude-mcp"] === true, noAgent: opt["no-agent"] === true, claimDevices: opt["claim-devices"] === true, installMissing: opt["install-missing"] === true, newWorkspace: opt["new-workspace"] === true, name: str(opt.name), newGithub: str(opt["new-github"]), public: opt.public === true,
      openStudio: cmd === "open" || opt["open-studio"] === true,
    };
    // `--join` without a name is a typo, not "ask me": it would swallow the next flag.
    if (opt.join === "" || opt.join === true) throw new Error("--join HOST: the studio's machine name");
    return setupCommand(pos[0], setupOpt, realDeps());
  }
  if (cmd === "skill") {
    if ((pos[0] ?? "show") !== "show") throw new Error("ggd skill show");
    const { skillText } = await import("./skill.ts");
    process.stdout.write(skillText());
    return 0;
  }
  if (cmd === "mcp") {
    const { serveMcp } = await import("./mcp.ts");
    await serveMcp(str(opt.config), str(opt.game));
    return 0;
  }
  if (cmd === "bridge") {
    // The owner's computer (a Mac, Linux or Windows PC): what the shared studio's container asks for, as a background service.
    const svc = await import("./bridge_service.ts");
    const sub = pos[0] ?? "status";
    const config = path.resolve(str(opt.config) ?? defaultConfig());
    if (sub === "install") {
      const cfg = loadConfig(config);
      console.log(`Installed ${svc.install({ config, ...(cfg.github ? { github: cfg.github } : {}) })}`);
      if (process.platform === "linux") console.log(svc.LINGER_HINT);
      if (process.platform === "win32") console.log(`The bridge runs as the scheduled task "${svc.TASK}" at logon (no window); its log: ${svc.winLog()}`);
      // docker-compose.yml mounts ../hub-mirror beside a source checkout; anywhere else, it needs to be told.
      if (cfg.github && packaged) console.log(`For docker compose: export HUB_MIRROR=${svc.mirrorRoot()}`);
      await new Promise((r) => setTimeout(r, 1500));
    } else if (sub === "uninstall") {
      console.log(svc.uninstall({ ifMine: "if-mine" in opt }) === "removed" ? "Removed the bridge service." : "The bridge task isn't this ggd's: left it alone (and ended any bridge still running from this ggd).");
      return 0;
    } else if (sub === "restart") {
      // --if-idle (what the apps' updates use): only when nobody is in a studio hosted here, and when that can be told.
      if ("if-idle" in opt) {
        const { realUpdateDeps } = await import("./update_cmd.ts");
        const deps = await realUpdateDeps();
        try {
          const who = deps.studio.hosting() ? await deps.studio.connected() : [];
          if (who === undefined || who.length > 0) {
            console.log("Left the bridge service as it is: someone may be in the studio (or that can't be told). ggd bridge restart does it anyway.");
            return 0;
          }
        } finally {
          fs.rmSync(deps.tmpRoot, { recursive: true, force: true });
        }
      }
      console.log(svc.restart() === "restarted" ? "Restarted the bridge service." : "The bridge service isn't installed (ggd bridge install).");
      await new Promise((r) => setTimeout(r, 1500));
    } else if (sub !== "status") throw new Error("ggd bridge install|status|restart|uninstall");
    console.log(await svc.status());
    return 0;
  }
  if (cmd === "workspace") {
    const { projectInfo, runWorkspace } = await import("./workspace/run.ts");
    let info = projectInfo(str(opt.config), loadConfig);
    // --game: the workspace on one game of the studio: its name and folder, and your settings for it.
    const gameKey = str(opt.game);
    let game: { id: string } | undefined;
    if (gameKey !== undefined && info.configFile && pos[0] !== "setup") {
      const { chooseGame } = await import("./games.ts");
      const g = chooseGame(loadConfig(info.configFile), gameKey);
      game = g;
      info = { name: g.name, repo: g.repo ?? info.repo, configFile: info.configFile };
    } else if (gameKey !== undefined && pos[0] !== "setup") {
      // A co-dev has no hub.json of the studio's: the game's id goes to the shared studio, which knows its games.
      if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(gameKey)) throw new Error(`"${gameKey.slice(0, 40)}" isn't a game id (lowercase letters, digits and dashes)`);
      game = { id: gameKey };
    }
    if (pos[0] === "setup") {
      const { runSetup } = await import("./workspace/setup.ts");
      await runSetup();
      return 0;
    }
    // `ggd workspace open` opens it (as `ggd workspace` does); `ggd workspace setup` asks for the layout again.
    if (pos[0] === "open") pos.shift();
    if (pos[0] === "launch") {
      // From outside any terminal (the Mac app, once setup is done): the workspace laid out in Rex, cmux or tmux, the
      // first one here. Exit 1 when there is none, and the caller opens its own windows.
      const { launchWorkspace, realLaunchDeps, TERMINAL_APPS, TERMINAL_NAMES } = await import("./workspace/launch.ts");
      const { LAYOUTS } = await import("./workspace/layouts.ts");
      const { loadSettings } = await import("./workspace/saved.ts");
      const { effectiveSettings, noteOpened } = await import("./games.ts");
      const saved = game ? effectiveSettings(game.id) : loadSettings();
      if (game) noteOpened(game.id);
      const terminal = str(opt.terminal);
      if (terminal !== undefined && !(TERMINAL_APPS as readonly string[]).includes(terminal)) throw new Error(`--terminal is one of ${TERMINAL_APPS.join(", ")}`);
      const layout = str(opt.layout) ?? saved.layout ?? "minimal";
      if (!Object.hasOwn(LAYOUTS, layout)) throw new Error(`--layout is one of ${Object.keys(LAYOUTS).join(", ")}`);
      // A co-dev's workspace: the shared studio over SSH, and the agent in their own copy of the game.
      const remote = saved.remote;
      const dir = remote !== undefined ? (saved.repo ?? info.repo) : info.repo;
      const agentArgs = [...(str(opt.agent) ? ["--agent", str(opt.agent)!] : []), ...(opt.start === true ? ["--start"] : []), ...(remote !== undefined ? ["--repo", dir] : [])];
      const r = await launchWorkspace({ name: info.name, dir, layout: layout as keyof typeof LAYOUTS, agentArgs, ...(game ? { game: game.id } : {}), ...(remote !== undefined ? { remote } : info.configFile ? { config: info.configFile } : {}), ...(terminal ? { only: terminal as (typeof TERMINAL_APPS)[number] } : {}), quiet: opt.quiet === true }, realLaunchDeps());
      if (opt.json === true) console.log(JSON.stringify(r));
      else if (r.opened) console.log(`Opened the workspace in ${TERMINAL_NAMES[r.opened]}.`);
      else console.log(`No Rex, cmux or tmux to open it in${r.notes.length ? ` (${r.notes.join("; ")})` : ""}: ggd open runs the studio in this terminal.`);
      return r.opened ? 0 : 1;
    }
    if (pos[0] === "agent-pane") {
      const { runAgentPane } = await import("./workspace/pane.ts");
      const repo = str(opt.repo) ? path.resolve(str(opt.repo)!) : info.repo;
      // A game's own default agent: read from, and saved to, its settings file.
      const agentFile = game ? (await import("./games.ts")).gameSettingsPath(game.id) : undefined;
      return runAgentPane({ repo, project: info.name, agent: str(opt.agent), start: opt.start === true, ...(agentFile ? { agentFile } : {}), ...(game ? { game: game.id } : {}), ...(opt["no-auto-start"] === true ? { noAutoStart: true } : {}), ...(info.configFile && !str(opt.repo) ? { config: info.configFile } : {}), ...(str(opt["own-window"]) ? { ownWindow: str(opt["own-window"]) } : {}) }); // --repo means remote mode: no hub MCP
    }
    return runWorkspace({ agent: str(opt.agent), start: opt.start === true, reset: opt.reset === true, setup: opt.setup === true, reopen: opt.reopen === true, remote: str(opt.remote), local: opt.local === true, repo: str(opt.repo), ...(game ? { game: game.id } : {}) }, info);
  }
  const cfg = loadConfig(str(opt.config) ?? defaultConfig());
  const sources = new Sources(cfg);
  if (cmd === "sources") {
    for (const s of cfg.sources) console.log(`${s.id}\t${s.name}\t${s.repo}`);
    return 0;
  }
  if (cmd === "task" || cmd === "tasks") return taskCommand(cfg, cmd === "tasks" ? "list" : (pos.shift() ?? "list"), pos, opt);
  if (cmd === "features" || cmd === "feature") {
    const f = localDump(cfg);
    if (!f) throw new Error("hub.json has no project, so there is no Feature Dump.");
    const sub = cmd === "features" ? "list" : (pos.shift() ?? "list");
    const list = await f.dump.list(f.me);
    if (sub === "list") {
      console.log(list.length ? list.map((x) => describeFeature(x, opt.full === true)).join(opt.full === true ? "\n\n" : "\n") : "The Feature Dump is empty: ggd feature add \"a weapon crafting system\"");
      return 0;
    }
    if (sub === "add") {
      const title = pos.join(" ");
      if (!title) throw new Error("ggd feature add TITLE [--pitch TEXT]");
      console.log(`Added ${await f.dump.add(title, f.me, str(opt.pitch) ?? "")}`);
      return 0;
    }
    const target = findFeature(list, pos.shift() ?? "");
    if (sub === "show") return console.log(describeFeature(target, true)), 0;
    if (sub === "like" || sub === "dislike" || sub === "unvote") {
      const fb = await f.dump.vote(target.id, f.me, sub === "like" ? 1 : sub === "dislike" ? -1 : 0);
      console.log(`${target.title}: ▲${[...fb.votes.values()].filter((v) => v === 1).length} ▼${[...fb.votes.values()].filter((v) => v === -1).length}`);
      return 0;
    }
    if (sub === "comment") {
      const t = pos.join(" ");
      if (!t) throw new Error("ggd feature comment ID TEXT");
      await f.dump.comment(target.id, f.me, t);
      console.log(`Commented on ${target.title}.`);
      return 0;
    }
    throw new Error(`Unknown: feature ${sub}. See: ggd help`);
  }
  const id = str(opt.source) ?? cfg.sources[0]?.id;
  if (!id || !sources.find(id)) throw new Error(`No source "${id ?? ""}" in hub.json. See: ggd sources`);
  const at = str(opt.at);

  if (cmd === "list") {
    const { assets, built } = await load(sources, id, at, { build: true });
    console.log(`${assets.name} at ${built.commit}`);
    for (const it of assets.items) {
      if (it.kind === "header") console.log(`\n${it.label}`);
      else if (it.kind === "anim") console.log(`  ${it.anim.key.padEnd(26)} ${String(it.anim.frames[0].length).padStart(3)} frames · ${Math.round(it.anim.secs * 1000)} ms${it.anim.loop ? " · loops" : ""}${it.anim.variants.length > 1 ? ` · ${it.anim.variants.length} plates` : ""}`);
      else console.log(`  ${it.scene.key.padEnd(26)} ${String(it.scene.count).padStart(3)} frames · ${it.scene.fps} fps · ${it.scene.w} × ${it.scene.h}`);
    }
    return 0;
  }

  if (cmd === "shot") {
    const key = pos[0];
    if (!key) throw new Error("Which asset? For example: ggd shot trooper/run --strip");
    const ground = str(opt.ground);
    if (ground && !GROUNDS.includes(ground)) throw new Error(`--ground is one of ${GROUNDS.join(", ")}`);
    const { assets } = await load(sources, id, at, { build: true });
    const { pic, label } = shot(assets, key, { frame: num(opt.frame), plate: str(opt.plate), zoom: num(opt.zoom), mirror: !!opt.mirror, strip: !!opt.strip, time: num(opt.time), ground: ground as Ground | undefined });
    const bytes = png(pic);
    const file = path.resolve(str(opt.o) ?? path.join(os.tmpdir(), `glassgames-${key.replace(/[^\w-]+/g, "-")}${opt.strip ? "-strip" : ""}.png`));
    fs.writeFileSync(file, bytes);
    if (opt.show || canShow()) process.stdout.write(inlineImage(bytes));
    console.log(`${file}\n${label}, ${pic.w} × ${pic.h} px`);
    return 0;
  }

  if (cmd === "check") {
    const { assets, manifest, built } = await load(sources, id, at, { build: true });
    const findings = lintAssets(assets, manifest.palette);
    if (opt.json) console.log(JSON.stringify({ commit: built.commit, findings }, null, 2));
    else {
      console.log(`${assets.name} at ${built.commit}: ${findings.filter((f) => f.level === "error").length} errors, ${findings.filter((f) => f.level === "warn").length} warnings, ${findings.filter((f) => f.level === "info").length} notes`);
      for (const f of findings) console.log(describe(f));
    }
    return findings.some((f) => f.level === "error") ? 1 : 0;
  }

  if (cmd === "diff") {
    const from = pos[0] ?? "HEAD";
    const to = pos[1];
    const before = await load(sources, id, from, { build: true });
    const after = await load(sources, id, to, { build: true });
    const d = diffAssets(before.assets, after.assets, before.manifest.palette, after.manifest.palette);
    if (opt.json) {
      console.log(JSON.stringify({ from: before.built.commit, to: after.built.commit, ...d }, null, 2));
      return 0;
    }
    console.log(`${from} (${before.built.commit.slice(0, 7)}) → ${to ?? "uncommitted changes"} (${after.built.commit.slice(0, 7)}): ${d.changes.length} changed, ${d.unchanged} unchanged${d.paletteChanged ? `, ${d.paletteChanged} palette colors changed` : ""}`);
    for (const c of d.changes) {
      const where = c.top.length ? ` (most: frame ${c.top[0].frame}${c.top[0].variant ? `, plate ${c.top[0].variant}` : ""}, ${c.top[0].changedPixels} px)` : "";
      console.log(`  ${c.status.padEnd(8)} ${c.key.padEnd(26)} ${c.changedFrames}/${c.totalFrames} frames${where}`);
    }
    const show = opt.show === true ? 3 : num(opt.show) ?? (canShow() ? 2 : 0);
    for (const c of d.changes.filter((c) => c.status === "changed").slice(0, show)) {
      const pic = diffPicture(before.assets, after.assets, c.key, c.top[0].frame, c.top[0].variant, c.kind === "scene" ? 2 : 4);
      if (!pic) continue;
      console.log(`\n${c.name}, frame ${c.top[0].frame}: before · after · what changed`);
      process.stdout.write(inlineImage(png(pic)));
    }
    return 0;
  }

  if (cmd === "export") {
    const { assets, built } = await load(sources, id, at, { build: true });
    const dir = path.resolve(str(opt.o) ?? path.join(process.cwd(), "atlas"));
    fs.mkdirSync(dir, { recursive: true });
    const atlas = buildAtlas(assets);
    fs.writeFileSync(path.join(dir, "atlas.png"), atlas.png);
    fs.writeFileSync(path.join(dir, "atlas.json"), `${JSON.stringify(atlas.json, null, 1)}\n`);
    const unique = new Set(Object.values(atlas.json.frames).map((f) => `${f.frame.x},${f.frame.y}`)).size;
    console.log(`${dir}/atlas.png (${atlas.json.meta.size.w} × ${atlas.json.meta.size.h}) and atlas.json: ${Object.keys(atlas.json.frames).length} frames (${unique} distinct), ${atlas.json.meta.frameTags.length} tags, from ${built.commit.slice(0, 7)}`);
    return 0;
  }

  throw new Error(`Unknown command "${cmd}". See: ggd help`);
}

if (import.meta.main) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      console.error(e instanceof RunError ? `${e.message}\n  ${e.detail.slice(0, 600)}` : (e as Error).message);
      process.exit(2);
    },
  );
}

export { assetKeys };
