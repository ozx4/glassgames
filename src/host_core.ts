// The pure half of `ggd host` (the shared studio as a background service): what the container's config holds, the exact
// `docker run` it gets, what the service's supervisor decides, and how the container's state is read. Nothing here
// touches Docker, the disk or the network, so each piece is tested on its own (test/host.test.ts); src/host.ts and
// src/host_supervisor.ts do the work.
import crypto from "node:crypto";
import path from "node:path";
import { ROLES, TS_NAME, TS_TAG, type HostConfig, type HubConfig, type Role } from "./config.ts";
import { gamesOf, withGame } from "./games.ts";

export const CONTAINER = "glassgames-host";
export const DATA_VOLUME = "glassgames-data";
export const TAILSCALE_VOLUME = "glassgames-tailscale";
export const DEFAULT_HOSTNAME = "glassgames";
/** The installers, served by glassgames.dev (it sends them from the latest GitHub release). */
export const INSTALL_URL = "https://glassgames.dev/install.sh";
export const INSTALL_PS1_URL = "https://glassgames.dev/install.ps1";

/** The one line a host sends a co-dev (and its Windows form): the installer, then setup's `--join`, with the invite when there is one. */
export function joinLines(o: { hostname: string; repo?: string; shared?: string; invite?: string }): { unix: string; windows: string } {
  // The game on GitHub: clone it from there. A shared repo in the studio (no GitHub): clone it through the studio.
  // Neither: each co-dev starts a local workspace of their own.
  const from = o.repo ? ` --repo ${o.repo}` : o.shared ? ` --repo studio:${o.shared}` : " --new-workspace";
  const flags = `--join ${o.hostname}${from}${o.invite ? ` --invite ${o.invite}` : ""}`;
  return { unix: `curl -fsSL ${INSTALL_URL} | sh -s -- ${flags}`, windows: `& ([scriptblock]::Create((irm ${INSTALL_PS1_URL}))) ${flags}` };
}
/** Where the container reaches the bridge: Docker Desktop (Mac, Windows) forwards this name to the host: its backend process connects, so it arrives from the host itself, on loopback. */
export const MAC_BRIDGE = (port: number): string => `http://host.docker.internal:${port}`;
/** On Linux a container can't reach the host's loopback: the bridge's socket folder is mounted here instead. */
export const LINUX_BRIDGE = "unix:/run/bridge/bridge.sock";
/** A prebuilt image a packaged ggd could pull instead of building from its embedded context. Not published, so it builds. */
/** Where `ggd host` runs. Docker Desktop on Windows (WSL 2) is a VM like the Mac's: the Mac's path, but for the mounts. */
export type HostPlatform = "darwin" | "linux" | "win32";

export const PREBUILT_IMAGE = "ghcr.io/glassgames/glassgames";
export const PREBUILT_PUBLISHED = false;
const RUN_LABEL = "dev.glassgames.run";
const CONTEXT_LABEL = "dev.glassgames.context";

// ---------- what the container's config holds ----------

export interface ContainerConfigOptions {
  people: Record<string, Role>;
  /** Tagged devices that count as a person; a claim for someone not in people, or for the studio's own tag, is left out. */
  devices?: Record<string, string>;
  /** The studio's own tags (no claim may name one). */
  tags?: string[];
  /** Machines approved one at a time: node ID to a key in people (one for someone not in people is left out). */
  machines?: Record<string, string>;
  hostname: string;
  platform: HostPlatform;
  port: number;
}

/** A source's command as the container runs it: the tool is on its PATH, not at the host's path (`/Users/x/.dotnet/dotnet`). */
export function containerCommand(argv: string[]): string[] {
  const [first, ...rest] = argv;
  return [path.isAbsolute(first) ? path.basename(first) : first, ...rest];
}

/** The folder name of a GitHub repo: the mirror's, and the checkout's under /var/lib/hub/src. */
export const repoName = (github: string): string => github.split("/")[1];
/** A mirror's folder name: letters, digits, dots, dashes, underscores, not starting with a dot (runArgs refuses those). */
export const MIRROR_NAME = /^[\w-][\w.-]{0,99}$/;

/**
 * The game the shared studio mirrors: its GitHub repo, or, for a team without GitHub, the host's own checkout of it (a
 * local workspace that `ggd setup --new-workspace` started, say). `name` is the mirror's folder name.
 */
