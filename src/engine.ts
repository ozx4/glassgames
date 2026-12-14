// The container engine `ggd host` runs the studio on: which one, how to reach it, and what it must share with the
// studio's container. Every docker call ggd makes goes through the Run that src/host_run.ts builds from the engine
// resolved here, so nothing else decides which docker, which socket or which environment.
//
//   colima  A GlassGames-owned Colima profile (a Lima VM with the docker runtime). The default on a Mac: free and
//           open source (MIT and Apache 2.0), needs no separate Docker install, no admin rights and no Homebrew.
//           ggd keeps its own copies of colima, limactl and docker (src/engine_tools.ts) and its own COLIMA_HOME, and
//           always reaches the engine by DOCKER_HOST: it never uses, starts or changes the person's own Colima
//           profiles, and never depends on or changes their current docker context.
//   podman  A GlassGames-owned Podman machine (a WSL 2 distro with user-mode networking). The default on Windows: free
//           and open source (Apache 2.0), no Docker Desktop, no admin rights except the one that installs WSL itself on a
//           PC that lacks it (a host's one UAC prompt, src/engine_win.ts). ggd keeps its own podman.exe (src/tools.ts)
//           and always names its machine with --connection, so it never uses or changes the person's own machines.
//   docker  Whatever docker the computer already has (Docker Desktop, OrbStack, Docker Engine on Linux). Hosts made
//           before the engine was recorded (0.2.x) are this one, and stay on it.
//
// The pure half is here (what to choose, the environment, the mounts); the half that touches the disk, the network
// and the VM is src/engine_manage.ts (the Windows half of it is src/engine_win.ts).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { plannedPath, toolsRoot } from "./tools.ts";

export type EngineKind = "colima" | "docker" | "podman";
export const ENGINE_KINDS: readonly EngineKind[] = ["colima", "docker", "podman"];

/** What the host state keeps about the engine: enough to find the same engine again, never a secret. */
export interface EngineRecord {
  kind: EngineKind;
  /** colima: the profile (a Lima instance) ggd owns. */
  profile?: string;
  /** docker: the docker context that was current when the host was made, so a later `docker context use` doesn't move the host. */
  context?: string;
  /** colima: the folders the VM was last started sharing (read-only): the ones the studio's container binds. */
  mounts?: string[];
  /** podman: the machine (and connection) name ggd owns. */
  machine?: string;
  /**
   * colima: where this host's engine folder and tools folder are, when they aren't the defaults. Recorded so every
   * process that touches the host (setup, the launchd service and its supervisor, the app) finds the same VM and the
   * same tools, whatever environment it was started with.
   */
  engineHome?: string;
  toolsHome?: string;
  /** docker: a `unix:///...` socket the host was made with (DOCKER_HOST in the shell then), for the same reason as `context`. */
  host?: string;
}

/** An engine ready to use: the docker CLI to run, and the environment that points it at the right daemon. */
export interface Engine {
  kind: EngineKind;
  /** For the person: "Colima (GlassGames' own)", "Docker". */
  label: string;
  /** ggd starts and stops it (a VM it owns), as opposed to one the person runs. */
  managed: boolean;
  /** The docker program: an absolute path for a managed engine, else the name `docker` (found on the PATH). For Podman, podman.exe. */
  cli: string;
  /** Words the CLI gets before every docker-style command: Podman's `--connection NAME`, so a call can only reach ggd's own machine. */
  prefix?: string[];
  /** Set where the value is a string, removed where it is undefined (a context or host the person has chosen must not leak in). */
  env: Record<string, string | undefined>;
  profile?: string;
  /** podman: the machine and the folders of the engine's own, for the manager. */
  podman?: { machine: string; dir: string; podman: string; bin: string };
  /** colima: the folders (and files) of the engine's own, for the manager. */
  colima?: { dir: string; colima: string; limactl: string; docker: string; home: string; socket: string; dockerConfig: string };
}

/** The Colima profile GlassGames owns. `GLASSGAMES_COLIMA_PROFILE` names another (tests and side-by-side proofs). */
export const COLIMA_PROFILE = "glassgames";
export const PROFILE_NAME = /^[a-z][a-z0-9-]{0,30}$/;

/** What a Mac or Linux computer's own Docker Desktop and OrbStack put their CLIs in, searched after the PATH. */
export const DOCKER_APP_BIN = "/Applications/Docker.app/Contents/Resources/bin";
export const orbstackBin = (home: string): string => path.join(home, ".orbstack", "bin");

