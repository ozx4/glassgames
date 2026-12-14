// `ggd setup`: the one engine behind the installer and the agent command. Host a studio for your team, or join one;
// resumable (its progress is in ~/.config/glassgames/setup.json, 0600), so running it again skips what is done.
//
//   ggd setup [--host | --join HOST] [--yes] [--json] [--only STEP] [--done STEP,...] [flags below]
//   ggd setup status [--json]        each step: done, needed, blocked or skipped, and the command that does it
//
// In a terminal it asks. With --yes (or no terminal) it asks nothing: every answer is a flag, and anything that reaches
// outside this computer runs only with its own flag:
//   --invite-github              GitHub collaborator invites (gh api -X PUT repos/O/R/collaborators/USER)
//   --apply-tailscale-policy     writes the tailnet policy (with --tailscale-api-key-file PATH), after validating it
//   --add-claude-mcp             claude mcp add glassgames -- <ggd> mcp
// Secrets are only ever files (--tailscale-api-key-file, --auth-key-file), never an argument value, never printed.
// Every program it runs (git, gh, tailscale, claude, ssh, the clipboard, open) goes through deps.run, the Tailscale API
// through deps.fetch, `ggd host` through deps.host, and the service through deps.service: tests fake all of them.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import { ensure as ensureService, LINGER_HINT, probe, type Probe } from "./bridge_service.ts";
import { loadConfig, parseConfig, TS_NAME, type Role } from "./config.ts";
import { devices as hostDevices, type HostOptions, people as hostPeople, realDeps as realHostDeps, status as hostStatus, up as hostUp } from "./host.ts";
import { DEFAULT_HOSTNAME, INSTALL_URL, joinLines, parsePeople, policyLines, policySources, SIGN_IN, validLogin } from "./host_core.ts";
import { GH_USER, githubPermission, inviteCollaborator } from "./github_invite.ts";
import { INVITE_URL } from "./host_invite.ts";
import { firstLine, openCommand, type Run as HostRun } from "./host_run.ts";
import { restrictToUser } from "./private.ts";
import { winTool } from "./winsys.ts";
import { CONTAINER, gameOf, parseInspect } from "./host_core.ts";
import { makeShared } from "./shared_repo.ts";
import { needsStandUp, starterFiles } from "./stage.ts";
import { bridgePort, files as hostFiles, hostDir, readState, writePrivate } from "./host_state.ts";
import { starterConfig } from "./init.ts";
import { HUB_ROOT, defaultConfig, packaged, selfArgv, version } from "./self.ts";
import { compareVersions } from "./update.ts";
import { realSetupRun, type SetupRun } from "./setup_run.ts";
import { complete, invitees, plan, quote as shellArg, STEPS, type Answers, type Facts, type Mode, type Step } from "./setup_steps.ts";
import { HujsonError, mergePolicyText, parseHujsonPolicy } from "./setup_hujson.ts";
import { diffLines, getPolicy, keyFileWarning, mergePolicy, parseStrictPolicy, POLICY_PAGE, readKeyFile, setPolicy, validatePolicy, type Added, type Api, type Fetch } from "./setup_tailscale.ts";
import { isRemote, loadSettings, parseRemote, saveSettings, settingsPath } from "./workspace/saved.ts";
import { DEPS, installDep, realDepsEnv, type DepId, type DepsEnv } from "./deps.ts";
import { codeId, inviteApi, openInvite, parseCode, TOKEN } from "./host_join.ts";

export { INSTALL_URL };
export const PLUGIN_MARKETPLACE = "ozx4/glassgames";

export interface SetupOptions {
  host?: boolean;
  join?: string;
  /** An invite code (XXXX-XXXX-XXXX-XXXX): the studio, the repo and a share link come from it (ggd join CODE). */
  code?: string;
  /** With a code: knock and stop, instead of waiting for the host to answer. */
  noWait?: boolean;
  yes?: boolean;
  /** The person said yes to installing what setup needs and the computer lacks (the GitHub CLI, Tailscale, git's tools, Docker Engine). `--yes` alone never installs software. */
  installMissing?: boolean;
  json?: boolean;
  only?: string;
  done?: string;
  repo?: string;
  github?: string;
  dir?: string;
  config?: string;
  assetCommand?: string;
  tasks?: string;
  people?: string;
  githubUsers?: string;
  hostname?: string;
  tags?: string;
  authKeyFile?: string;
  /** `--engine colima|docker`: the container engine for a new host (src/engine.ts). */
  engine?: string;
  /** `--allow-wsl`: this Windows PC may have WSL installed (one admin prompt) for hosting. */
  allowWsl?: boolean;
  noOpen?: boolean;
  inviteGithub?: boolean;
  applyTailscalePolicy?: boolean;
  tailscaleApiKeyFile?: string;
  tailnet?: string;
  /** Join: the host's Tailscale invite link. */
  invite?: string;
  addClaudeMcp?: boolean;
  noAgent?: boolean;
  /** Claim this computer's Tailscale tags for the studio's one owner (the devices step); a terminal asks instead. */
  claimDevices?: boolean;
  /** No game repo (or no GitHub): start a local workspace in ~/GlassGames/NAME (--name) or workspace-ID. */
  newWorkspace?: boolean;
  /** Host: the new local workspace's name (its folder under ~/GlassGames). */
  name?: string;
  /** Host: a new game on GitHub: OWNER/NAME is created (gh repo create) from a game started in ~/GlassGames/NAME. */
  newGithub?: string;
  /** With newGithub: the new repo is public (private otherwise). */
  public?: boolean;
  /**
   * Open the studio once setup is complete, without asking (`ggd open`, and the installers' "Open when installed"):
   * the workspace in Rex, else the studio in this terminal. A run that finds everything done opens it at once.
   */
  openStudio?: boolean;
}

export interface SetupDeps {
  run: SetupRun;
  out: (line: string) => void;
  err: (line: string) => void;
  /** A person is at the terminal. */
  tty: boolean;
  ask: (question: string) => Promise<string>;
  env: NodeJS.ProcessEnv;
  home: string;
  cwd: string;
  platform: NodeJS.Platform;
  fetch: Fetch;
  /** Waits between knocks while the host decides (a test passes one that returns at once). */
  sleep?: (ms: number) => Promise<void>;
  /** setup.json. */
  stateFile: string;
  /** The workspace's settings file. */
  settingsFile: string;
  /** The program an MCP client runs as `<ggd> mcp`. */
  ggd: string;
  service: { ensure: (t: { config: string; game?: string }) => Promise<"unchanged" | "installed">; probe: () => Promise<Probe> };
  /** What `ggd deps` is given (tests replace the downloads and the vendors' installers). */
  deps?: Partial<DepsEnv>;
  /** The hash of the code this ggd would build the studio from (host mode compares it with the running studio's). */
  contextHash: () => string;
  /** `ggd host up` and `ggd host status`, given the lines to print. */
  host: {
    up: (o: HostOptions, io: { out: (l: string) => void; tty: boolean }) => Promise<number>;
    status: (o: HostOptions, io: { out: (l: string) => void }) => Promise<number>;
    /** `ggd host devices SUB ...` */
    devices: (args: string[], o: HostOptions, io: { out: (l: string) => void }) => Promise<number>;
    /** `ggd host people SUB ...` */
    people: (args: string[], o: HostOptions, io: { out: (l: string) => void }) => Promise<number>;
  };
}