export function gameOf(cfg: Pick<HubConfig, "github" | "project">): { name: string; github?: string; local?: string; shared?: boolean } {
  if (cfg.github) return { name: repoName(cfg.github), github: cfg.github };
  // A shared repo (bare, NAME.git) is where the team's commits meet; without one, the host's own checkout.
  const local = cfg.project?.shared ?? cfg.project?.repo;
  const name = local ? path.basename(local).replace(/\.git$/, "") : "";
  if (local && path.isAbsolute(local) && MIRROR_NAME.test(name)) return { name, local, ...(cfg.project?.shared ? { shared: true } : {}) };
  throw new Error("hub.json names no game: give it \"github\" (owner/repo), or a project whose \"repo\" is the game's folder");
}

/**
 * Every game the shared studio mirrors, the first (the studio's own) first: a folder each under the mirror root. A game
 * that names no repo to mirror is left out, and so is a second game with a name an earlier one has.
 */
export function mirrorGames(cfg: HubConfig, warn: (line: string) => void = (l) => console.error(l)): { id: string; game: ReturnType<typeof gameOf> }[] {
  const out: { id: string; game: ReturnType<typeof gameOf> }[] = [];
  for (const [i, g] of gamesOf(cfg).entries()) {
    try {
      const game = gameOf(withGame(cfg, g.id));
      // A name the mirror can't have (a leading dot): a later game is left out with a word, not the whole host refused.
      // The first game's own name is checked where the host starts (runArgs), as before.
      if (i > 0 && (game.name.startsWith(".") || !MIRROR_NAME.test(game.name))) {
        warn(`Not mirroring ${g.name}: "${game.name.slice(0, 60)}" can't be a mirror's folder name (letters, digits, dots, dashes and underscores, not starting with a dot).`);
        continue;
      }
      if (!out.some((o) => o.game.name.toLowerCase() === game.name.toLowerCase())) out.push({ id: g.id, game });
    } catch {
      // names no game to mirror
    }
  }
  return out;
}

/**
 * The container's hub.json, from the owner's own. The project (its name, refs and phases) and github turn the studio's
 * project and GitHub tabs on; what they show comes through the bridge. Left out: work (the bridge serves it), the
 * project's repo and BuildTime settings, and everything else about the owner's computer. The sources that are the game
 * repo's checkout point at the mirror's copy in the container.
 */
export function containerConfig(cfg: HubConfig, o: ContainerConfigOptions): Record<string, unknown> {
  const { name, shared: servesRepo } = gameOf(cfg);
  const overrides = cfg.hosting?.sources ?? {};
  // One game's art sources, pointed at that game's copy in the container.
  const sourcesOf = (gname: string, repo: string | undefined, ids: string[]) =>
    cfg.sources
      .filter((s) => ids.includes(s.id) && (path.basename(s.repo).toLowerCase() === gname.toLowerCase() || s.repo === repo || Object.hasOwn(overrides, s.id)))
      .map((s) => ({ id: s.id, name: s.name, repo: `/var/lib/hub/src/${gname}`, command: Object.hasOwn(overrides, s.id) ? overrides[s.id] : containerCommand(s.command), ...(s.paths ? { paths: s.paths } : {}) }));
  const all = gamesOf(cfg);
  const mirrored = mirrorGames(cfg);
  const sources = mirrored.flatMap(({ id, game }) => {
    const g = all.find((x) => x.id === id)!;
    return sourcesOf(game.name, g.project?.repo, g.sources);
  });
    // Each game's own project (its refs and phases) and GitHub repo: its tasks come through the bridge, which keeps them apart.
  const games = mirrored.length > 1
    ? mirrored.map(({ id }) => {
        const g = all.find((x) => x.id === id)!;
        return { id, name: g.name, sources: sources.filter((s) => g.sources.includes(s.id)).map((s) => s.id), ...(g.project ? { project: { name: g.project.name, refs: g.project.refs, phases: g.project.phases } } : {}), ...(g.github ? { github: g.github } : {}) };
      })
    : undefined;
  return {
    name: cfg.name,
    host: "0.0.0.0",
    port: 8790,
    localOwner: false,
    hostnames: [o.hostname, "localhost"],
    people: { ...o.people },
    ...devicesFor(o.people, o.devices, o.tags ?? []),
    ...((): { machines?: Record<string, string> } => {
      const m = Object.fromEntries(Object.entries(o.machines ?? {}).filter(([id, key]) => /^[A-Za-z0-9_-]{1,64}$/.test(id) && Object.hasOwn(o.people, key)));
      return Object.keys(m).length ? { machines: m } : {};
    })(),
    sources,
    ...(games ? { games } : {}),
    dataDir: "/data",
    ...(cfg.project ? { project: { name: cfg.project.name, refs: cfg.project.refs, phases: cfg.project.phases } } : {}),
    ...(cfg.github ? { github: cfg.github } : {}),
    shared: { bridge: o.platform === "linux" ? LINUX_BRIDGE : MAC_BRIDGE(o.port), tokenFile: "/run/hub/bridge-token", live: cfg.shared?.live ?? ["127.0.0.1:7777"], ...(servesRepo ? { repo: name } : {}) },
  };
}