/** The engine a new host gets on a platform: Colima on a Mac, Podman on Windows, the computer's own Docker Engine on Linux. */
export function defaultKind(platform: NodeJS.Platform): EngineKind {
  return platform === "darwin" ? "colima" : platform === "win32" ? "podman" : "docker";
}

/** The Podman machine GlassGames owns. `GLASSGAMES_PODMAN_MACHINE` names another (tests and side-by-side proofs). */
export const PODMAN_MACHINE = "glassgames";
/** The name Podman gives the machine a person makes with a plain `podman machine init`: never ggd's. */
export const RESERVED_MACHINES: readonly string[] = ["podman-machine-default"];
const machineName = (m: string): boolean => PROFILE_NAME.test(m) && !RESERVED_MACHINES.includes(m);

export function parseKind(v: string | undefined): EngineKind | undefined {
  if (v === undefined) return undefined;
  const k = v.trim().toLowerCase();
  // "desktop" and "orbstack" name the same thing as "docker": the docker the computer already has.
  const kind = k === "desktop" || k === "orbstack" ? "docker" : k;
  if (!(ENGINE_KINDS as readonly string[]).includes(kind)) throw new Error(`--engine ${v}: choose colima (GlassGames' own free engine, the default on a Mac), podman (GlassGames' own free engine, the default on Windows) or docker (Docker Desktop, OrbStack or Docker Engine, as already installed)`);
  return kind as EngineKind;
}

/** The engine record from the host state, cleaned: anything unusual is dropped (a bad file chooses nothing). */
export function cleanEngine(raw: unknown): EngineRecord | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  if (r.kind !== "colima" && r.kind !== "docker" && r.kind !== "podman") return undefined;
  const mounts = Array.isArray(r.mounts) ? r.mounts.filter((m): m is string => typeof m === "string" && path.isAbsolute(m) && !/[\r\n\0:,]/.test(m)) : [];
  return {
    kind: r.kind,
    ...(r.kind === "colima" && typeof r.profile === "string" && PROFILE_NAME.test(r.profile) ? { profile: r.profile } : {}),
    ...(r.kind === "docker" && typeof r.context === "string" && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(r.context) ? { context: r.context } : {}),
    ...(r.kind === "docker" && typeof r.host === "string" && validSocketHost(r.host) ? { host: r.host } : {}),
    ...((r.kind === "colima" || r.kind === "podman") && typeof r.engineHome === "string" && validFolder(r.engineHome) ? { engineHome: r.engineHome } : {}),
    ...((r.kind === "colima" || r.kind === "podman") && typeof r.toolsHome === "string" && validFolder(r.toolsHome) ? { toolsHome: r.toolsHome } : {}),
    ...(r.kind === "colima" && mounts.length ? { mounts } : {}),
    ...(r.kind === "podman" && typeof r.machine === "string" && machineName(r.machine) ? { machine: r.machine } : {}),
  };
}