export const stateFilePath = (env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string => {
  const base = env.XDG_CONFIG_HOME && path.isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : path.join(home, ".config");
  return path.join(base, "glassgames", "setup.json");
};

/** A Run for setup in which `docker` goes to the host's engine-aware Run and every other program to the setup one. */
export function routeDocker(host: () => HostRun, other: SetupRun): SetupRun {
  return (cmd, args, o) => (cmd === "docker" ? host()(cmd, args, o) : other(cmd, args, o));
}

export function realDeps(): SetupDeps {
  const tty = !!process.stdin.isTTY && !!process.stdout.isTTY;
  // docker goes through the host's engine-aware Run (the studio's own engine or the recorded Docker context), never the
  // PATH's docker in whatever context the person has selected: setup asks the same engine the studio runs on.
  let hostRun: HostRun | undefined;
  const run = routeDocker(() => (hostRun ??= realHostDeps().run), realSetupRun);
  const port = (): number => bridgePort(process.env, hostDir());
  return {
    run,
    out: (l) => console.log(l),
    err: (l) => console.error(l),
    tty,
    ask: async (q) => {
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      try {
        return (await rl.question(q)).trim();
      } finally {
        rl.close();
      }
    },
    env: process.env,
    home: os.homedir(),
    cwd: process.cwd(),
    platform: process.platform,
    fetch: (url, init) => fetch(url, init),
    stateFile: stateFilePath(),
    settingsFile: settingsPath(),
    ggd: packaged ? process.execPath : path.join(HUB_ROOT, "bin", "ggd"),
    service: { ensure: (t) => ensureService({ ...t, port: port() }), probe: () => probe({ port: port() }) },
    contextHash: () => realHostDeps().context.hash(),
    host: {
      up: (o, io) => hostUp(o, { ...realHostDeps(), out: io.out, tty: io.tty }),
      status: (o, io) => hostStatus(o, { ...realHostDeps(), out: io.out }),
      devices: (args, o, io) => hostDevices(args[0] ?? "list", args.slice(1), o, { ...realHostDeps(), out: io.out }),
      people: (args, o, io) => hostPeople(args[0] ?? "list", args.slice(1), o, { ...realHostDeps(), out: io.out }),
    },
  };
}

// ---------- the progress file ----------

interface State {
  version: 1;
  mode?: Mode;
  answers: Answers;
  marks: Record<string, string>;
}

function loadState(file: string): State {
  try {
    const j = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<State>;
    return { version: 1, ...(j.mode === "host" || j.mode === "join" ? { mode: j.mode } : {}), answers: j.answers && typeof j.answers === "object" ? j.answers : {}, marks: j.marks && typeof j.marks === "object" ? j.marks : {} };
  } catch {
    return { version: 1, answers: {}, marks: {} };
  }
}

function saveState(file: string, s: State): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  // The state holds a join code's token: on Windows the folder is the user's alone (no mode bits there).
  if (process.platform === "win32") restrictToUser(path.dirname(file), { dir: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writePrivate(tmp, `${JSON.stringify(s, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

// ---------- small pieces ----------

/**
 * A studio to join: the machine's short name on the tailnet (glassgames), or its full MagicDNS name
 * (glassgames.tail1234.ts.net). Nothing else: a dotted public name could pass the "is it on my tailnet" check by its
 * first label and then send ssh (and the person's trust in its host key) somewhere else.
 */
const HOST_NAME = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?|(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+ts\.net)$/;
/** owner/name. A part never starts with "-": gh would read it as a flag. */
const REPO_SPEC = /^[\w.][\w.-]{0,99}\/[\w.][\w.-]{0,99}$/;
const SKIP_DOTS = (s: string): boolean => s.split("/").some((p) => p === "." || p === "..");
const yes = (a: string): boolean => /^y(es)?$/i.test(a.trim());

/** owner/name from a GitHub remote URL (https or ssh), else undefined. */
export function githubOf(remote: string): string | undefined {
  const m = /^(?:https:\/\/(?:[^@/]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(remote.trim());
  return m && REPO_SPEC.test(`${m[1]}/${m[2]}`) && !SKIP_DOTS(`${m[1]}/${m[2]}`) ? `${m[1]}/${m[2]}` : undefined;
}

const expand = (p: string, home: string, cwd: string): string => path.resolve(cwd, p.startsWith("~/") ? path.join(home, p.slice(2)) : p);

/**
 * The links a tool prints for a person to open: Tailscale's own sign-in and admin pages only, printable characters
 * only. Other text (a remote studio's ssh banner, say) could otherwise put a phishing link in front of the person as a
 * "setup link".
 */
const urlsIn = (text: string): string[] => [...new Set(text.match(/https:\/\/[^\s"'<>)]+/g) ?? [])].filter((u) => SIGN_IN.test(u));

function githubUsersOf(spec: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of spec.split(",").map((p) => p.trim()).filter(Boolean)) {
    const [login, user] = part.split("=");
    if (!login || !user || !GH_USER.test(user)) throw new Error(`--github-users: "${part}" should be login=githubname`);
    out[validLogin(login)] = user;
  }
  return out;
}

const serializePeople = (p: Record<string, Role>): string => Object.entries(p).map(([l, r]) => `${l}=${r}`).join(",");

// ---------- the engine ----------

export async function setupCommand(sub: string | undefined, o: SetupOptions, d: SetupDeps): Promise<number> {
  if (sub !== undefined && sub !== "status") throw new Error("ggd setup [--host | --join HOST] [--yes] [--json] | ggd setup status [--json]");
  const say = o.json ? d.err : d.out;
  const interactive = d.tty && !o.yes && !o.json;
  const st = loadState(d.stateFile);
  const urls: string[] = [];
  const noteUrls = (text: string): void => void urls.push(...urlsIn(text).filter((u) => !urls.includes(u)));
  // An invite code: where the studio is, the repo and (for another tailnet) a share link, opened here with the code.
  if (o.code !== undefined) {
    if (o.host) throw new Error("an invite code is for joining a studio, not hosting one");
    const code = parseCode(o.code);
    if (!code) throw new Error("That isn't an invite code: it looks like XXXX-XXXX-XXXX-XXXX (16 letters and digits).");
    const box = await inviteApi(d.fetch).get(codeId(code));
    if (!box) throw new Error("That code isn't known: it may have expired, been used or been revoked. Ask your host for a new one.");
    const p = openInvite(code, box.box);
    // The studio's full name on its tailnet when the code says it: ssh then trusts the name the host gave, not a short one.
    o = { ...o, join: p.tailnet ? `${p.studio}.${p.tailnet}` : p.studio, ...(o.repo === undefined && p.repo ? { repo: p.repo } : {}), ...(o.invite === undefined && p.share ? { invite: p.share } : {}) };
    st.answers.joinToken = p.token;
    say(`Invite code accepted: joining ${p.game ?? "the studio"} at ${p.studio}, as ${p.role} once your host approves you.`);
  }

  // The mode: a flag, else the last run's, else ask. Hosting needs a Mac, Linux or Windows computer (the bridge runs as
  // a launchd agent, a systemd unit or a scheduled task there); on any other, a computer saved as a host (found when the
  // Windows installer's "Open when installed" carried on hosting into "the bridge service is for a Mac or Linux",
  // 2026-12-11, before Windows could host) joins instead.
  if (o.host && o.join !== undefined) throw new Error("--host or --join HOST, not both");
  const canHost = d.platform === "darwin" || d.platform === "linux" || d.platform === "win32";
  if (o.host && !canHost) throw new Error("hosting a studio needs a Mac, Linux or Windows computer (its background service runs there): from this one, join a studio with ggd setup --join HOST");
  let mode: Mode | undefined = o.host ? "host" : o.join !== undefined ? "join" : st.mode;
  if (!canHost && mode === "host") {
    if (sub !== "status") say("This computer was set up to host a studio, which needs a Mac, Linux or Windows computer: it joins one instead.");
    // A status run saves nothing, so it never reaches the switch below: it reports the join with nothing done yet.
    else (st.answers = {}), (st.marks = {});
    mode = "join";
  } else if (!canHost && !mode && sub !== "status") {
    say("This computer joins a studio (hosting one needs a Mac, Linux or Windows computer).");
    mode = "join";
  }
  // A Windows PC nobody has said a side for and nobody is at (a script, a service): it joins, as every Windows PC did
  // before it could host. At a terminal (the installer's "Open when installed" runs `ggd open` in an interactive
  // PowerShell) it asks host or join below, like a Mac, and never hosts unless the person chooses.
  if (!mode && d.platform === "win32" && !interactive && sub !== "status") {
    say("No side chosen, so this computer joins a studio (to host one: ggd setup --host).");
    mode = "join";
  }
  if (!mode && sub !== "status") {
    if (!interactive) throw new Error("say which side: ggd setup --host (host a studio for your team) or ggd setup --join HOST (join one)");
    const a = (await d.ask("Do you want to host a studio for your team, or join one? [host/join] ")).toLowerCase();
    if (a.startsWith("h")) mode = "host";
    else if (a.startsWith("j")) mode = "join";
    else throw new Error("answer host or join (or run ggd setup --host / --join HOST)");
  }
  if (!mode) {
    const text = canHost ? "No side chosen yet: ggd setup --host (host a studio) or ggd setup --join HOST (join one)." : "Not set up yet: ggd setup --join HOST (join a studio; hosting one needs a Mac, Linux or Windows computer).";
    if (o.json) d.out(JSON.stringify({ mode: null, complete: false, steps: [], urls: [], next: canHost ? "ggd setup --host   or   ggd setup --join HOST" : "ggd setup --join HOST" }, null, 2));
    else d.out(text);
    return 1;
  }
  if (o.join !== undefined) o = { ...o, join: o.join.toLowerCase().replace(/\.$/, "") };
  if (o.join !== undefined && !HOST_NAME.test(o.join)) throw new Error(`--join: "${o.join.slice(0, 60)}" isn't a machine name like glassgames`);
  if (mode === "join" && o.join === undefined && !st.answers.host && sub !== "status") {
    if (!interactive) throw new Error("ggd setup --join HOST: the studio's machine name on your tailnet (the host sends it to you)");
    const h = (await d.ask("The studio's machine name on your tailnet (the host sends it to you): ")).trim().toLowerCase().replace(/\.$/, "");
    if (!HOST_NAME.test(h)) throw new Error(`"${h.slice(0, 60)}" isn't a machine name like glassgames`);
    o = { ...o, join: h };
  }
  if (st.mode && st.mode !== mode && sub !== "status") {
    say(`Switching this computer's setup from ${st.mode} to ${mode}: the earlier answers are set aside.`);
    st.answers = {};
    st.marks = {};
  }

  // The answers: this run's flags win over the saved ones.
  const a: Answers = st.answers;
  if (o.repo !== undefined && mode === "host") a.repo = expand(o.repo, d.home, d.cwd);
  if (o.github !== undefined) {
    if (!REPO_SPEC.test(o.github) || SKIP_DOTS(o.github)) throw new Error("--github is owner/name");
    a.github = o.github;
  }
  if (o.newGithub !== undefined) {
    if (mode !== "host") throw new Error("--new-github is for hosting a studio (--host)");
    if (!REPO_SPEC.test(o.newGithub) || SKIP_DOTS(o.newGithub)) throw new Error("--new-github is owner/name");
    if (o.github !== undefined && o.github.toLowerCase() !== o.newGithub.toLowerCase()) throw new Error("--github brings a repo you have and --new-github makes one: give one of them");
    a.github = o.newGithub;
  }
  if (o.public && o.newGithub === undefined) throw new Error("--public goes with --new-github (the new repo is private without it)");
  if (o.tasks !== undefined) {
    if (o.tasks !== "list" && o.tasks !== "glasswitness") throw new Error("--tasks is list or glasswitness");
    a.tasks = o.tasks;
  }
  if (o.assetCommand !== undefined) a.assetCommand = o.assetCommand;
  if (o.people !== undefined) a.people = o.people === "none" ? {} : parsePeople(o.people);
  if (o.githubUsers !== undefined) a.githubUsers = { ...a.githubUsers, ...githubUsersOf(o.githubUsers) };
  if (o.hostname !== undefined) {
    if (!TS_NAME.test(o.hostname)) throw new Error("--hostname is a machine name: lowercase letters, digits and dashes");
    a.hostname = o.hostname;
  }
  if (o.tags !== undefined) a.tags = o.tags;
  if (o.join !== undefined) a.host = o.join;
  if (o.invite !== undefined) {
    if (mode !== "join") throw new Error("--invite is for joining a studio (--join HOST)");
    if (!INVITE_URL.test(o.invite)) throw new Error("--invite: that isn't a Tailscale invite link (https://login.tailscale.com/admin/invite/...): ask the host to send it again");
    a.invite = o.invite;
  }
  if (mode === "join" && o.repo !== undefined) {
    const spec = o.repo;
    const fromStudio = /^studio:([\w-][\w.-]{0,99})$/.exec(spec);
    if (spec.startsWith("studio:") && (!fromStudio || fromStudio[1].endsWith(".git"))) throw new Error(`--repo ${spec.slice(0, 60)}: the studio's shared repo is studio:NAME (the host's line has it)`);
    if (fromStudio) {
      // The game without GitHub: cloned from the studio into the GlassGames folder, as the host keeps it.
      a.cloneRepo = spec;
      if (!o.dir) a.dir = path.join(d.home, "GlassGames", fromStudio[1]);
    } else if (REPO_SPEC.test(spec) && !SKIP_DOTS(spec) && !fs.existsSync(expand(spec, d.home, d.cwd))) {
      a.cloneRepo = spec;
      if (!o.dir) a.dir = path.join(d.cwd, spec.split("/")[1]);
    } else a.dir = expand(spec, d.home, d.cwd);
  }
  if (o.dir !== undefined) a.dir = expand(o.dir, d.home, d.cwd);
  for (const id of (o.done ?? "").split(",").map((s) => s.trim()).filter(Boolean)) {
    if (!STEPS.some((s) => s.id === id && s.mode === mode)) throw new Error(`--done: no step "${id}" (ggd setup status lists them)`);
    st.marks[id] = "done";
  }
  // A claim asked for now overrides an earlier no (left out): the step runs again and claims.
  if (o.claimDevices && !(o.done ?? "").split(",").map((s) => s.trim()).includes("devices")) st.marks.devices = "wanted";
  if (o.noAgent) st.marks.agent = "skipped";
  if (o.only !== undefined && !STEPS.some((s) => s.id === o.only && s.mode === mode)) throw new Error(`--only: no step "${o.only}" (ggd setup status lists them)`);
  st.mode = mode;
  const configFile = path.resolve(o.config ?? d.env.GLASSGAMES_CONFIG ?? defaultConfig(d.env));
  if (sub !== "status") saveState(d.stateFile, st);

  const ctx = { o, d, st, a, mode, say, interactive, urls, noteUrls, configFile };

  if (sub === "status") return report(ctx, await observe(ctx), true);
  await provideMissing(ctx);

  // Run what is needed, one step at a time, looking again after each.
  const tried = new Set<string>();
  let failed = false;
  for (;;) {
    const steps = plan(await observe(ctx));
    const next = steps.find((s) => s.status === "needed" && !tried.has(s.id) && (o.only === undefined || s.id === o.only));
    if (!next) {
      if (o.only !== undefined) {
        const s = steps.find((x) => x.id === o.only);
        if (s && !tried.has(s.id)) say(`${s.id}: ${s.status}${s.detail ? ` (${s.detail})` : ""}`);
      }
      break;
    }
    tried.add(next.id);
    say(`\n== ${next.title}`);
    try {
      await (mode === "host" ? hostAction : joinAction)(ctx, next.id);
    } catch (e) {
      say(`${next.id} failed: ${firstLine((e as Error).message) || "error"}`);
      failed = true;
      break;
    }
    saveState(d.stateFile, st);
  }
  saveState(d.stateFile, st);
  const facts = await observe(ctx);
  // Opening an all-done setup (the Start menu's GlassGames, or `ggd open`) goes straight to the studio, no step list.
  const quiet = o.openStudio === true && !o.json && !failed && tried.size === 0 && complete(plan(facts));
  const code = quiet ? 0 : await report(ctx, facts, false);
  if (failed) return 1;
  // A run of one step (--only) doesn't open anything.
  if (o.openStudio && code === 0 && o.only === undefined) {
    // What this run did (a co-dev's line, links to open) stays readable: the studio draws over the terminal.
    if (tried.size > 0 && interactive) await d.ask("\nSetup is done. Press Enter to open the studio... ");
    return openStudio(ctx);
  }
  return code;
}

/** Open the studio for this computer's side: the joiner's workspace on the shared studio, or the host's own studio. */
async function openStudio(c: Ctx): Promise<number> {
  const args = c.mode === "join" ? ["workspace", "open", "--remote", studioRemote(c), "--repo", c.a.dir!] : ["workspace", "open", "--local", "--config", c.configFile];
  // Only a person at a terminal gets it opened (an agent's shell, or --json, gets the command).
  if (!c.d.tty || c.o.json) {
    c.say(`Open the studio: ggd ${args.map(shellArg).join(" ")}`);
    return 0;
  }
  return (await c.d.run(c.d.ggd, args, { inherit: true })).ok ? 0 : 1;
}

/** What starting or fetching a game's folder needs (`ggd games add` makes one without a whole setup). */
export type GameCtx = Pick<Ctx, "d" | "say">;

interface Ctx {
  o: SetupOptions;
  d: SetupDeps;
  st: State;
  a: Answers;
  mode: Mode;
  say: (l: string) => void;
  interactive: boolean;
  urls: string[];
  noteUrls: (t: string) => void;
  configFile: string;
  /** The studio machine's full name, once observe() has found it on the tailnet. */
  hostDns?: string;
}

/**
 * The studio as ssh and the workspace reach it: its full MagicDNS name when the tailnet lists it, else the name given.
 * A machine shared in from another tailnet has no short name on Windows ("DNS name does not exist"), while its full
 * name resolves everywhere (found joining from a Windows PC, 2026-12-11).
 */
const studioRemote = (c: Ctx): string => `studio@${c.hostDns ?? c.a.host}`;

/** What the studio's door says (with exit code 2) to a session with no terminal, once it has let the person in. */
const STUDIO_ANSWERED = /^The studio needs a terminal\./m;
/** The line after it, which names the GlassGames the studio runs (src/studio/app.ts); an older studio says none. */
const STUDIO_VERSION = /^GlassGames studio (\S+)$/m;

/** One line for a joiner whose ggd is older than the studio's (nothing when it isn't, or the studio didn't say). */
export function studioNewerNote(doorText: string, mine: string): string | undefined {
  const theirs = STUDIO_VERSION.exec(doorText)?.[1];
  if (!theirs || compareVersions(theirs, mine) !== 1) return undefined;
  return `The studio runs GlassGames ${theirs} and this ggd is ${mine}: run ggd update (or open the GlassGames app and use its Update button) so they match.`;
}
/** What it says (exit code 1) to someone whose Tailscale login isn't on its list; it comes first, so a banner
 * carrying both lines doesn't count as reached. */
const NOT_LISTED = /^You're not on this hub's list\./m;
/** ssh's own chatter (a host key learned the first time), which isn't the reason anything failed. */
const sshNoise = (err: string): string => err.split(/\r?\n/).filter((l) => !/^Warning: Permanently added /.test(l)).join("\n");

// ---------- what this computer lacks that GlassGames can put in place ----------

/** `ggd deps` for this run: the real downloads and installers, with this run's programs, output and environment. */
const depsEnv = (c: Ctx): DepsEnv => ({ ...realDepsEnv(c.say), platform: c.d.platform, home: c.d.home, env: c.d.env, run: c.d.run, tty: c.d.tty, ...(c.d.tty ? { ask: c.d.ask } : {}), ...c.d.deps });

/** gh is only wanted for a game on GitHub: one to bring, one to make, or a repo to clone. */
const needsGh = (c: Ctx): boolean => !!c.a.github || !!c.o.newGithub || (!!c.a.cloneRepo && !c.a.cloneRepo.startsWith("studio:"));

/**
 * Put in place what is missing and setup needs, once per run, and only with the person's yes: `--yes`, or a yes in a
 * terminal (the question names what will run). Without either it says what to do and goes on; the steps that need the
 * missing program then say so. A program that needs the person at an OS prompt (Apple's dialog, an administrator
 * password) is started and left in their hands; run setup again when it is done.
 */
async function provideMissing(c: Ctx): Promise<void> {
  const { d, say } = c;
  const e = depsEnv(c);
  const want: DepId[] = [];
  const missing = async (cmd: string, args: string[]): Promise<boolean> => (await d.run(cmd, args, { timeoutMs: 10_000 })).missing === true;
  if (d.platform === "darwin" ? (await d.run("/usr/bin/xcode-select", ["-p"], { timeoutMs: 10_000 })).ok === false : await missing("git", ["--version"])) {
    if (d.platform === "darwin" || d.platform === "linux") want.push("git");
  }
  if ((await tailscale(c, ["version"])).missing) want.push("tailscale");
  if (needsGh(c) && (await missing(d.env.GH_BIN ?? "gh", ["--version"]))) want.push("gh");
  if (c.mode === "host" && d.platform === "linux" && (await missing("docker", ["--version"]))) want.push("docker");
  for (const id of want) {
    const dep = DEPS[id];
    const plan = dep.plan({ platform: d.platform, arch: e.arch, exists: e.exists });
    let yes = c.o.installMissing === true;
    if (!yes && c.interactive) yes = await confirm(c, `${dep.name} isn't installed. ${plan.summary[0].toUpperCase()}${plan.summary.slice(1)}. Go ahead?`, true);
    if (!yes) {
      say(`${dep.name} isn't installed. ggd setup --install-missing installs it once the person says yes (or ggd deps install ${id}): ${plan.summary}.`);
      continue;
    }
    const r = await installDep(id, e, { consent: true });
    say(r.message);
  }
}

// ---------- looking at the computer ----------

async function isGit(c: GameCtx, dir: string): Promise<boolean> {
  if (!fs.existsSync(dir)) return false;
  const r = await c.d.run("git", ["-C", dir, "rev-parse", "--is-inside-work-tree"], { timeoutMs: 10_000 });
  return r.ok && r.out.trim() === "true";
}

const TAILSCALE_MAC_APP = "/Applications/Tailscale.app/Contents/MacOS/Tailscale";
/** The Windows client's CLI, where its installer puts it (it is on the PATH too, once a new terminal is opened). */
const tailscaleWin = (env: NodeJS.ProcessEnv): string => path.win32.join(env.ProgramFiles || "C:\\Program Files", "Tailscale", "tailscale.exe");

async function tailscale(c: Ctx, args: string[], timeoutMs = 15_000): Promise<{ ok: boolean; out: string; err: string; missing: boolean }> {
  const bins = [c.d.env.TAILSCALE_BIN, "tailscale", ...(c.d.platform === "darwin" ? [TAILSCALE_MAC_APP] : c.d.platform === "win32" ? [tailscaleWin(c.d.env)] : [])].filter((b): b is string => !!b);
  for (const bin of bins) {
    const r = await c.d.run(bin, args, { timeoutMs });
    if (!r.missing) return { ok: r.ok, out: r.out, err: r.err, missing: false };
  }
  return { ok: false, out: "", err: "", missing: true };
}

async function observe(c: Ctx): Promise<Facts> {
  const { d, a, mode } = c;
  const f: Facts = { mode, answers: a, marks: c.st.marks, platform: d.platform };
  const claude = await d.run("claude", ["--version"], { timeoutMs: 10_000 });
  f.claude = claude.ok;
  f.mcpAdded = claude.ok && (await d.run("claude", ["mcp", "get", "glassgames"], { timeoutMs: 15_000 })).ok;
  let cfgOk = false;
  if (!fs.existsSync(c.configFile)) f.config = "missing";
  else {
    try {
      const cfg = loadConfig(c.configFile);
      cfgOk = !!cfg.project && namesGame(cfg);
      f.config = cfgOk ? "ready" : "incomplete";
    } catch {
      f.config = "incomplete";
    }
  }
  const gh = await d.run(d.env.GH_BIN ?? "gh", ["--version"], { timeoutMs: 10_000 });
  f.gh = gh.missing || !gh.ok ? "missing" : (await d.run(d.env.GH_BIN ?? "gh", ["auth", "status"], { timeoutMs: 15_000 })).ok ? "ok" : "signed-out";

  if (mode === "host") {
    f.repoIsGit = a.repo ? await isGit(c, a.repo) : false;
    if (a.repo && f.repoIsGit && !a.github) {
      const r = await d.run("git", ["-C", a.repo, "remote", "get-url", "origin"], { timeoutMs: 10_000 });
      const g = r.ok ? githubOf(r.out) : undefined;
      if (g) a.github = g;
    }
    f.githubKnown = !!a.github;
    f.glasswitness = (await d.run(d.env.GLASSWITNESS_BIN ?? "glasswitness", ["--version"], { timeoutMs: 10_000 })).ok;
    f.serviceRunning = cfgOk && (await d.service.probe().catch(() => undefined))?.running === true;
    f.linger = await lingers(c);
    const hs = readState(hostDir(d.env, d.home));
    f.hostEnabled = hs.enabled && !!hs.run;
    f.hostPeople = hs.people;
    // The running studio's code against this ggd's: only when Docker answers and the container exists.
    if (f.hostEnabled) {
      const r = await d.run("docker", ["inspect", "--type", "container", CONTAINER], { timeoutMs: 20_000 });
      const now = r.ok ? parseInspect(r.out) : undefined;
      if (now && now.state !== "missing") {
        try {
          f.hostStale = now.contextHash !== d.contextHash();
        } catch {
          // A ggd without its build context: ggd host status says so.
        }
      }
    }
    f.tags = tagsOf(c);
    const me = await thisComputer(c);
    if (me) {
      f.selfRunning = me.running;
      // The studio's own tags are never a person's device (ggd host refuses the claim).
      f.selfTags = me.tags.filter((t) => !f.tags!.some((x) => x.toLowerCase() === t));
      f.selfTagPeers = me.peersWithTags(f.selfTags);
      if (me.login) f.selfLogin = me.login;
    }
    // This computer can't say whose it is: the running studio's machine can (it belongs to whoever approved its sign-in).
    // Looked at only while the studio's people are undecided: nobody yet, and nobody chosen.
    if (!f.selfLogin && f.hostEnabled && !Object.keys(f.hostPeople ?? {}).length && c.a.people === undefined && c.st.marks.people !== "done") {
      const s = await studioOwnerOf(c);
      if (s.owner) f.studioOwner = s.owner;
      if (s.otherTailnet) f.studioOtherTailnet = s.otherTailnet;
    }
    f.devices = devicesOf(c);
    if (cfgOk) {
      try {
        const people = loadConfig(c.configFile).people;
        if (Object.keys(people).length) f.cfgPeople = { ...people };
      } catch {
        // checked above
      }
    }
    f.authKey = !!c.o.authKeyFile || fs.existsSync(hostFiles(hostDir(d.env, d.home)).authKey);
    f.invited = Object.entries(c.st.marks).filter(([k, v]) => k.startsWith("invited:") && v === "done").map(([k]) => k.slice(8));
    return f;
  }
  const ts = await tailscale(c, ["status", "--json"]);
  if (ts.missing) f.tailscale = "missing";
  else {
    let j: { BackendState?: string; Self?: { Tags?: unknown }; Peer?: Record<string, { HostName?: string; DNSName?: string }> } = {};
    try {
      j = JSON.parse(ts.out) as typeof j;
    } catch {
      // not JSON: the daemon isn't running
    }
    f.tailscale = j.BackendState === "Running" ? "ok" : "signed-out";
    // A short name matches a peer's MagicDNS label; a full name matches its whole MagicDNS name. Never a prefix.
    const want = (a.host ?? "").toLowerCase();
    const short = !want.includes(".");
    const peer = HOST_NAME.test(want)
      ? Object.values(j.Peer ?? {}).find((p) => {
          const dns = (p.DNSName ?? "").toLowerCase().replace(/\.$/, "");
          return short ? dns.split(".")[0] === want : dns === want;
        })
      : undefined;
    f.hostReachable = !!peer;
    // A tagged computer sees only what the tailnet's policy gives its tags: no share reaches it (found on the owner's
    // PC, signed in to their own tailnet as tag:pc, 2026-12-11).
    const tags = Array.isArray(j.Self?.Tags) ? j.Self.Tags.filter((t): t is string => typeof t === "string") : [];
    if (tags.length) f.selfTags = tags;
    const dns = (peer?.DNSName ?? "").toLowerCase().replace(/\.$/, "");
    if (peer && dns.includes(".") && isRemote(`studio@${dns}`)) f.hostDns = c.hostDns = dns;
  }
  f.cloneIsGit = a.dir ? await isGit(c, a.dir) : false;
  const s = loadSettings(d.settingsFile);
  // Saved by an earlier run under either name counts.
  f.workspaceSaved = !!a.host && (s.remote === `studio@${a.host}` || (!!f.hostDns && s.remote === `studio@${f.hostDns}`)) && !!a.dir && s.repo === a.dir;
  return f;
}

async function report(c: Ctx, f: Facts, statusOnly: boolean): Promise<number> {
  const steps = plan(f);
  const done = complete(steps);
  const next = steps.find((s) => s.status === "needed") ?? steps.find((s) => s.status === "blocked");
  if (c.o.json) {
    // A host's report carries the line for co-devs (what the finish step prints), once the game is known: the Mac app
    // shows it without rebuilding it.
    const line = c.mode === "host" && c.a.repo ? coDevLine(c) : undefined;
    // standUp: the game isn't stood up yet, so the person's agent starts from its brief (the Mac app opens it).
    const standUp = needsStandUp(c.mode === "host" ? c.a.repo : c.a.dir);
    c.d.out(JSON.stringify({ mode: c.mode, complete: done, steps, urls: c.urls, ...(next?.command ? { next: next.command } : {}), ...(line ? { joinLine: line } : {}), ...(standUp ? { standUp: true } : {}) }, null, 2));
    return done ? 0 : 1;
  }
  c.d.out("");
  const mark: Record<Step["status"], string> = { done: "ok", needed: "..", blocked: "!!", skipped: "--" };
  for (const s of steps) c.d.out(`${mark[s.status].padEnd(3)}${s.id.padEnd(17)}${s.status.padEnd(8)}${s.detail}${s.outward ? "  [outward]" : ""}`);
  if (c.urls.length) {
    c.d.out("");
    for (const u of c.urls) c.d.out(`Open: ${u}`);
  }
  if (!done && next?.command) c.d.out(`\nNext: ${next.command}`);
  if (done && !statusOnly) c.d.out("\nSetup is complete.");
  return done ? 0 : 1;
}

// ---------- asking ----------

async function confirm(c: Ctx, question: string, def = false): Promise<boolean> {
  const a = await c.d.ask(`${question} ${def ? "[Y/n]" : "[y/N]"} `);
  return a.trim() === "" ? def : yes(a);
}

// ---------- the host's steps ----------

async function hostAction(c: Ctx, id: string): Promise<void> {
  const { o, d, a, st, say } = c;
  switch (id) {
    case "repo": {
      let dir = a.repo;
      let made = false;
      if (!dir && o.newWorkspace) (dir = await newWorkspace(c, o.name)), (made = true);
      // A new repo on GitHub: the game starts in ~/GlassGames/NAME and goes up to it (again: the game made last time).
      if (!dir && o.newGithub) dir = await createGame(c, o.newGithub, o.public === true);
      // A GitHub repo and no checkout named: clone it under ~/GlassGames (again: the clone made last time).
      if (!dir && a.github) dir = await cloneGame(c, a.github);
      if (!dir) {
        if (await isGit(c, d.cwd)) {
          if (!c.interactive || (await confirm(c, `Use this folder as the game's repo (${d.cwd})?`, true))) dir = d.cwd;
        }
        if (!dir && c.interactive) {
          // One question: a name starts a local game; owner/name is a GitHub repo, cloned here.
          const t = (await d.ask("Name your game (a local game), or give its GitHub repo as owner/name (one you have, or a new one): ")).trim();
          if (REPO_SPEC.test(t) && !SKIP_DOTS(t) && t.includes("/")) {
            a.github = t;
            // A repo GitHub doesn't have: made, after a yes (it reaches outside: a new repo on their account).
            if ((await missingOnGitHub(c, t)) && (await confirm(c, `${t} isn't on GitHub. Create it (private) and start the game in it?`, true))) dir = await createGame(c, t, false);
            else dir = await cloneGame(c, t);
          } else (dir = await newWorkspace(c, t || undefined)), (made = true);
        }
      }
      if (!dir) return say("Name the game: --new-workspace --name NAME for a local game, or --github OWNER/NAME for one on GitHub (or --repo PATH for a checkout you have).");
      if (!(await isGit(c, dir))) return say(`${dir} isn't a git checkout.`);
      a.repo = dir;
      const r = await d.run("git", ["-C", dir, "remote", "get-url", "origin"], { timeoutMs: 10_000 });
      const g = a.github ?? (r.ok ? githubOf(r.out) : undefined);
      if (g) a.github = g;
      say(`Game repo: ${dir}${a.github ? ` (GitHub ${a.github})` : made ? " (local)" : ""}`);
      return;
    }
    case "config": {
      if (fs.existsSync(c.configFile)) return say(`${c.configFile} exists but names no game (a "project" with its "repo", or "github"): add them by hand; setup never replaces a hub.json you wrote.`);
      if (!a.repo) return say("needs the game's repo first.");
      // No questions here: tasks in the built-in list and no art, unless the flags say otherwise (--tasks, --asset-command).
      a.assetCommand = a.assetCommand ?? "";
      if (!a.github && !a.shared) {
        // No GitHub: the team's commits meet in a shared repo beside the game, which co-devs reach through the studio.
        const name = path.basename(a.repo).replace(/[^\w.-]+/g, "-").replace(/^[.-]+|\.git$/g, "").slice(0, 60) || "game";
        const viaRun = async (args: string[]) => {
          const r = await d.run("git", args, { timeoutMs: 600_000 });
          if (!r.ok) throw new Error(`git ${args.find((x) => !x.startsWith("-")) ?? ""}: ${firstLine(r.err) || "failed"}`);
          return r.out;
        };
        const { bare, remote } = await makeShared(a.repo, path.join(d.home, "GlassGames", `${name}.git`), viaRun);
        a.shared = bare;
        say(`The team's shared repo: ${bare} (your folder shares to it as "${remote}"; co-devs reach it through the studio).`);
      }
      writeHubJson(c.configFile, a);
      say(`Wrote ${c.configFile}`);
      await (await import("./import/hook.ts")).importForSetup(c.configFile, d.run, say);
      return;
    }
    case "service": {
      const cfg = loadConfig(c.configFile);
      const r = await d.service.ensure({ config: c.configFile, ...(namesGame(cfg) ? { game: gameOf(cfg).name } : {}) });
      say(r === "installed" ? "Installed the GlassGames background service (the bridge)." : "The service was already in place.");
      // Linux stops a user's services at logout unless they linger: the studio would go with them.
      if ((await lingers(c)) === false) say(LINGER_HINT);
      return;
    }
    case "people": {
      // Whoever runs setup on the host owns the studio: their login, when this computer is signed in to the tailnet as them.
      const me = (await thisComputer(c))?.login;
      if (a.people === undefined && me) a.people = { [me]: "owner" };
      else if (a.people === undefined) {
        // This computer can't say whose it is (tagged, or no Tailscale here): whoever approved the studio's sign-in owns
        // it. The studio is up by now, so it takes them at once. They go in the studio's own list only, never in these
        // answers (ggd host up merges those back in), and the step is kept as chosen: a later run never adds them back.
        const { owner } = await studioOwnerOf(c);
        if (owner) {
          try {
            await d.host.people(["add", owner, "owner"], { config: c.configFile }, { out: () => {} });
          } catch (e) {
            return say(`Couldn't add ${owner} as the studio's owner (${firstLine((e as Error).message) || "failed"}): ggd host people add ${owner} owner`);
          }
          st.marks.people = "done";
          say(`${owner} approved the studio's sign-in, so they own it. Not them? ggd host people remove ${owner}. Add co-devs any time: ggd host people add LOGIN ROLE`);
        }
      }
      if (a.people && me && a.people[me] === "owner" && Object.keys(a.people).length === 1) say(`You (${me}) are the studio's owner. Add co-devs any time: ggd host people add LOGIN ROLE`);
      if (a.people && !Object.keys(a.people).length) st.marks.people = "done";
      if (a.people === undefined && st.marks.people !== "done") say("This computer isn't signed in to Tailscale as a person (or Tailscale isn't here): pass --people login=role,... with your own login as owner (or --done people to start with nobody).");
      return;
    }
    case "devices": {
      const me = await thisComputer(c);
      const studio = tagsOf(c);
      const tags = (me?.tags ?? []).filter((t) => !studio.some((x) => x.toLowerCase() === t));
      const owners = Object.entries(everyone(c)).filter(([, r]) => r === "owner").map(([l]) => l);
      if (!tags.length) return say("This computer isn't tagged (or only with the studio's own tag): nothing to claim.");
      if (owners.length !== 1) return say(`This computer is tagged ${tags.join(", ")}: claim it for its person with ggd host devices add ${tags[0]} LOGIN`);
      const owner = owners[0];
      // A claim trusts the tag: every machine carrying it counts as the owner. Say how many others do, and never claim unasked.
      const others = me!.peersWithTags(tags);
      const warn = others ? ` ${others} other machine${others === 1 ? "" : "s"} on your tailnet carr${others === 1 ? "ies" : "y"} ${tags.length === 1 ? "this tag" : "these tags"} and would count as ${owner} too.` : "";
      if (c.interactive) {
        if (!(await confirm(c, `This computer is tagged ${tags.join(", ")}, so the studio can't tell it's ${owner}'s.${warn} Claim it for ${owner}?`, !others))) {
          st.marks.devices = "done";
          return say(`Not claimed: this computer counts as nobody at the studio (right for a server nobody joins from). To join from it later: ggd setup --claim-devices, or ggd host devices add ${tags[0]} ${owner}`);
        }
      } else if (!o.claimDevices) return say(`This computer is tagged ${tags.join(", ")}.${warn} Pass --claim-devices to claim it for ${owner} (ask them first), or --done devices to leave it out (a server nobody joins from), or claim it yourself: ggd host devices add ${tags[0]} ${owner}`);
      const hs = readState(hostDir(d.env, d.home));
      if (Object.hasOwn(hs.people, owner)) {
        // The studio is up with its people: apply it there (the container restarts if it runs).
        for (const t of tags) await d.host.devices(["add", t, owner], { config: c.configFile }, { out: say });
      } else {
        // Starting from the owner's hub.json claims: what ggd host up is given replaces them.
        let fromConfig: Record<string, string> = {};
        try {
          fromConfig = { ...(loadConfig(c.configFile).devices ?? {}) };
        } catch {
          // no config yet
        }
        a.devices = { ...fromConfig, ...a.devices, ...Object.fromEntries(tags.map((t) => [t, owner])) };
        say(`This computer (${tags.join(", ")}) counts as ${owner}; the studio gets it when it starts.`);
      }
      say(`A person with claimed devices joins only from them. Undo: ggd host devices remove ${tags[0]}`);
      return;
    }
    case "host-up": {
      const people = serializePeople(a.people ?? {});
      const devices = Object.entries(a.devices ?? {}).map(([t, l]) => `${t}=${l}`).join(",");
      const ho: HostOptions = { config: c.configFile, ...(st.marks["tailscale-policy"] === "done" ? { policyDone: true } : {}), ...(people ? { people } : {}), ...(devices ? { devices } : {}), ...(a.hostname ? { hostname: a.hostname } : {}), ...(a.tags ? { tags: a.tags } : {}), ...(o.authKeyFile ? { authKeyFile: o.authKeyFile } : {}), ...(o.engine ? { engine: o.engine } : {}), ...(o.allowWsl ? { allowWsl: true } : {}), noOpen: o.noOpen === true || !c.interactive };
      const rc = await d.host.up(ho, { out: (l) => (say(l), c.noteUrls(l)), tty: c.interactive });
      if (rc !== 0) say("The studio isn't fully up yet (a sign-in link above, or the container engine): ggd host status says what is left, and running setup again carries on.");
      return;
    }
    case "github-invites":
      return githubInvites(c);
    case "tailscale-policy":
      return tailscalePolicy(c);
    case "tailscale-share": {
      const host = hostName(c);
      say(`Bring each co-dev in with an invite link, which also learns their exact Tailscale login: ggd host invite ROLE${a.github ? " --github GHUSER" : ""} [--email ADDR] [--tailscale-api-key-file PATH]. It prints the one line to send them.`);
      say(`Or share the machine "${host}" by hand: Tailscale admin console > Machines > ${host} > Share (their email), or the "Share" action in the Tailscale app. They accept from the email Tailscale sends, and you add their login with ggd host people add.`);
      if (c.interactive && (await confirm(c, "Have you shared it with everyone?"))) st.marks["tailscale-share"] = "done";
      else say("When it is done: ggd setup --done tailscale-share");
      return;
    }
    case "agent":
      return agentStep(c);
    case "finish": {
      const rc = await d.host.status({ config: c.configFile }, { out: say });
      const hs = readState(hostDir(d.env, d.home));
      const name = hostName(c);
      const line = coDevLine(c);
      say("");
      say("Send each co-dev this line (it installs GlassGames and walks them through joining):");
      say(`  ${line}`);
      const none = Object.keys(hs.people).length ? "" : " (none sent yet: add people first)";
      if (!tagsOf(c).length) {
        // An ordinary studio on the tailnet: the line is all; a GitHub game also needs the person on its repo.
        if (a.github) say(`They also need access to ${a.github} on GitHub (ggd setup --invite-github, or invite them there).`);
      } else if (a.github) say(`They need the Tailscale share and the GitHub invite${none}. An invite link does both: ggd host invite ROLE --github GHUSER prints the line with it.`);
      else say(`They need the Tailscale share${none}; the game comes to them through the studio, with no GitHub. An invite link brings the share: ggd host invite ROLE prints the line with it.`);
      for (const i of hs.invites ?? []) say(`Pending invite: ${i.role}${i.email ? ` for ${i.email}` : ""}${i.github ? ` (GitHub ${i.github})` : ""}, sent ${i.created.slice(0, 10)} (ggd host invite list; revoke ID)`);
      if (needsStandUp(a.repo)) {
        say("");
        say(`The game is empty, and your coding agent stands it up with you: open the studio (ggd open) and start your agent beside it, or run it in ${a.repo}. It starts from AGENTS.md.`);
      }
      if (rc === 0) st.marks.finish = "done";
      else say("The studio isn't healthy yet (above): run setup again once it is.");
      return;
    }
  }
}

/** ssh as setup and ggd sync use it for the studio: the studio's host key is learned the first time, then checked. */
const SSH_ACCEPT_NEW = "ssh -o StrictHostKeyChecking=accept-new";

/** hub.json names a game the shared studio can mirror (host_core.ts, gameOf). */
const namesGame = (cfg: Parameters<typeof gameOf>[0]): boolean => {
  try {
    return !!gameOf(cfg);
  } catch {
    return false;
  }
};

/**
 * A new local workspace for the game: ~/GlassGames/workspace-ID, a git repo with a README and a first commit (the
 * shared studio mirrors a repo's commits, so it needs one). For a host or a co-dev with no game repo, or no GitHub.
 */
/** A game's folder name from what a person typed: letters, digits, dots, dashes and underscores; "" when nothing is left. */
export function gameFolderName(typed: string): string {
  return typed.trim().replace(/[^\w.-]+/g, "-").replace(/^[.-]+|[.-]+$/g, "").slice(0, 60);
}

export async function newWorkspace(c: GameCtx, wanted?: string): Promise<string> {
  const { d, say } = c;
  const named = wanted !== undefined ? gameFolderName(wanted) : "";
  if (wanted !== undefined && wanted.trim() && !named) throw new Error(`"${wanted.trim().slice(0, 60)}" isn't a usable name for a game's folder: use letters, digits, dots and dashes`);
  const name = named || `workspace-${crypto.randomUUID().slice(0, 8)}`;
  const dir = path.join(d.home, "GlassGames", name);
  // Run again (setup is resumable): the game made last time, as it is: a folder with no origin, or one sharing to its own
  // ~/GlassGames/NAME.git. Another repo that happens to have the name is left alone, never shared with the team.
  if (fs.existsSync(dir)) {
    if (await isGit(c, dir)) {
      const origin = await d.run("git", ["-C", dir, "remote", "get-url", "origin"], { timeoutMs: 10_000 });
      if (!origin.ok || path.resolve(origin.out.trim()) === path.resolve(`${dir}.git`)) return say(`The game's folder: ${dir}`), dir;
      throw new Error(`${dir} is already there and is another repo (its origin is ${firstLine(origin.out).slice(0, 120)}): pick another name`);
    }
    throw new Error(`${dir} is already there and isn't a game folder: pick another name`);
  }
  await stageGame(c, dir, name);
  say(`Started a new local workspace: ${dir}`);
  return dir;
}

/**
 * A new game's folder: a git repo with the starter files (src/stage.ts: a README, .gitignore, and the brief the person's
 * agent stands the game up from) and a first commit, since the shared studio mirrors a repo's commits.
 */
async function stageGame(c: GameCtx, dir: string, name: string): Promise<void> {
  const { d } = c;
  fs.mkdirSync(dir, { recursive: true });
  const git = async (args: string[]) => {
    const r = await d.run("git", ["-C", dir, ...args], { timeoutMs: 30_000 });
    if (!r.ok) throw new Error(`git ${args.find((x) => !x.startsWith("-") && !x.includes("=")) ?? ""} in ${dir}: ${firstLine(r.err) || "failed"}`);
    return r;
  };
  try {
    await git(["init", "--quiet", "-b", "main"]);
    const files = starterFiles(name);
    for (const [f, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
      fs.writeFileSync(path.join(dir, f), text);
    }
    await git(["add", "--", ...Object.keys(files)]);
    // The person's own git name and email when they have both; GlassGames' for this first commit otherwise. A signing
    // setting (commit.gpgsign) isn't for this commit: it would wait on a key or a passphrase.
    const has = async (k: string) => (await d.run("git", ["-C", dir, "config", k], { timeoutMs: 10_000 })).ok;
    const named = (await has("user.name")) && (await has("user.email"));
    await git([...(named ? [] : ["-c", "user.name=GlassGames", "-c", "user.email=glassgames@localhost"]), "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "Start the workspace"]);
  } catch (e) {
    // Half made is not made: the next run starts a whole one.
    fs.rmSync(dir, { recursive: true, force: true });
    throw e;
  }
}

/** The GitHub CLI is signed in and says GitHub has no such repo (not: it can't tell). */
async function missingOnGitHub(c: Ctx, repo: string): Promise<boolean> {
  if (!(await c.d.run("gh", ["auth", "status"], { timeoutMs: 20_000 })).ok) return false;
  const r = await c.d.run("gh", ["repo", "view", repo, "--json", "name"], { timeoutMs: 30_000 });
  return !r.ok && /Could not resolve to a Repository/i.test(r.err);
}

/**
 * A new game on GitHub: started in ~/GlassGames/NAME as a local one is (the starter files and the agent's brief), then
 * made on GitHub from that folder and pushed to it (gh repo create --source --push), so the repo is never empty.
 */
export async function createGame(c: GameCtx, repo: string, pub: boolean, description?: string): Promise<string> {
  const { d, say } = c;
  const name = repo.split("/")[1];
  const dir = path.join(d.home, "GlassGames", gameFolderName(name) || "game");
  const origin = async () => ((await isGit(c, dir)) ? await d.run("git", ["-C", dir, "remote", "get-url", "origin"], { timeoutMs: 10_000 }) : undefined);
  if (fs.existsSync(dir)) {
    // Run again: the game made last time, its origin the repo; pushed now if that push didn't finish.
    const o = await origin();
    if (!o?.ok || githubOf(o.out)?.toLowerCase() !== repo.toLowerCase()) throw new Error(`${dir} is already there and isn't ${repo}'s game: pick another name, or move it aside`);
    // Pushed only to the empty repo the last run made: anything already on GitHub is the team's, left to ggd sync.
    if (!(await d.run("git", ["-C", dir, "rev-parse", "--abbrev-ref", "@{upstream}"], { timeoutMs: 10_000 })).ok) {
      const empty = await d.run("gh", ["repo", "view", repo, "--json", "isEmpty", "--jq", ".isEmpty"], { timeoutMs: 30_000 });
      if (empty.ok && empty.out.trim() === "true") {
        const p = await d.run("git", ["-C", dir, "push", "--quiet", "-u", "origin", "HEAD"], { timeoutMs: 600_000 });
        if (!p.ok) throw new Error(`Couldn't push the game to ${repo}: ${firstLine(p.err) || "failed"}`);
      }
    }
    say(`The game's checkout: ${dir}`);
    return dir;
  }
  if (!(await d.run("gh", ["auth", "status"], { timeoutMs: 20_000 })).ok) throw new Error(`Making ${repo} on GitHub needs the GitHub CLI signed in: gh auth login`);
  if ((await d.run("gh", ["repo", "view", repo, "--json", "name"], { timeoutMs: 30_000 })).ok) throw new Error(`${repo} is already on GitHub: bring it with --github ${repo}`);
  await stageGame(c, dir, name);
  const r = await d.run("gh", ["repo", "create", repo, pub ? "--public" : "--private", ...(description ? ["--description", description] : []), "--source", dir, "--remote", "origin", "--push"], { timeoutMs: 600_000 });
  if (!r.ok) {
    // Not made: the folder goes too, so the next run starts whole. Made (gh had set origin) but not pushed: the folder
    // stays, and the next run pushes it.
    const made = (await origin())?.ok === true;
    if (!made) fs.rmSync(dir, { recursive: true, force: true });
    throw new Error(`Couldn't make ${repo} on GitHub: ${firstLine(r.err) || "failed"}${made ? " (the repo was made: run setup again to push the game to it)" : ""}`);
  }
  say(`Made ${repo} on GitHub (${pub ? "public" : "private"}) and started the game in ${dir}, with a brief for your coding agent to stand it up from (AGENTS.md).`);
  return dir;
}

/** A GitHub game's checkout for the host: ~/GlassGames/NAME, cloned the first time (gh when it's signed in, else git). */
export async function cloneGame(c: GameCtx, repo: string): Promise<string> {
  const { d, say } = c;
  const dir = path.join(d.home, "GlassGames", gameFolderName(repo.split("/")[1] ?? "") || "game");
  // Run again: the clone made last time, when its origin is that repo; anything else there is left alone.
  if (fs.existsSync(dir)) {
    const origin = (await isGit(c, dir)) ? await d.run("git", ["-C", dir, "remote", "get-url", "origin"], { timeoutMs: 10_000 }) : undefined;
    if (origin?.ok && githubOf(origin.out)?.toLowerCase() === repo.toLowerCase()) return say(`The game's checkout: ${dir}`), dir;
    throw new Error(`${dir} is already there and isn't a checkout of ${repo}: move it aside, or pass --repo PATH`);
  }
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  const gh = (await d.run("gh", ["auth", "status"], { timeoutMs: 20_000 })).ok;
  const r = gh ? await d.run("gh", ["repo", "clone", repo, dir, "--", "--quiet"], { timeoutMs: 1_800_000 }) : await d.run("git", ["clone", "--quiet", "--", `https://github.com/${repo}.git`, dir], { timeoutMs: 1_800_000 });
  if (!r.ok) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw new Error(`Couldn't clone ${repo}: ${firstLine(r.err) || "failed"}${gh ? "" : " (for a private repo, sign in to GitHub first: gh auth login)"}`);
  }
  say(`Cloned ${repo} into ${dir}`);
  return dir;
}

function writeHubJson(file: string, a: Answers): void {
  const dir = path.dirname(file);
  const repo = a.repo!;
  const name = path.basename(repo);
  const command = a.assetCommand ? splitWords(a.assetCommand) : undefined;
  const cfg = starterConfig({ game: repo, command: command ?? ["true"], name }, dir) as Record<string, unknown>;
  // No art command: no source (the task list and the rest of the studio work without art).
  if (!command) cfg.sources = [];
  const id = name.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "game";
  if (a.github) cfg.github = a.github;
  cfg.project = { name, refs: [`repo:${id}`], phases: [], repo, ...(a.shared ? { shared: a.shared } : {}) };
  // No tag: the studio's machine is an ordinary one of the person who signs it in, so a tailnet as Tailscale sets it up
  // needs no policy for it (a tagged studio, for a tailnet whose policy names the tag: "hosting": { "tags": [...] }).
  if (a.tasks === "glasswitness") cfg.work = { kind: "glasswitness-local", refs: [`repo:${id}`] };
  parseConfig(cfg, dir);
  fs.mkdirSync(dir, { recursive: true });
  // It names people: 0600, like the host's own files.
  writePrivate(file, `${JSON.stringify(cfg, null, 2)}\n`);
}

/**
 * Linux only: whether this user's services keep running after they log out (systemd's linger). Without it the bridge,
 * and with it the studio, stops at logout (found on a Linux host's first live run, 2026-12-12). Undefined when it can't
 * be told (not Linux, or no loginctl).
 */
async function lingers(c: Ctx): Promise<boolean | undefined> {
  if (c.d.platform !== "linux") return undefined;
  const user = c.d.env.USER || c.d.env.LOGNAME || os.userInfo().username;
  const r = await c.d.run("loginctl", ["show-user", user, "--property=Linger", "--value"], { timeoutMs: 10_000 });
  const v = r.ok ? r.out.trim() : "";
  return v === "yes" ? true : v === "no" ? false : undefined;
}

/** The one line a co-dev runs to install GlassGames and join this studio: the game by GitHub repo, or through the studio. */
function coDevLine(c: Ctx): string {
  const a = c.a;
  return joinLines({ hostname: hostName(c), ...(a.github ? { repo: a.github } : a.shared ? { shared: path.basename(a.shared).replace(/\.git$/, "") } : {}) }).unix;
}

const splitWords = (line: string): string[] => [...line.matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2]);

function hostName(c: Ctx): string {
  let cfgHost: string | undefined;
  try {
    cfgHost = loadConfig(c.configFile).hosting?.hostname;
  } catch {
    // no config yet
  }
  return c.a.hostname ?? readState(hostDir(c.d.env, c.d.home)).hostname ?? cfgHost ?? DEFAULT_HOSTNAME;
}

function everyone(c: Ctx): Record<string, Role> {
  const s = readState(hostDir(c.d.env, c.d.home)).people;
  if (Object.keys(s).length) return s;
  if (c.a.people) return c.a.people;
  // The owner's hub.json, which ggd host up falls back to when it is given nobody.
  try {
    return { ...loadConfig(c.configFile).people };
  } catch {
    return {};
  }
}

/**
 * This computer on its tailnet, from `tailscale status --json`: its tags, and its person's login when it has no tags (a
 * tagged device's login is the placeholder "tagged-devices"). Undefined when Tailscale isn't here or isn't running.
 */
interface ThisComputer {
  running: boolean;
  login?: string;
  tags: string[];
  /** How many other machines on the tailnet carry any of these tags. */
  peersWithTags: (tags: string[]) => number;
  /** The tailnet it is on (its MagicDNS suffix, which no two tailnets share). */
  tailnet?: string;
}
async function thisComputer(c: Ctx): Promise<ThisComputer | undefined> {
  const ts = await tailscale(c, ["status", "--json"]);
  if (ts.missing) return undefined;
  const stopped: ThisComputer = { running: false, tags: [], peersWithTags: () => 0 };
  const tagsOf = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string").map((x) => x.toLowerCase()) : []);
  try {
    const j = JSON.parse(ts.out) as { BackendState?: string; Self?: { Tags?: unknown; UserID?: number }; User?: Record<string, { LoginName?: string }>; Peer?: Record<string, { Tags?: unknown }>; CurrentTailnet?: { MagicDNSSuffix?: string } };
    if (j.BackendState !== "Running" || !j.Self) return stopped;
    const tailnet = j.CurrentTailnet?.MagicDNSSuffix?.toLowerCase();
    const tags = tagsOf(j.Self.Tags);
    const peers = Object.values(j.Peer ?? {}).map((p) => tagsOf(p?.Tags));
    const login = tags.length ? undefined : j.User?.[String(j.Self.UserID)]?.LoginName;
    return {
      running: true,
      tags,
      peersWithTags: (want) => peers.filter((pt) => pt.some((t) => want.includes(t))).length,
      ...(login && /^[^\s,=:]{1,100}$/.test(login) ? { login: login.toLowerCase() } : {}),
      ...(tailnet ? { tailnet } : {}),
    };
  } catch {
    return stopped;
  }
}

/**
 * Who the running studio's own machine belongs to: whoever approved its sign-in, and the tailnet they signed it in to.
 * Undefined when the studio isn't signed in, or is tagged (a tagged machine belongs to no person).
 */
async function studioSignIn(c: Ctx): Promise<{ login: string; tailnet?: string } | undefined> {
  const r = await c.d.run("docker", ["exec", CONTAINER, "tailscale", "status", "--json"], { timeoutMs: 20_000 });
  if (!r.ok) return undefined;
  try {
    const j = JSON.parse(r.out) as { BackendState?: string; Self?: { Tags?: unknown; UserID?: number }; User?: Record<string, { LoginName?: string }>; CurrentTailnet?: { MagicDNSSuffix?: string } };
    if (j.BackendState !== "Running" || !j.Self || (Array.isArray(j.Self.Tags) && j.Self.Tags.length)) return undefined;
    const login = j.User?.[String(j.Self.UserID)]?.LoginName?.toLowerCase();
    if (!login || !/^[^\s,=:]{1,100}$/.test(login) || login === "tagged-devices") return undefined;
    const tailnet = j.CurrentTailnet?.MagicDNSSuffix?.toLowerCase();
    return { login, ...(tailnet ? { tailnet } : {}) };
  } catch {
    return undefined;
  }
}

/**
 * The studio's owner for a host computer that can't say whose it is (tagged, or no Tailscale): whoever approved the
 * studio's sign-in, but only when they signed it in to this computer's own tailnet. A sign-in link that reached someone
 * else (a pasted log, a shared screen) would otherwise make them the owner (found in review, 2026-12-13). With no
 * tailnet on this computer to compare, the approver is trusted.
 */
async function studioOwnerOf(c: Ctx): Promise<{ owner?: string; otherTailnet?: string }> {
  const s = await studioSignIn(c);
  if (!s) return {};
  const mine = (await thisComputer(c))?.tailnet;
  if (mine && s.tailnet && mine !== s.tailnet) return { otherTailnet: s.tailnet };
  return { owner: s.login };
}

/** The tagged devices that count as a person: what `ggd host devices` kept, else the owner's hub.json. */
function devicesOf(c: Ctx): Record<string, string> {
  const kept = readState(hostDir(c.d.env, c.d.home)).devices;
  if (kept && Object.keys(kept).length) return kept;
  if (c.a.devices && Object.keys(c.a.devices).length) return c.a.devices;
  try {
    return loadConfig(c.configFile).devices ?? {};
  } catch {
    return {};
  }
}

/**
 * When this computer is tagged, the tailnet sees it as a tagged device, not as the person signed in on it, and the
 * studio refuses a tagged device nobody claims. Say how to claim it (or nothing, when it is claimed for someone).
 */
async function taggedHint(c: Ctx, people: Record<string, Role>, devices: Record<string, string>): Promise<void> {
  const tags = (await thisComputer(c))?.tags ?? [];
  if (!tags.length) return;
  const owners = new Set(tags.map((x) => (Object.hasOwn(devices, x) ? devices[x] : "")));
  const [claimed] = owners;
  if (owners.size === 1 && claimed && Object.hasOwn(people, claimed)) return;
  const ownerLogins = Object.entries(people).filter(([, r]) => r === "owner").map(([l]) => l);
  const who = ownerLogins.length === 1 ? ownerLogins[0] : "YOUR-LOGIN";
  c.say(`This computer is tagged ${tags.join(", ")}, so your tailnet sees it as a tagged device, not as you, and the studio refuses it until a person claims it.`);
  c.say(`To join the studio from it as ${who}: ${tags.map((x) => `ggd host devices add ${x} ${who}`).join("   then   ")}`);
  c.say("(The rules below then name the tag instead of the login. A person with claimed devices is known only on them.)");
}

function tagsOf(c: Ctx): string[] {
  const hs = readState(hostDir(c.d.env, c.d.home));
  const fromFlag = c.a.tags ? c.a.tags.split(",").map((t) => t.trim()).filter(Boolean) : undefined;
  let cfgTags: string[] | undefined;
  try {
    cfgTags = loadConfig(c.configFile).hosting?.tags;
  } catch {
    // no config
  }
  return fromFlag ?? hs.tags ?? cfgTags ?? [];
}

// GitHub: one collaborator invite per person, each with its own yes.
async function githubInvites(c: Ctx): Promise<void> {
  const { o, d, a, st, say } = c;
  const who = everyone(c);
  for (const login of invitees(who)) {
    if (st.marks[`invited:${login}`] === "done") continue;
    let user = a.githubUsers?.[login] ?? (login.endsWith("@github") ? login.slice(0, -7) : undefined);
    if (!user && c.interactive) {
      const t = await d.ask(`GitHub username for ${login} (empty to skip): `);
      if (t) {
        if (!GH_USER.test(t)) {
          say(`"${t.slice(0, 40)}" isn't a GitHub username.`);
          continue;
        }
        user = t;
        (a.githubUsers ??= {})[login] = t;
      }
    }
    if (!user || !GH_USER.test(user)) {
      say(`${login}: no GitHub username known (--github-users ${login}=NAME).`);
      continue;
    }
    const permission = githubPermission(who[login]) ?? "push";
    const approved = c.interactive ? await confirm(c, `Invite ${user} (${login}) to ${a.github} on GitHub with ${permission} access?`) : o.inviteGithub === true;
    if (!approved) {
      say(c.interactive ? `Skipped ${user}.` : `${user}: not invited (outward: pass --invite-github to send it).`);
      continue;
    }
    const r = await inviteCollaborator(d.run, d.env.GH_BIN ?? "gh", a.github!, user, permission);
    if (r.ok) {
      st.marks[`invited:${login}`] = "done";
      say(`Invited ${user} to ${a.github} (${permission}). GitHub emails them; they accept it there.`);
    } else say(`${user}: GitHub refused the invite (${firstLine(r.err) || "failed"}).`);
  }
}

async function copyToClipboard(c: Ctx, text: string): Promise<boolean> {
  const tools: [string, string[]][] = c.d.platform === "darwin" ? [["pbcopy", []]] : c.d.platform === "win32" ? [[winTool("clip.exe", c.d.env), []]] : [["wl-copy", []], ["xclip", ["-selection", "clipboard"]]];
  for (const [bin, args] of tools) if ((await c.d.run(bin, args, { input: text, timeoutMs: 5000 })).ok) return true;
  return false;
}

// The tailnet policy: printed (and copied, and its page opened) by default; with an API key file, merged after a yes.
async function tailscalePolicy(c: Ctx): Promise<void> {
  const { o, d, st, say } = c;
  const people = everyone(c);
  const devices = devicesOf(c);
  const who = policySources(people, devices);
  const tags = tagsOf(c);
  await taggedHint(c, people, devices);
  const lines = policyLines({ hostname: hostName(c), tags, sources: who });
  const printed = async (): Promise<void> => {
    for (const l of lines) say(l);
    say(`Admin console policy page: ${POLICY_PAGE}`);
    c.noteUrls(POLICY_PAGE);
    if (c.interactive) {
      if (await copyToClipboard(c, lines.join("\n"))) say("(The lines are on your clipboard.)");
      if (!o.noOpen) await d.run(...openCommand(d.platform, POLICY_PAGE, d.env), { timeoutMs: 10_000 });
      if (await confirm(c, "Have you added them?")) st.marks["tailscale-policy"] = "done";
    } else say("Once added: ggd setup --done tailscale-policy   (or give --tailscale-api-key-file PATH --apply-tailscale-policy)");
  };
  if (!o.tailscaleApiKeyFile) return printed();
  if (!tags.length) {
    say("The API route needs the studio's machine tagged (--tags tag:glassgames, or hosting.tags in hub.json), so the rules can name it.");
    return printed();
  }
  const warn = keyFileWarning(o.tailscaleApiKeyFile);
  if (warn) say(`Warning: ${warn}`);
  const api: Api = { fetch: d.fetch, key: readKeyFile(o.tailscaleApiKeyFile), tailnet: o.tailnet ?? "-" };
  const got = await getPolicy(api);
  const strict = parseStrictPolicy(got.text);
  const policy = strict ?? parseHujsonPolicy(got.text);
  if (!policy) {
    say("Setup couldn't read your policy (it isn't a JSON object, even allowing comments), so it won't write it. Add the lines by hand:");
    return printed();
  }
  if (!("acls" in policy) && !("grants" in policy)) {
    say("Your policy has no acls or grants yet (Tailscale then allows everything): a first grant would turn that into deny-all for everything else, so setup won't write it. Add the lines by hand:");
    return printed();
  }
  // Plain JSON goes back as an object. A policy with comments or trailing commas gets the lines inserted into its text, so
  // every byte of it stays; the result is checked against the plain merge before anything is sent.
  let next: string | Record<string, unknown>;
  let added: Added[];
  try {
    if (strict) ({ next, added } = mergePolicy(strict, { tag: tags[0], sources: who }));
    else {
      const m = mergePolicyText(got.text, { tag: tags[0], sources: who });
      next = m.text;
      added = m.added;
    }
  } catch (e) {
    if (!(e instanceof HujsonError)) throw e;
    say(`Setup can't add the lines to your policy file safely (${e.message}): nothing was written. Add the lines by hand:`);
    return printed();
  }
  if (!added.length) {
    st.marks["tailscale-policy"] = "done";
    return say("Your policy already has every line: nothing to add.");
  }
  const problem = await validatePolicy(api, next);
  if (problem) return say(`Tailscale's validation refused the merged policy (${problem}): nothing was written. Add the lines by hand:`), printed();
  say("Tailscale accepts this addition (validated; nothing removed or changed):");
  for (const l of diffLines(added)) say(l);
  const approved = c.interactive ? await confirm(c, "Write it to your tailnet's policy now?") : o.applyTailscalePolicy === true;
  if (!approved) return say(c.interactive ? "Not written." : "Not written (outward: pass --apply-tailscale-policy to write it).");
  const r = await setPolicy(api, next, got.etag);
  if (r.ok) {
    st.marks["tailscale-policy"] = "done";
    say("The policy is updated.");
  } else say(r.message);
}

async function agentStep(c: Ctx): Promise<void> {
  const { o, d, say } = c;
  say(`For the plugin (the setup command, the MCP server and the guide) in Claude Code: /plugin marketplace add ${PLUGIN_MARKETPLACE}   then   /plugin install glassgames@glassgames`);
  say("(With the plugin installed you don't need the next step: pass --no-agent.)");
  const argv = ["mcp", "add", "--scope", "user", "glassgames", "--", d.ggd, "mcp"];
  const approved = c.interactive ? await confirm(c, `Run: claude ${argv.join(" ")} ?`) : o.addClaudeMcp === true;
  if (!approved) return say(c.interactive ? "Not added." : "Not added (outward: pass --add-claude-mcp).");
  const r = await d.run("claude", argv, { timeoutMs: 30_000 });
  say(r.ok ? "Added the glassgames MCP server to Claude Code." : `claude mcp add failed (${firstLine(r.err) || "error"}).`);
}

// ---------- the joiner's steps ----------

async function joinAction(c: Ctx, id: string): Promise<void> {
  const { o, d, a, st, say } = c;
  /** An invite code's knock on the studio's door, then the wait for the host's answer; whether they let you in. */
  const knockAndWait = async (): Promise<boolean> => {
    const remote = studioRemote(c);
    if (!a.joinToken || !TOKEN.test(a.joinToken)) return false;
    const knockOnce = async () => {
      const k = await d.run("ssh", ["-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=accept-new", "-o", "ConnectTimeout=10", remote, "join", a.joinToken!], { timeoutMs: 30_000 });
      return /^(waiting [0-9A-Z]{4}|approved (viewer|dev|owner)|denied|invalid)$/m.exec(k.out)?.[0] ?? "invalid";
    };
    let answer = await knockOnce();
    if (answer.startsWith("waiting")) {
      const check = answer.split(" ")[1];
      say(`Asked your host to let you in. If they ask, your check is ${check}.`);
      if (o.noWait) return (say("Run this again once they have approved you (or ggd join CODE again)."), false);
      say("Waiting for them to approve you (up to 10 minutes)...");
      const sleep = d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
      for (let tries = 0; answer.startsWith("waiting") && tries < 120; tries++) {
        await sleep(5_000);
        answer = await knockOnce();
      }
    }
    if (answer.startsWith("approved")) {
      st.marks.approval = "ok";
      delete a.joinToken;
      say(`Your host let you in, as ${answer.split(" ")[1]}.`);
      return true;
    }
    if (answer.startsWith("waiting")) return (say("Your host hasn't answered yet: run this again once they have approved you."), false);
    // A final answer: the token is no use any more.
    delete a.joinToken;
    if (answer === "denied") return (say("Your host turned this request down. Ask them for a new code if that was a mistake."), false);
    return (say("The studio doesn't take that code any more (used, expired or revoked): ask your host for a new one."), false);
  };

  switch (id) {
    case "tailscale": {
      const r = await tailscale(c, ["up", "--timeout=5s"], 20_000);
      c.noteUrls(`${r.out}\n${r.err}`);
      if (c.urls.length) {
        say("Sign Tailscale in: open the link, then run setup again.");
        if (c.interactive && !o.noOpen) await d.run(...openCommand(d.platform, c.urls[0], d.env), { timeoutMs: 10_000 });
      } else say("Tailscale isn't signed in: sign in from its app or run tailscale up, then run setup again.");
      return;
    }
    case "clone": {
      let spec = a.cloneRepo;
      if (!spec && o.newWorkspace) {
        a.dir = await newWorkspace(c);
        return;
      }
      if (!spec && !a.dir && c.interactive) {
        const t = (await d.ask("The game's GitHub repo (owner/name), or the path of a clone you already have (Enter: start a new local workspace): ")).trim();
        if (!t) {
          a.dir = await newWorkspace(c);
          return;
        }
        if (REPO_SPEC.test(t) && !SKIP_DOTS(t) && !fs.existsSync(expand(t, d.home, d.cwd))) {
          a.cloneRepo = spec = t;
          a.dir = path.join(d.cwd, t.split("/")[1]);
        } else a.dir = expand(t, d.home, d.cwd);
      }
      if (!spec) return say(a.dir ? `${a.dir} isn't a git checkout.` : "Pass --repo owner/name (or --repo PATH for a clone you have, or --new-workspace to start a local one).");
      const dir = a.dir!;
      if (fs.existsSync(dir) && fs.readdirSync(dir).length) return say(`${dir} exists and isn't a git checkout: pick another folder with --dir.`);
      if (spec.startsWith("studio:")) {
        // Through the studio's door, over Tailscale SSH (no keys; the first time, ssh learns the studio's host key).
        const name = spec.slice("studio:".length);
        const url = `ssh://${studioRemote(c)}/${name}.git`;
        fs.mkdirSync(path.dirname(dir), { recursive: true });
        const r = await d.run("git", ["-c", `core.sshCommand=${SSH_ACCEPT_NEW}`, "clone", "--quiet", "--", url, dir], { timeoutMs: 1_800_000 });
        if (!r.ok) return say(`Couldn't clone ${name} from the studio (${firstLine(r.err) || "failed"}): are you on the host's list?`);
        await d.run("git", ["-C", dir, "config", "core.sshCommand", SSH_ACCEPT_NEW], { timeoutMs: 10_000 });
        await d.run("git", ["-C", dir, "config", "glassgames.remote", "origin"], { timeoutMs: 10_000 });
        return say(`Cloned ${name} from the studio into ${dir}. ggd sync shares your saved changes and brings in everyone else's.`);
      }
      const r = await d.run(d.env.GH_BIN ?? "gh", ["repo", "clone", spec, dir], { timeoutMs: 600_000 });
      say(r.ok ? `Cloned ${spec} into ${dir}` : `gh couldn't clone ${spec} (${firstLine(r.err) || "failed"}): is the invitation accepted on GitHub?`);
      return;
    }
    case "workspace": {
      saveSettings({ remote: parseRemote(studioRemote(c)), repo: a.dir }, d.settingsFile);
      return say(`Saved: the workspace shows ${studioRemote(c)}, with your clone at ${a.dir}.`);
    }
    case "agent":
      return agentStep(c);
    case "host-reachable": {
      const url = a.invite!;
      say("Accept the studio's invite: it shares the studio's machine with you.");
      if (c.interactive) {
        const opened = o.noOpen ? false : (await d.run(...openCommand(d.platform, url, d.env), { timeoutMs: 10_000 })).ok;
        if (!opened) {
          say("Open this link in your browser and accept it:");
          c.noteUrls(url);
        }
        await d.ask("Press Enter once you have accepted it... ");
        if ((await observe(c)).hostReachable) say(`${a.host} is on your tailnet now.`);
        else say(`${a.host} isn't visible yet: give Tailscale a few seconds and run setup again.`);
      } else {
        c.noteUrls(url);
        say("Open the invite link (it is in the urls), accept it, then run setup again.");
      }
      return;
    }
    case "approval": {
      if (!a.joinToken) return say("No invite code: your host adds you by your Tailscale login.");
      await knockAndWait();
      return;
    }
    case "ssh-check": {
      const remote = studioRemote(c);
      if (!HOST_NAME.test(a.host ?? "") || !isRemote(remote)) throw new Error(`"${a.host}" isn't a machine name on the tailnet`);
      const r = await d.run("ssh", ["-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=accept-new", "-o", "ConnectTimeout=10", remote, "pane", "overview"], { timeoutMs: 30_000 });
      const text = `${r.out}\n${r.err}`;
      // This check asks for no terminal, so the studio's door, having let the person in by their Tailscale login, says
      // the studio needs one and stops: that is the answer wanted (seen from a Windows PC against a real door,
      // 2026-12-11; a fake ssh had hidden it). Anyone not on its list hears so instead, before any studio starts.
      if (NOT_LISTED.test(text) && a.joinToken && TOKEN.test(a.joinToken)) {
        if (await knockAndWait()) {
          st.marks["ssh-check"] = "ok";
          return say(`${remote} answers.`);
        }
        return;
      }
      if (NOT_LISTED.test(text)) return say(`${remote} let you in over Tailscale, but you're not on the studio's list: send the host your Tailscale login, for them to add (ggd host people add LOGIN dev).`);
      if (r.ok || (r.code === 2 && STUDIO_ANSWERED.test(text))) {
        st.marks["ssh-check"] = "ok";
        say(`${remote} answers.`);
        const newer = studioNewerNote(text, version());
        if (newer) say(newer);
        return;
      }
      const links = urlsIn(text);
      if (links.length || /check|authenticat|browser/i.test(r.err)) {
        st.marks["ssh-check"] = "check";
        c.noteUrls(text);
        say("Tailscale SSH wants a one-time check in your browser (not a failure): open the link, approve, then run setup again.");
      } else if (/host key verification/i.test(r.err)) say(`ssh doesn't know the studio's host key yet: run ssh ${remote} once by hand to accept it, then setup again.`);
      else say(`ssh didn't reach the studio (${firstLine(sshNoise(r.err)) || "failed"}): is the share accepted, and are you on the host's list (ask them for your Tailscale login to be added)?`);
      return;
    }
    case "finish": {
      say(`Open your workspace: ggd workspace open --remote ${studioRemote(c)} --repo ${a.dir}`);
      st.marks.finish = "done";
      // With openStudio it opens at the end, once, without asking.
      if (!o.openStudio && c.interactive && (await confirm(c, "Open it now?", true))) await d.run(d.ggd, ["workspace", "open", "--remote", studioRemote(c), "--repo", a.dir!], { inherit: true });
      return;
    }
  }
}