/** The image's build arguments from the owner's choices: `docker build` words, none of them secret. */
export function buildArgs(o: { image: string; context: string; contextHash: string; platform: HostPlatform; uid: number; hosting?: HostConfig }): string[] {
  // The hash of the code the image is built from: a running studio is compared with it (ggd host status).
  const args = ["build", "-t", o.image, "--label", `${CONTEXT_LABEL}=${o.contextHash}`];
  // The studio user gets the host user's uid on Linux, so it can open the bridge's socket (docker/compose.linux.yml).
  if (o.platform === "linux") {
    if (!Number.isInteger(o.uid) || o.uid < 1000) throw new Error(`your uid is ${o.uid}: the studio user needs a regular user's uid (1000 or more); run ggd host up as your own login`);
    args.push("--build-arg", `STUDIO_UID=${o.uid}`);
  }
  if (o.hosting?.toolchains?.includes("dotnet")) args.push("--build-arg", "DOTNET=1");
  return [...args, o.context];
}

// ---------- the container ----------

/** Everything `docker run` needs: kept in the host state, so the service can run it again without ggd's help. */
export interface RunSettings {
  image: string;
  platform: HostPlatform;
  /** The Tailscale machine name, also the container's own. */
  hostname: string;
  tags: string[];
  /** The bridge's port (a Mac): the container's firewall opens that one port. */
  port: number;
  /** The folder holding the mirror's checkouts (read-only at /mirror), and the names under it the runner keeps. */
  mirrorRoot: string;
  mirrorNames: string[];
  /** The generated config (0600), and the bridge's token file. */
  hubJson: string;
  tokenFile: string;
  /** A Tailscale auth key file, if the owner gave one. */
  authKeyFile?: string;
  /** Linux: the bridge's socket folder. */
  socketDir?: string;
}

const NAME = /^[A-Za-z0-9._-]+$/;
const IMAGE = /^[a-z0-9][a-z0-9._/-]*(:[A-Za-z0-9._-]+)?$/;

/** A host path that goes into `-v SRC:DST:ro`: absolute, and none of the characters that would end or split the word. */
function hostPath(label: string, p: string | undefined): string {
  if (!p || !path.isAbsolute(p) || /[:,\r\n\0]/.test(p)) throw new Error(`${label} must be an absolute path without a colon, comma or line break: ${p ?? "(none)"}`);
  return p;
}

/**
 * A Windows path for a bind mount, in the forward-slash form Docker Desktop takes (C:/Users/me/x): a drive letter, no
 * other colon, none of the characters that would end the mount's word or can't be in a Windows path. `--mount` is used
 * there (below), so the drive's colon can't be taken for the `-v` separator.
 */