/** An absolute folder: no line break, comma or colon (but a Windows drive's), and none of PowerShell's quote characters (a Windows folder may reach an elevated script). */
const validFolder = (v: string): boolean => path.isAbsolute(v) && !/[\r\n\0,'\u2018\u2019\u201A\u201B]/.test(v) && !v.replace(/^[A-Za-z]:(?=[\\/])/, "").includes(":");
/** `unix:///absolute/socket`: the only DOCKER_HOST a host is kept on (a remote daemon can't see this computer's folders). */
export const validSocketHost = (v: string): boolean => /^unix:\/\/\/[^\r\n\0]+$/.test(v) && !v.includes("..");

/** GLASSGAMES_ENGINE_HOME and GLASSGAMES_TOOLS_HOME as a new host records them (valid absolute folders only). */
export function envHomes(env: NodeJS.ProcessEnv): { engineHome?: string; toolsHome?: string } {
  const e = env.GLASSGAMES_ENGINE_HOME;
  const t = env.GLASSGAMES_TOOLS_HOME;
  if (t) toolsRoot(env); // refuses a folder holding PowerShell's quote characters, loudly
  return { ...(e && validFolder(e) ? { engineHome: e } : {}), ...(t && validFolder(t) ? { toolsHome: t } : {}) };
}

export interface ChoiceInput {
  platform: NodeJS.Platform;
  /** `--engine`, parsed. */
  flag?: EngineKind;
  /** The host state's engine, if one was recorded. */
  recorded?: EngineRecord;
  /** The host state has a container's settings: a host was made before. */
  hasHost: boolean;
  env?: NodeJS.ProcessEnv;
}

/**
 * Which engine a host uses. A recorded engine wins; a host from before engines were recorded (0.2.x: settings but no
 * record) is on `docker`, where its volumes are, and stays there; a new host gets the platform's default. Choosing
 * another engine for a host that exists is refused rather than done: its studio data and its Tailscale sign-in live
 * in the volumes of the engine it runs on, and a different engine starts with none.
 */
export function chooseEngine(i: ChoiceInput): { record: EngineRecord; why: "recorded" | "existing host" | "new host" | "chosen" } {
  const profile = i.env?.GLASSGAMES_COLIMA_PROFILE;
  if (profile !== undefined && !PROFILE_NAME.test(profile)) throw new Error(`GLASSGAMES_COLIMA_PROFILE=${profile}: a profile name is lowercase letters, digits and dashes`);
  const machine = i.env?.GLASSGAMES_PODMAN_MACHINE;
  if (machine !== undefined && !machineName(machine)) throw new Error(`GLASSGAMES_PODMAN_MACHINE=${machine}: a machine name is lowercase letters, digits and dashes, and not podman-machine-default (the machine a plain \`podman machine init\` makes is the person's own)`);
  const current: EngineRecord | undefined = i.recorded ?? (i.hasHost ? { kind: "docker" } : undefined);
  if (current) {
    if (i.flag && i.flag !== current.kind) {
      throw new Error(
        `this studio runs on ${current.kind === "colima" ? "GlassGames' own engine (Colima)" : current.kind === "podman" ? "GlassGames' own engine (Podman)" : "Docker"}, where its data and its Tailscale sign-in are, and --engine ${i.flag} would start it again with none: ` +
          `ggd host remove (--purge deletes its data) first, then ggd host up --engine ${i.flag}`,
      );
    }
    return { record: withMachine(withProfile(current, profile), machine), why: i.recorded ? "recorded" : "existing host" };
  }
  const kind = i.flag ?? defaultKind(i.platform);
  if (kind === "colima" && i.platform !== "darwin") throw new Error("the managed Colima engine is for a Mac: use --engine docker here");
  if (kind === "podman" && i.platform !== "win32") throw new Error("the managed Podman engine is for Windows: use --engine docker here");
  return { record: withMachine(withProfile({ kind }, profile, i.env, true), machine, i.env, true), why: i.flag ? "chosen" : "new host" };
}

const withMachine = (r: EngineRecord, machine: string | undefined, env?: NodeJS.ProcessEnv, fresh = false): EngineRecord =>
  r.kind === "podman" ? { ...r, machine: r.machine ?? machine ?? PODMAN_MACHINE, ...(fresh && env ? envHomes(env) : {}) } : r;

/** A colima record for a new host names its profile and any non-default folders from the environment; an existing record is used as it is. */
const withProfile = (r: EngineRecord, profile: string | undefined, env?: NodeJS.ProcessEnv, fresh = false): EngineRecord =>
  r.kind === "colima" ? { ...r, profile: r.profile ?? profile ?? COLIMA_PROFILE, ...(fresh && env ? envHomes(env) : {}) } : r;

// ---------- where the engine lives ----------

/**
 * GlassGames' own engine folder: the tools and the VM. `GLASSGAMES_ENGINE_HOME` moves it (tests, a short path).
 * Short on purpose and not under Library or ~/.local/share: Lima's sockets live inside it, and a Unix socket's whole
 * path must stay under 104 characters (see `socketPathProblem`).
 */
export function engineHome(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string {
  const v = env.GLASSGAMES_ENGINE_HOME;
  return v && path.isAbsolute(v) && !/[\r\n\0:,]/.test(v) ? v : path.join(home, ".glassgames", "engine");
}

/** The longest socket path Lima makes under COLIMA_HOME for a profile: its ssh control socket, with the suffix it adds while connecting. */
export const longestSocket = (colimaHome: string, profile: string): string => path.join(colimaHome, "_lima", `colima-${profile}`, "ssh.sock.1234567890123456");
const UNIX_PATH_MAX = 104;

/** Why the engine can't live under this folder (a name too long for a Unix socket), or undefined. */
export function socketPathProblem(c: Pick<NonNullable<Engine["colima"]>, "home" | "dir">, profile: string): string | undefined {
  const p = longestSocket(c.home, profile);
  return p.length < UNIX_PATH_MAX ? undefined : `the engine's folder is too deep for Lima's sockets (${p.length} characters, the limit is ${UNIX_PATH_MAX - 1}): set GLASSGAMES_ENGINE_HOME to a shorter absolute folder, like /Users/you/.gg`;
}

/**
 * The managed engine's paths. The VM and its docker config live under `dir` (engineHome); the programs are the pinned
 * tools of src/tools.ts, wherever the tools folder puts them (installed or not yet: the paths are planned, not looked up).
 */
export function colimaPaths(dir: string, profile: string, tools: { root?: string; target?: { platform: NodeJS.Platform; arch: string } } = {}): NonNullable<Engine["colima"]> {
  const home = path.join(dir, "vm");
  const t = { ...(tools.root ? { root: tools.root } : {}), ...(tools.target ? { target: tools.target } : {}) };
  return {
    dir, home,
    colima: plannedPath("colima", t),
    limactl: plannedPath("lima", t),
    docker: plannedPath("docker", t),
    // Colima's own docker socket for the profile: how ggd reaches the daemon, whatever context the person has set.
    socket: path.join(home, profile, "docker.sock"),
    dockerConfig: path.join(dir, "docker-config"),
  };
}

/** The PATH the managed engine's programs run with: Lima's folder first (colima finds limactl on it), then the system's. */
export function colimaPath(c: NonNullable<Engine["colima"]>): string {
  return [path.dirname(c.limactl), path.dirname(c.docker), "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":");
}

/** The environment colima, limactl and docker run with for the managed engine. */
export function colimaEnv(c: NonNullable<Engine["colima"]>): Record<string, string> {
  // COLIMA_HOME keeps every profile, Lima instance and disk under ggd's folder: the person's ~/.colima is never read.
  return { COLIMA_HOME: c.home, PATH: colimaPath(c), LIMA_HOME: path.join(c.home, "_lima") };
}

/** The managed Podman engine's paths: the machine it owns and the pinned podman.exe (planned, not looked up). */
export function podmanPaths(dir: string, machine: string, tools: { root?: string; target?: { platform: NodeJS.Platform; arch: string } } = {}): NonNullable<Engine["podman"]> {
  const t = { ...(tools.root ? { root: tools.root } : {}), ...(tools.target ? { target: tools.target } : {}) };
  // Windows paths are written with backslashes whatever computer computes them (the tests run on a Mac).
  const podman = plannedPath("podman", t);
  return { machine, dir, podman, bin: podman.replace(/[\\/][^\\/]*$/, "") };
}

/** Variables that could point the docker CLI somewhere other than the engine ggd chose. */
const DOCKER_STEERING = ["DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_TLS_VERIFY", "DOCKER_CERT_PATH", "DOCKER_CONFIG", "DOCKER_API_VERSION", "DOCKER_DEFAULT_PLATFORM", "BUILDX_BUILDER", "DOCKER_BUILDKIT", "COMPOSE_FILE", "COLIMA_HOME", "LIMA_HOME", "COLIMA_PROFILE"] as const;
/** Variables that could point podman at another machine, another configuration or another machine provider (Hyper-V needs admin). */
const PODMAN_STEERING = ["CONTAINER_HOST", "CONTAINER_CONNECTION", "CONTAINER_SSHKEY", "CONTAINERS_CONF", "CONTAINERS_CONF_OVERRIDE", "CONTAINERS_REGISTRIES_CONF", "CONTAINERS_STORAGE_CONF", "PODMAN_CONNECTIONS_CONF", "XDG_CONFIG_HOME"] as const;

export interface ResolveInput {
  platform: NodeJS.Platform;
  home: string;
  env: NodeJS.ProcessEnv;
  /** The computer's CPU architecture (process.arch): which pinned build of a tool is meant. */
  arch?: string;
}

/** The engine for a record: its CLI and the environment that reaches it. Pure: nothing is looked up on the disk. */
export function resolveEngine(r: EngineRecord, i: ResolveInput): Engine {
  if (r.kind === "colima") {
    const profile = r.profile ?? COLIMA_PROFILE;
    // The record's folders, never the environment's: every process must find the same VM and tools.
    const c = colimaPaths(r.engineHome ?? engineHome({}, i.home), profile, { root: r.toolsHome ?? toolsRoot({}, i.home) });
    // Every steering variable is cleared first, so a DOCKER_HOST or DOCKER_CONTEXT in the person's shell can't send a
    // studio call to their own engine (or a `docker rm` of the studio's name to another one).
    const env: Record<string, string | undefined> = Object.fromEntries(DOCKER_STEERING.map((k) => [k, undefined]));
    return {
      kind: "colima", label: "Colima (GlassGames' own engine)", managed: true, cli: c.docker, profile, colima: c,
      env: { ...env, ...colimaEnv(c), DOCKER_HOST: `unix://${c.socket}`, DOCKER_CONFIG: c.dockerConfig, DOCKER_BUILDKIT: "0" },
    };
  }
  if (r.kind === "podman") {
    const machine = r.machine ?? PODMAN_MACHINE;
    const p = podmanPaths(r.engineHome ?? engineHome({}, i.home), machine, { root: r.toolsHome ?? toolsRoot({}, i.home), target: { platform: i.platform, arch: i.arch ?? process.arch } });
    const env: Record<string, string | undefined> = Object.fromEntries([...DOCKER_STEERING, ...PODMAN_STEERING].map((k) => [k, undefined]));
    return {
      kind: "podman", label: "Podman (GlassGames' own engine)", managed: true, cli: p.podman, prefix: ["--connection", machine], profile: machine, podman: p,
      // WSL 2 is the provider: Hyper-V machines need admin rights, and a provider set in the person's shell must not change that.
      env: { ...env, CONTAINERS_MACHINE_PROVIDER: "wsl" },
    };
  }
  // The docker the computer has. A context recorded when the host was made keeps the host where it was made, whatever
  // the person selects later; DOCKER_HOST in their shell is theirs and is left as it is.
  const env: Engine["env"] = r.context ? { DOCKER_CONTEXT: r.context } : r.host ? { DOCKER_HOST: r.host, DOCKER_CONTEXT: undefined } : {};
  return { kind: "docker", label: "Docker", managed: false, cli: "docker", env };
}

/**
 * The words a docker-style call is run with on this engine. Docker and Colima take it as it is. Podman gets its machine
 * named (`--connection`, so the call can only reach ggd's own machine whatever the person's default connection is), and
 * the few places its CLI differs from docker's are mapped here, once, instead of at every call:
 *   info --format {{.ServerVersion}}  is podman's {{.Version.Version}} (podman info has its own structure)
 *   build                             writes docker-format images (--format docker), so a HEALTHCHECK or SHELL in a
 *                                     Dockerfile is kept (OCI images drop them); the Dockerfile's own FROM is fully named
 */
export function engineArgs(e: Pick<Engine, "kind" | "prefix"> | undefined, args: string[]): string[] {
  if (e?.kind !== "podman") return args;
  let a = args;
  if (a[0] === "info") a = a.map((w) => (w === "{{.ServerVersion}}" ? "{{.Version.Version}}" : w));
  if (a[0] === "build" && !a.includes("--format")) a = ["build", "--format", "docker", ...a.slice(1)];
  return [...(e.prefix ?? []), ...a];
}

/** The PATH a `docker`-kind engine runs with: the caller's, plus where Docker Desktop and OrbStack keep their CLIs. */
export function dockerSearchDirs(platform: NodeJS.Platform, home: string): string[] {
  return platform === "darwin" ? [DOCKER_APP_BIN, orbstackBin(home)] : [];
}

// ---------- what the engine must share with the studio's container ----------

/** The least a folder's depth can be to be shared with the VM: never `/`, `/Users`, `/private` or another top folder, which would hand the VM a whole area. */
const MIN_SHARED_DEPTH = 2;
/** The folder of a single file must be deeper still: /Volumes/Games/hub.json would otherwise share the whole volume, ~/hub.json the home folder. */
const MIN_FILE_FOLDER_DEPTH = 3;

export interface MountPlan {
  /** The folders to share with the VM, as real paths: what the container binds, nothing else. */
  mounts: string[];
  /** Sources that can't be shared (too broad, or not an absolute path), with why. */
  refused: { source: string; why: string }[];
}

/**
 * The folders the VM must share so every bind-mounted source is really there, and only those: the VM runs the
 * co-devs' build commands, so it must not see ~/.ssh or the rest of the home folder. A Mac engine VM sees only what
 * it was started with, and a source it doesn't have doesn't fail: docker makes an empty folder in its place, and the
 * studio runs with an empty mirror or no config. So each source's real path (symlinks resolved, the way the VM sees the
 * disk) gives its folder (the source itself for a folder, else its parent), nested ones collapse into the outer one,
 * and a file whose folder is a whole volume or the home folder (depth under 3) is refused rather than widened.
 */
export function planMounts(sources: { path: string; dir?: boolean }[], realpath: (p: string) => string = realOrSelf): MountPlan {
  const mounts = new Set<string>();
  const refused: MountPlan["refused"] = [];
  for (const s of sources) {
    if (!path.isAbsolute(s.path) || /[\r\n\0:,]/.test(s.path)) {
      refused.push({ source: s.path, why: "not an absolute path without a colon, comma or line break" });
      continue;
    }
    // The folder that exists: a source not made yet is looked for under its nearest existing parent.
    const folder = s.dir ? s.path : path.dirname(s.path);
    const real = realWhole(folder, realpath);
    const depth = real.split(path.sep).filter(Boolean).length;
    if (depth < (s.dir ? MIN_SHARED_DEPTH : MIN_FILE_FOLDER_DEPTH)) {
      refused.push({ source: s.path, why: `its folder (${real}) is too broad to share with the engine${s.dir ? "" : " just for one file"}: keep it in a folder of its own` });
      continue;
    }
    mounts.add(real);
  }
  // A folder inside another already on the list needs no entry of its own.
  const list = [...mounts].sort();
  return { mounts: list.filter((m) => !list.some((o) => o !== m && within(m, o))), refused };
}

const within = (p: string, root: string): boolean => p === root || p.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

function realOrSelf(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

/** The real path of the nearest folder that exists at or above `p`, with the missing tail put back. */
function realWhole(p: string, realpath: (p: string) => string): string {
  let cur = p;
  const tail: string[] = [];
  for (let i = 0; i < 64; i++) {
    const r = realpath(cur);
    if (r !== cur || fs.existsSync(cur)) return path.join(r, ...tail.reverse());
    const up = path.dirname(cur);
    if (up === cur) break;
    tail.push(path.basename(cur));
    cur = up;
  }
  return p;
}

/** The host paths a studio container bind-mounts (what `docker run` names with -v), for planMounts. */
export function bindSources(s: { mirrorRoot: string; hubJson: string; tokenFile: string; authKeyFile?: string; socketDir?: string }): { path: string; dir?: boolean }[] {
  return [
    { path: s.mirrorRoot, dir: true },
    { path: s.hubJson },
    { path: s.tokenFile },
    ...(s.authKeyFile ? [{ path: s.authKeyFile }] : []),
    ...(s.socketDir ? [{ path: s.socketDir, dir: true }] : []),
  ];
}

// ---------- starting Colima ----------

export interface Resources {
  cpus: number;
  memoryGiB: number;
  diskGiB: number;
}

/**
 * The VM's size from the computer's: half its cores (2 to 4), 6 GiB of memory on a 16 GiB computer or more and 4 below,
 * and a 100 GiB disk (a sparse file: it takes only what the studio uses). The studio runs node, git and the game's
 * export command, and the game's build may be heavy; this is what Docker Desktop's defaults come to, no more.
 */
export function resourcesFor(cpus: number, totalMemBytes: number): Resources {
  const gib = totalMemBytes / 2 ** 30;
  return { cpus: Math.min(4, Math.max(2, Math.floor(cpus / 2))), memoryGiB: gib >= 16 ? 6 : 4, diskGiB: 100 };
}

/** `colima start` for the profile. Always `--activate=false` (starting the engine never changes the person's docker context) and `--ssh-config=false` (colima would otherwise add an Include line to the person's ~/.ssh/config). */
export function colimaStartArgs(profile: string, mounts: string[], r: Resources): string[] {
  return [
    "start", "--profile", profile,
    "--vm-type", "vz", "--runtime", "docker", "--mount-type", "virtiofs",
    "--cpus", String(r.cpus), "--memory", String(r.memoryGiB), "--disk", String(r.diskGiB),
    "--activate=false", "--ssh-config=false", "--save-config",
    // Read-only: every bind the studio's container makes is read-only (src/host_core.ts), so the VM may not write to the host's folders either.
    // Only those folders, never the home folder (colima shares it unless told otherwise).
    ...mounts.flatMap((m) => ["--mount", m]),
  ];
}