export function windowsMountPath(label: string, p: string | undefined): string {
  // On a computer that isn't Windows (the tests, which run `win32` settings with temp folders) a plain absolute path stands in for the drive.
  if (path.sep === "/" && p?.startsWith("/") && !/[,"\r\n\0]/.test(p) && !p.split("/").includes("..")) return p;
  if (!p || !/^[A-Za-z]:[\\/]/.test(p) || /[:,"\r\n\0*?<>|]/.test(p.slice(2)) || p.split(/[\\/]/).includes("..")) throw new Error(`${label} must be an absolute path on a drive (C:\\...) without a colon, comma, quote, line break or .. segment: ${p ?? "(none)"}`);
  return p.replace(/\\/g, "/");
}

/** The words of one bind mount: `-v SRC:DST:ro` on a Mac or Linux, `--mount` on Windows. */
function bindMount(platform: HostPlatform, label: string, src: string | undefined, dst: string): string[] {
  return platform === "win32" ? ["--mount", `type=bind,source=${windowsMountPath(label, src)},target=${dst},readonly`] : ["-v", `${hostPath(label, src)}:${dst}:ro`];
}

function check(s: RunSettings): void {
  if (!IMAGE.test(s.image)) throw new Error(`bad image name: ${s.image}`);
  if (s.platform !== "darwin" && s.platform !== "linux" && s.platform !== "win32") throw new Error("hosting is for a Mac, Linux or Windows computer");
  if (!TS_NAME.test(s.hostname)) throw new Error(`bad machine name: ${s.hostname}`);
  if (!s.tags.every((t) => TS_TAG.test(t))) throw new Error("tags look like tag:glassgames");
  if (!Number.isInteger(s.port) || s.port < 1 || s.port > 65535) throw new Error("bad bridge port");
  if (s.mirrorNames.length === 0 || !s.mirrorNames.every((n) => NAME.test(n) && !n.startsWith("."))) throw new Error("bad mirror name");
  if (s.platform === "linux" && !s.socketDir) throw new Error("a Linux host needs the bridge's socket folder");
}

/**
 * The container's `docker run` arguments: docker-compose.yml's, flag for flag, and the same hardening. No secret is in
 * them: the auth key and the bridge token are files mounted under /root (mode 700 there, root's alone), never an
 * argument or an environment variable.
 */
export function runArgs(s: RunSettings): string[] {
  check(s);
  const base = [
    "--name", CONTAINER,
    "--hostname", s.hostname,
    "--restart", "unless-stopped",
    "--cap-add", "NET_ADMIN",
    "--device", "/dev/net/tun",
    // No IPv6 at all: the firewall's rules are written for IPv4, and Tailscale works over IPv4.
    "--sysctl", "net.ipv6.conf.all.disable_ipv6=1",
    "--sysctl", "net.ipv6.conf.default.disable_ipv6=1",
    "--add-host", "host.docker.internal:host-gateway",
    "-e", `TS_HOSTNAME=${s.hostname}`,
    "-e", "HUB_WEB=0",
    "-e", `HUB_SYNC=${s.mirrorNames.join(" ")}`,
    ...(s.tags.length ? ["-e", `TS_TAGS=${s.tags.join(",")}`] : []),
    ...(s.port !== 8791 ? ["-e", `BRIDGE_PORT=${s.port}`] : []),
    "-v", `${DATA_VOLUME}:/data`,
    "-v", `${TAILSCALE_VOLUME}:/var/lib/tailscale`,
    // Read-only: the host's git works in this folder, so nothing in the container may write to it.
    ...bindMount(s.platform, "the mirror folder", s.mirrorRoot, "/mirror"),
    // Secrets under /root (0700): only root in the container can read them; it copies what the studio user needs.
    ...bindMount(s.platform, "the config", s.hubJson, "/root/secrets/hub.json"),
    ...bindMount(s.platform, "the bridge token", s.tokenFile, "/root/secrets/bridge-token"),
    ...(s.authKeyFile ? bindMount(s.platform, "the auth key", s.authKeyFile, "/root/secrets/ts-authkey") : []),
    ...(s.platform === "linux" ? bindMount(s.platform, "the bridge's socket folder", s.socketDir, "/run/bridge") : []),
  ];
  // What the container was made from, so a changed setting shows as a changed label (and the container is made again).
  const key = crypto.createHash("sha256").update(base.join("\0")).update(s.image).digest("hex").slice(0, 16);
  return ["run", "-d", ...base, "--label", `${RUN_LABEL}=${key}`, s.image];
}

/** The settings' own fingerprint: what the container's label holds when it was made from them. */
export const runKey = (s: RunSettings): string => runArgs(s).find((a) => a.startsWith(`${RUN_LABEL}=`))!.slice(RUN_LABEL.length + 1);

// ---------- reading the container's state ----------

export type ContainerState = "running" | "stopped" | "missing";

export interface Inspected {
  state: ContainerState;
  startedAt?: string;
  /** The image's name as the container was made with it (glassgames:0.1.0). */
  image?: string;
  imageId?: string;
  key?: string;
  /** The code hash the image was built with (the container carries its image's labels); absent on an image from before the label. */
  contextHash?: string;
}

/**
 * An image ID without its `sha256:` prefix: Docker names an image `sha256:abc…` and Podman `abc…`, and the container's
 * image is compared with the image's own ID (`image inspect --format {{.Id}}`), so both are read the same way.
 */
export const bareId = (id: string): string => id.trim().replace(/^sha256:/, "");

/** `docker inspect NAME`'s output: one container, or none (an empty list or a failed call). */
export function parseInspect(out: string): Inspected {
  let c: Record<string, any> | undefined;
  try {
    const j = JSON.parse(out);
    c = Array.isArray(j) ? j[0] : undefined;
  } catch {
    // Not JSON: no container.
  }
  if (!c || typeof c !== "object") return { state: "missing" };
  const st = c.State?.Status;
  // "restarting" is Docker's own restart policy at work: not ours to interfere with. Podman's states (created, configured,
  // exited, stopped, paused) all mean "not running": the supervisor starts it itself, since a Podman machine doesn't
  // bring `--restart unless-stopped` containers back after it restarts.
  const state: ContainerState = st === "running" || st === "restarting" ? "running" : "stopped";
  return {
    state,
    ...(typeof c.State?.StartedAt === "string" ? { startedAt: c.State.StartedAt } : {}),
    ...(typeof c.Config?.Image === "string" ? { image: c.Config.Image } : {}),
    ...(typeof c.Image === "string" ? { imageId: c.Image } : {}),
    ...(typeof c.Config?.Labels?.[RUN_LABEL] === "string" ? { key: c.Config.Labels[RUN_LABEL] } : {}),
    ...(typeof c.Config?.Labels?.[CONTEXT_LABEL] === "string" ? { contextHash: c.Config.Labels[CONTEXT_LABEL] } : {}),
  };
}

export interface TailscaleView {
  /** Tailscale's own word: Running, NeedsLogin, Stopped, Starting… */
  backend: string;
  online: boolean;
  loginNeeded: boolean;
  dnsName?: string;
  authUrl?: string;
  /** The node's stable ID (`Self.ID`): what Tailscale's device API names it by. */
  selfId?: string;
  /** The tailnet it is signed in to (its MagicDNS suffix). */
  tailnet?: string;
}

/** `tailscale status --json`, read for what the host needs: signed in, the machine's name, a login link. */
export function parseTailscale(out: string): TailscaleView | undefined {
  let j: Record<string, any>;
  try {
    j = JSON.parse(out);
  } catch {
    return undefined;
  }
  if (!j || typeof j !== "object" || typeof j.BackendState !== "string") return undefined;
  const dns = typeof j.Self?.DNSName === "string" ? j.Self.DNSName.replace(/\.$/, "") : undefined;
  const url = typeof j.AuthURL === "string" && SIGN_IN.test(j.AuthURL) ? j.AuthURL : undefined;
  const selfId = typeof j.Self?.ID === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(j.Self.ID) ? j.Self.ID : undefined;
  const tailnet = typeof j.MagicDNSSuffix === "string" && /^[a-z0-9.-]{3,100}$/.test(j.MagicDNSSuffix) && j.BackendState === "Running" ? j.MagicDNSSuffix : undefined;
  return { backend: j.BackendState, online: j.BackendState === "Running" && j.Self?.Online !== false, loginNeeded: j.BackendState === "NeedsLogin", ...(dns ? { dnsName: dns } : {}), ...(url ? { authUrl: url } : {}), ...(selfId ? { selfId } : {}), ...(tailnet ? { tailnet } : {}) };
}

/** The sign-in link in the container's log: `tailscale up` prints "To authenticate, visit:" and the URL. The newest one. */
export function loginUrl(log: string): string | undefined {
  const all = [...log.matchAll(/To authenticate, visit:\s*(https:\/\/[^\s"'<>]+)/g)].map((m) => m[1]).filter((u) => SIGN_IN.test(u));
  return all.at(-1);
}

/** A link the owner is asked to open: Tailscale's sign-in page only, printable characters only (it is printed and opened). */
export const SIGN_IN = /^https:\/\/login\.tailscale\.com\/[\x21-\x7e]{1,400}$/;

// ---------- what the service's supervisor does ----------

export interface Observed {
  /** `ggd host up` set it and `ggd host down` hasn't cleared it. */
  enabled: boolean;
  /** The settings to run it with are saved. */
  hasRun: boolean;
  dockerUp: boolean;
  /** GlassGames' own engine (a VM it starts): when it isn't answering, the supervisor starts it. */
  engineManaged?: boolean;
  container: ContainerState;
  imageThere: boolean;
}

export interface Decision {
  action: "none" | "start" | "create" | "engine";
  /** One line for the log when there's something to say (never a secret). */
  note?: string;
}

/**
 * One tick of the supervisor: leave it alone unless the host is meant to be up and Docker is there; start a stopped
 * container; make a missing one again (from the saved settings, the same function `ggd host up` uses).
 */
export function decide(o: Observed): Decision {
  if (!o.enabled) return { action: "none" };
  if (!o.dockerUp) return o.engineManaged ? { action: "engine", note: "the engine isn't running: starting it" } : { action: "none", note: "docker isn't reachable: waiting" };
  if (o.container === "running") return { action: "none" };
  if (o.container === "stopped") return { action: "start", note: `${CONTAINER} is stopped: starting it` };
  if (!o.hasRun) return { action: "none", note: `${CONTAINER} is missing and no settings are saved: run ggd host up` };
  if (!o.imageThere) return { action: "none", note: `${CONTAINER} is missing and its image is gone: run ggd host up to build it` };
  return { action: "create", note: `${CONTAINER} is missing: making it again` };
}

// ---------- the status ----------

export interface StatusInput {
  service: { running: boolean; answers: boolean; where: string; loaded: string; /** Windows: the Task Scheduler task that keeps it up. */ task?: string; /** Another program holds the bridge's port. */ foreign?: boolean };
  docker: { up: boolean; /** The engine's name for the person (Colima, Docker). */ engine?: string };
  container: Inspected;
  tailscale?: TailscaleView;
  /** The tailnet this computer's own Tailscale is on, when it has one signed in. */
  hostTailnet?: string;
  mirror?: { github: string; sha: string; at: number };
  people: number;
  enabled: boolean;
  now: number;
  /** The hash of the code this ggd would build the studio from: a running studio with another one is stale. */
  contextHash?: string;
  /** This ggd couldn't read its own build context (a packaged build without the asset). */
  contextMissing?: boolean;
  /** This ggd's version, and the newer release the daily check (its cache, never the network) knows of. */
  ggd?: { version: string; latest?: string };
}

export interface StatusReport {
  lines: string[];
  ok: boolean;
  /** What to do next, when not ok. */
  todo?: string;
  json: Record<string, unknown>;
}

export const CONTEXT_MISSING_NOTE = "the build context is missing from this ggd";
export const STALE_NOTE = "the studio runs older GlassGames code: ggd host up updates it";

export function ago(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 90) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 90) return `${m} min`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h} h` : `${Math.floor(h / 24)} days`;
}

/** The status as one line per part, a final ok (or what to do), and the same data for scripts. */
export function buildStatus(i: StatusInput): StatusReport {
  const lines: string[] = [];
  const problems: string[] = [];
  const line = (k: string, v: string) => lines.push(`${k.padEnd(10)} ${v}`);
  if (i.ggd) line("ggd", `${i.ggd.version}${i.ggd.latest ? `; GlassGames ${i.ggd.latest} is available: ggd update` : ""}`);
  const s = i.service;
  const svcOk = s.running && s.answers;
  const by = s.task ? ` (scheduled task "${s.task}")` : "";
  if (s.foreign) {
    line("service", `${s.loaded}${by}; port ${s.where.replace(/^127\.0\.0\.1:/, "")} is in use by another program (it isn't the bridge)`);
    problems.push("free the bridge's port (another program holds it), then ggd bridge install");
  } else line("service", svcOk ? `running${by}, answering on ${s.where}` : `${s.loaded}${by}${s.answers ? "" : `; nothing answering on ${s.where}`}`);
  if (!svcOk && !s.foreign) problems.push("ggd host up");
  line("docker", `${i.docker.up ? "reachable" : "not reachable"}${i.docker.engine ? ` (${i.docker.engine})` : ""}`);
  if (!i.docker.up) problems.push("start the container engine (ggd host up does it on a Mac or Windows PC)");
  const c = i.container;
  const version = c.image?.includes(":") ? c.image.split(":").pop() : undefined;
  const unknown = c.state === "running" && i.contextMissing === true;
  const stale = c.state === "running" && i.contextHash !== undefined && c.contextHash !== i.contextHash;
  if (c.state === "running") {
    const up = c.startedAt ? Date.parse(c.startedAt) : NaN;
    line("container", `running${Number.isNaN(up) ? "" : ` for ${ago(i.now - up)}`}${c.image ? `, image ${c.image}` : ""}`);
    if (unknown) {
      line("code", CONTEXT_MISSING_NOTE);
      problems.push("install a complete ggd");
    }
    if (stale) {
      line("code", STALE_NOTE);
      problems.push("ggd host up");
    }
  } else if (!i.docker.up) line("container", "unknown (Docker isn't reachable)");
  else {
    line("container", c.state === "stopped" ? "stopped" : "not made yet");
    problems.push("ggd host up");
  }
  const t = i.tailscale;
  if (c.state !== "running") line("tailscale", "unknown (the container isn't running)");
  else if (!t) line("tailscale", "no answer yet (still starting?)");
  else if (t.online) line("tailscale", `online${t.dnsName ? ` as ${t.dnsName}` : ""}`);
  else if (t.loginNeeded) {
    line("tailscale", `needs sign-in${t.authUrl ? `: ${t.authUrl}` : ""}`);
    problems.push("ggd host up (prints the sign-in link and opens it)");
  } else line("tailscale", t.backend.toLowerCase());
  if (c.state === "running" && t && !t.online && !t.loginNeeded) problems.push("wait a moment and run ggd host status again");
  // The studio's machine signs in to whichever account the browser had (found live, 2026-12-18: the host's Mac on one
  // tailnet, the studio on another, so nothing on the host's tailnet could reach it). Said, never counted a problem: a
  // studio may live on its own tailnet on purpose.
  const otherTailnet = c.state === "running" && t?.online && t.tailnet && i.hostTailnet && t.tailnet !== i.hostTailnet;
  if (otherTailnet) line("tailnet", `the studio is on ${t!.tailnet}, this computer on ${i.hostTailnet}: devices on ${i.hostTailnet} can't reach it (ggd host tailscale move signs it in to another tailnet)`);
  if (i.mirror) line("mirror", `${i.mirror.github} at ${i.mirror.sha.slice(0, 7)} (${ago(i.now - i.mirror.at)} ago)`);
  else line("mirror", "no fetch recorded yet");
  // Nobody yet is a studio like any other: its host opens it on their own computer, and co-devs come in later. Counted
  // as a problem, setup's last step never finished and the Mac app waited on a sign-in already done (found live,
  // 2026-12-13, a studio signed in to another tailnet than its host computer's).
  line("people", i.people === 0 ? "nobody may join yet (ggd host people add LOGIN ROLE)" : `${i.people} allowed`);
  if (!i.enabled && problems.length === 0) problems.push("the supervisor is off: ggd host up");
  const ok = problems.length === 0;
  const todo = ok ? undefined : [...new Set(problems)].join("; then ");
  lines.push(ok ? `ok: the shared studio is up${t?.dnsName ? `: ssh studio@${t.dnsName}` : ""}` : `not ok: ${todo}`);
  return {
    lines,
    ok,
    ...(todo ? { todo } : {}),
    json: {
      ok,
      ...(todo ? { todo } : {}),
      ...(i.ggd ? { ggd: { version: i.ggd.version, updateAvailable: i.ggd.latest !== undefined, ...(i.ggd.latest ? { latest: i.ggd.latest } : {}) } } : {}),
      service: { loaded: s.loaded, running: s.running, answering: s.answers, address: s.where },
      docker: { reachable: i.docker.up, ...(i.docker.engine ? { engine: i.docker.engine } : {}) },
      container: { state: c.state, ...(c.startedAt ? { startedAt: c.startedAt } : {}), ...(c.image ? { image: c.image } : {}), ...(version ? { version } : {}), ...(stale ? { stale: true, note: STALE_NOTE } : {}), ...(unknown ? { note: CONTEXT_MISSING_NOTE } : {}) },
      tailscale: t ? { state: t.backend, online: t.online, loginNeeded: t.loginNeeded, ...(t.dnsName ? { dnsName: t.dnsName } : {}), ...(t.tailnet ? { tailnet: t.tailnet } : {}), ...(i.hostTailnet ? { hostTailnet: i.hostTailnet } : {}), ...(t.tailnet && i.hostTailnet ? { sameTailnet: t.tailnet === i.hostTailnet } : {}) } : null,
      mirror: i.mirror ?? null,
      people: i.people,
      supervisor: i.enabled,
    },
  };
}

// ---------- the tailnet policy the owner adds by hand ----------

/** The claims in `devices` whose person is in `people`, as a config's devices (none: nothing). */
function devicesFor(people: Record<string, Role>, devices: Record<string, string> | undefined, ownTags: string[]): { devices?: Record<string, string> } {
  const own = new Set(ownTags.map((t) => t.toLowerCase()));
  const kept = Object.entries(devices ?? {}).filter(([tag, login]) => Object.hasOwn(people, login) && !own.has(tag.toLowerCase()));
  return kept.length ? { devices: Object.fromEntries(kept) } : {};
}

/**
 * Who the tailnet policy names for these people: a person's claimed device tags when they have some (a tailnet that
 * tags its owners' devices sees those, never the login), else their login.
 */
export function policySources(people: Record<string, Role>, devices: Record<string, string> | undefined): string[] {
  const out = new Set<string>();
  for (const login of Object.keys(people)) {
    const tags = Object.entries(devices ?? {}).filter(([, l]) => l === login).map(([t]) => t);
    for (const s of tags.length ? tags.sort() : [login]) out.add(s);
  }
  return [...out];
}

/** The lines for the Tailscale policy; printed, never applied: the policy is the owner's. */
export function policyLines(o: { hostname: string; tags: string[]; sources: string[] }): string[] {
  const dst = o.tags.length ? o.tags : [`<the account that signs ${o.hostname} in>`];
  const src = o.sources.length ? o.sources : ["<their logins>"];
  const j = (v: unknown) => JSON.stringify(v);
  return [
    "Tailscale policy (admin console > Access controls). Add these yourself (ggd setup can, with a Tailscale API key and your yes):",
    ...(o.tags.length ? [`  "tagOwners": { ${j(o.tags[0])}: ["autogroup:admin"] },    // before the machine signs in, or the sign-in is refused`] : []),
    `  "grants": [{ "src": ${j(src)}, "dst": ${j(dst)}, "ip": ["tcp:22"] }],`,
    `  "ssh": [{ "action": "accept", "src": ${j(src)}, "dst": ${j(dst)}, "users": ["studio"] }],`,
    ...(o.tags.length ? [] : [`  (an untagged machine is named by its account; tags make this exact: set "hosting": { "tags": ["tag:glassgames"] } in hub.json)`]),
    `Then share ${o.hostname} with each co-dev (Tailscale's "Share"). Never add acceptEnv for this machine.`,
  ];
}

export function parsePeople(spec: string): Record<string, Role> {
  const out: Record<string, Role> = {};
  for (const part of spec.split(",").map((p) => p.trim()).filter(Boolean)) {
    const [login, role] = part.split("=");
    out[validLogin(login)] = validRole(role);
  }
  return out;
}

export function validLogin(login: string | undefined): string {
  if (!login || !/^[^\s,=:]{1,100}$/.test(login)) throw new Error(`a Tailscale login looks like name@github or name@example.com: "${login ?? ""}"`);
  return login.toLowerCase();
}

/** "tag:a=login,tag:b=login": the devices that count as a person. */
export function parseDevices(spec: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of spec.split(",").map((p) => p.trim()).filter(Boolean)) {
    const [tag, login] = part.split("=");
    out[validTag(tag)] = validLogin(login);
  }
  return out;
}

export function validTag(tag: string | undefined): string {
  const t = (tag ?? "").toLowerCase();
  if (!TS_TAG.test(t)) throw new Error(`a Tailscale tag looks like tag:owner-mac: "${(tag ?? "").slice(0, 70)}"`);
  return t;
}

export function validRole(role: string | undefined): Role {
  if (!(ROLES as readonly string[]).includes(role ?? "")) throw new Error(`the role is one of ${ROLES.join(", ")}: "${role ?? ""}"`);
  return role as Role;
}
