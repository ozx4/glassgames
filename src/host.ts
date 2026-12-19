// `ggd host`: host the shared studio in the background, like a server that is just there.
//
//   ggd host up        make sure everything is running (first run: the container, its config, the sign-in)
//   ggd host status    one line each: service, Docker, container, Tailscale, mirror, people
//   ggd host down      stop the container (everything else stays)
//   ggd host logs      the container's log
//   ggd host remove    remove the container and the host state
//   ggd host people    add LOGIN ROLE | remove LOGIN | list
//   ggd host devices   add TAG LOGIN | remove TAG | list    (a tailnet that tags its people's devices)
//   ggd host invite    ROLE [--email A] [--github U] [--tailscale-api-key-file F] | list | revoke ID    (a one-line invite for a co-dev)
//   ggd host tailnet   [list] | allow KEY --role viewer|dev [--after-deny] | deny KEY    (everyone on the studio's tailnet; Deny by default)
//   ggd host tailscale move [--auth-key-file F] [--no-wait]    (sign the studio's machine in to another tailnet)
//   ggd host approve   ID [--role R] [--github U]    (--github: also invite them to the game's GitHub repo, push for a dev, pull for a viewer)
//
// Docker stays the isolation boundary (SECURITY.md); this only drives it, so hosting is one command. Every call to
// Docker or the system goes through deps.run, and the pieces that decide (host_core.ts) are pure. What is on disk
// (the host state) is in host_state.ts; the service that keeps the container up is host_supervisor.ts.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import { ensure as ensureService, linuxSocket, mirrorRoot, PORT_BUSY, probe, type Probe } from "./bridge_service.ts";
import { loadConfig, parseConfig, type HubConfig } from "./config.ts";
import {
  bareId, buildArgs, buildStatus, type HostPlatform, CONTAINER, containerConfig, DATA_VOLUME, DEFAULT_HOSTNAME, joinLines, loginUrl, parseDevices, parseInspect, parsePeople, parseTailscale, policyLines, policySources, PREBUILT_IMAGE, PREBUILT_PUBLISHED, gameOf, mirrorGames,
  runArgs, runKey, TAILSCALE_VOLUME, validLogin, validRole, validTag, type Inspected, type RunSettings, type StatusReport, type TailscaleView,
} from "./host_core.ts";
import { bindSources, parseKind, validSocketHost, type EngineRecord } from "./engine.ts";
import { makeEngineManager, type EngineManager } from "./engine_manage.ts";
import { dockerDesktopExe, firstLine, launchDetached, makeRun, openCommand, type Run } from "./host_run.ts";
import { bridgePort, ensureDir, files, hostDir, readMirror, readState, recordedEngine, stateUnreadable, withFresh, withStateLock, writePrivate, writeState, type HostState } from "./host_state.ts";
import { checkInvites, createDeviceInvite, describeInvite, dropInvite, keyFor, recordInvite, revokeDeviceInvite, validEmail, validInviteId } from "./host_invite.ts";
import type { Role } from "./config.ts";
import { findGame, gamesOf } from "./games.ts";
import { GH_USER, githubPermission, inviteCollaborator } from "./github_invite.ts";
import { approve as approveRequest, codeId, deny as denyRequest, formatCode, hashToken, inviteApi, newCode, newRevoke, newToken, sealInvite, waiting, type InviteApi, type JoinRequest } from "./host_join.ts";
import { realFetch, type Fetch } from "./setup_tailscale.ts";
import { allow as allowRow, deny as denyRow, entries as tailnetEntries, ownTailnet, parseTailnet, type TailnetEntry } from "./host_tailnet.ts";
import { contextFiles, contextHash, CONTEXT_ASSET, decodeContext, extractContext, type ContextFile } from "./host_context.ts";
import { HUB_ROOT, packaged, readAsset, version } from "./self.ts";
import { cachedAvailability, dirsFor } from "./update.ts";

/** The bridge's port in every process: the variable (validated), else the one the host was made with, else 8791 (host_state.ts, bridgePort). */
const portOf = (env: NodeJS.ProcessEnv, home: string): number => bridgePort(env, hostDir(env, home));

export interface HostOptions {
  /** The owner's hub.json. */
  config: string;
  people?: string;
  /** "tag:a=login,...": tagged devices that count as a person. */
  devices?: string;
  authKeyFile?: string;
  hostname?: string;
  tags?: string;
  noOpen?: boolean;
  json?: boolean;
  follow?: boolean;
  purge?: boolean;
  /** `ggd host invite`: who it is for, and the Tailscale user API key file (its path is kept, never the key). */
  email?: string;
  github?: string;
  /** `--game ID` with `--github`: the game whose repo the person is invited to (the first game by default). */
  game?: string;
  tailscaleApiKeyFile?: string;
  /** Setup has recorded the tailnet policy as done: `up` doesn't print the lines to add. */
  policyDone?: boolean;
  /** `ggd host approve ID --role R`: a role other than the invite's. */
  role?: string;
  /** `ggd host approve ID --check XXXX`: the check value the joiner read out; it must match (the agent tool needs it). */
  check?: string;
  /** `ggd host invite ROLE --hours N`: how long a code is good for (24 unless given; a week at most). */
  hours?: number;
  /** `--engine colima|podman|docker`: the container engine for a new host (the Mac default is GlassGames' own Colima, Windows' is its own Podman). */
  engine?: string;
  /** `--allow-wsl`: a Windows PC without WSL may have it installed (the one Windows admin prompt, for a host). */
  allowWsl?: boolean;
  /** `ggd host invite ROLE --link`: the older Tailscale link that adds whoever accepts it, instead of a code. */
  link?: boolean;
  /** `ggd host tailnet allow KEY --after-deny`: the second yes, for someone the host set to Deny. */
  afterDeny?: boolean;
  /** `ggd host tailscale move --no-wait`: answer once the sign-in link is there, instead of waiting for the sign-in. */
  noWait?: boolean;
}

export interface HostDeps {
  run: Run;
  /** Which container engine this host runs on, and how to start it (src/engine.ts). Absent in tests that fake `run`: then docker is just docker. */
  engine?: EngineManager;
  /** The Tailscale API (invites). */
  fetch: Fetch;
  out: (line: string) => void;
  platform: HostPlatform;
  home: string;
  env: NodeJS.ProcessEnv;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** Windows: start a program on its own (Docker Desktop), with no console. Real by default; tests fake it. */
  launch?: (cmd: string, args: string[]) => void;
  /** Whether a file is there (Docker Desktop's program). Real by default. */
  exists?: (file: string) => boolean;
  /** A person is at the terminal: ask a question, open a link. */
  tty: boolean;
  ask: (question: string) => Promise<string>;
  uid: number;
  packaged: boolean;
  version: string;
  /** The image's build context: the source tree, or (packaged) the folder the embedded context is extracted to. `hash` names the code in it. */
  context: { dir: () => string; hash: () => string };
  /** The folder the bridge keeps the game repo's mirror in (the container mounts it read-only). */
  mirrorRoot: string;
  service: { ensure: (t: { config: string; game?: string }) => Promise<"unchanged" | "installed">; probe: () => Promise<Probe> };
  /** How long to wait, in milliseconds: for Docker to start, the bridge to answer, a person to sign in. */
  wait: { docker: number; service: number; login: number; poll: number };
  /** glassgames.dev's invite boxes (src/host_join.ts); the real one unless a test gives its own. */
  invites?: InviteApi;
}

/** The build context: the source tree, or the files embedded in the executable, extracted on first use. */
function realContext(): HostDeps["context"] {
  let files: ContextFile[] | undefined;
  const load = (): ContextFile[] => {
    if (files) return files;
    if (!packaged) return (files = contextFiles(HUB_ROOT));
    const asset = readAsset(CONTEXT_ASSET);
    if (!asset) throw new Error("this ggd has no embedded build context: it was built wrong");
    return (files = decodeContext(asset.toString("utf8")));
  };
  return { dir: () => (packaged ? extractContext(load()) : HUB_ROOT), hash: () => contextHash(load()) };
}

export function realDeps(): HostDeps {
  const platform = process.platform;
  if (platform !== "darwin" && platform !== "linux" && platform !== "win32") throw new Error("ggd host is for a Mac, Linux or Windows computer");
  const home = os.homedir();
  const env = process.env;
  let engine!: EngineManager;
  // One Run for every docker call: it asks the manager which engine (CLI and environment) to use, on each call.
  const run = makeRun(() => engine.engine());
  engine = makeEngineManager({ platform, home, env, run, recorded: () => recordedEngine(hostDir(env, home)) });
  return {
    run,
    engine,
    fetch: realFetch,
    out: (l) => console.log(l),
    platform,
    home,
    env,
    now: Date.now,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    tty: !!process.stdin.isTTY && !!process.stdout.isTTY,
    ask: async (q) => {
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      try {
        return (await rl.question(q)).trim();
      } finally {
        rl.close();
      }
    },
    uid: process.getuid?.() ?? -1,
    packaged,
    version: version(),
    context: realContext(),
    mirrorRoot: mirrorRoot(os.homedir()),
    service: { ensure: (t) => ensureService({ ...t, port: portOf(env, home) }), probe: () => probe({ port: portOf(env, home) }) },
    wait: { docker: 120_000, service: 30_000, login: 120_000, poll: 2_000 },
  };
}

const must = (r: { ok: boolean; err: string }, what: string): void => {
  if (!r.ok) throw new Error(`${what}: ${firstLine(r.err) || "failed"}`);
};

// ---------- Docker ----------

type RunDeps = Pick<HostDeps, "run">;

const dockerUp = async (d: RunDeps): Promise<boolean> => (await d.run("docker", ["info", "--format", "{{.ServerVersion}}"], { timeoutMs: 20_000 })).ok;

async function inspect(d: RunDeps): Promise<Inspected> {
  const r = await d.run("docker", ["inspect", "--type", "container", CONTAINER], { timeoutMs: 20_000 });
  return r.ok ? parseInspect(r.out) : { state: "missing" };
}

/**
 * The engine reachable, or an error that says what to do. GlassGames' own engine (the Mac default) is fetched and
 * started here, whatever else is or isn't installed. On the person's own Docker, a Docker Desktop that isn't running
 * is started (Mac, Windows).
 */
async function ensureDocker(d: HostDeps, sources: { path: string; dir?: boolean }[], o: Pick<HostOptions, "allowWsl"> = {}): Promise<void> {
  if (d.engine?.engine().managed) {
    // Windows: WSL missing needs one admin prompt, only with the person's say-so: the flag, or a yes at the terminal.
    const allowWsl = o.allowWsl ? async () => true : d.tty ? async () => /^y/i.test((await d.ask("This PC has no WSL, which a studio host needs. Install it now? Windows will ask once for permission. [y/N] ")).trim()) : undefined;
    return d.engine.start(sources, d.out, { create: true, ...(allowWsl ? { allowWsl } : {}) });
  }
  const first = await d.run("docker", ["info", "--format", "{{.ServerVersion}}"], { timeoutMs: 20_000 });
  if (first.ok) return;
  if (first.missing) {
    if (d.platform === "win32") throw new Error("Docker isn't installed: install Docker Desktop for Windows (https://www.docker.com/products/docker-desktop/; it uses WSL 2), then run ggd host up again");
    throw new Error(d.platform === "darwin" ? "Docker isn't installed: install Docker Desktop (https://www.docker.com/products/docker-desktop/) or OrbStack, or let GlassGames run its own free engine instead (ggd host up --engine colima), then run ggd host up again" : "Docker isn't installed: install Docker Engine (https://docs.docker.com/engine/install/), then run ggd host up again");
  }
  if (d.platform === "linux") throw new Error("Docker isn't running (or you can't use it). Start the engine: sudo systemctl enable --now docker; and let your user use it: sudo usermod -aG docker $USER (then log in again)");
  if (d.platform === "win32") {
    const exe = dockerDesktopExe(d.env);
    if (!(d.exists ?? fs.existsSync)(exe)) throw new Error(`Docker isn't running, and Docker Desktop isn't at ${exe}: start it by hand (or install Docker Desktop for Windows, https://www.docker.com/products/docker-desktop/), then run ggd host up again`);
    d.out("Docker Desktop isn't running: starting it...");
    (d.launch ?? launchDetached)(exe, []);
  } else {
    d.out("Docker Desktop isn't running: starting it (open -a Docker)...");
    must(await d.run("open", ["-a", "Docker"]), "couldn't start Docker Desktop");
  }
  const until = d.now() + d.wait.docker;
  let last = first;
  while (d.now() < until) {
    await d.sleep(d.wait.poll);
    last = await d.run("docker", ["info", "--format", "{{.ServerVersion}}"], { timeoutMs: 20_000 });
    if (last.ok) {
      d.out("Docker is up. Turn on \"Start Docker Desktop when you sign in\" (Docker Desktop > Settings > General), so the studio comes back after a restart.");
      return;
    }
  }
  // Docker Desktop shows its own problems (no WSL 2, virtualization off) in its window; what the CLI said is passed on as it is.
  const said = d.platform === "win32" && firstLine(last.err) ? ` Docker said: ${firstLine(last.err)}.` : "";
  throw new Error(`Docker Desktop didn't come up within ${Math.round(d.wait.docker / 1000)} seconds.${said} Open it by hand${d.platform === "win32" ? " and follow what it asks for (it needs WSL 2: wsl --install, then restart)" : ""}, then run ggd host up again`);
}

// ---------- the container's config ----------

/** Write the container's hub.json (0600, in place, since the container mounts it); whether it changed. */
function writeContainerConfig(dir: string, cfg: HubConfig, s: { people: HostState["people"]; devices?: HostState["devices"]; machines?: HostState["machines"]; tags?: string[]; hostname: string; platform: HostPlatform; port: number }): boolean {
  const config = containerConfig(cfg, s);
  parseConfig(config, "/"); // what the container's own loader will accept
  const text = `${JSON.stringify(config, null, 2)}\n`;
  const file = files(dir).hubJson;
  const same = fs.existsSync(file) && fs.readFileSync(file, "utf8") === text;
  if (!same) writePrivate(file, text);
  return !same;
}

const tagList = (v: string | undefined): string[] | undefined => (v === undefined ? undefined : v.split(",").map((t) => t.trim()).filter(Boolean));

// ---------- host up ----------

/**
 * `ggd host up`. The service (the bridge's supervisor) keeps the container and the engine up while the host is
 * `enabled`, so up switches it off first, under the state lock, and puts it back if anything fails before up takes over
 * the saving (after that, its own handling restores it). Otherwise the supervisor could start the engine's VM while up
 * restarts it for a new folder, or start the old container while the new image builds.
 */
export async function up(o: HostOptions, d: HostDeps): Promise<number> {
  const guard: { restore?: () => void } = {};
  try {
    return await upSteps(o, d, guard);
  } catch (e) {
    guard.restore?.();
    throw e;
  }
}

async function upSteps(o: HostOptions, d: HostDeps, guard: { restore?: () => void }): Promise<number> {
  if (!fs.existsSync(o.config)) throw new Error(`no hub.json at ${o.config}: ggd init writes one`);
  const cfg = loadConfig(o.config);
  if (!cfg.project) throw new Error("hub.json has no \"project\": the bridge has nothing to serve the shared studio");
  const game = gameOf(cfg);
  const dir = hostDir(d.env, d.home);
  ensureDir(dir);
  if (stateUnreadable(dir)) throw new Error(`${files(dir).state} can't be read: move it aside (it holds the studio's people and settings) and run ggd host up again, rather than start a second studio over it`);
  const prior = readState(dir);
  const PORT = bridgePort(d.env, dir);

  // The people: what the owner passes, else what was kept, else the owner's own hub.json, else ask.
  const people = { ...prior.people, ...(o.people ? parsePeople(o.people) : {}) };
  if (Object.keys(people).length === 0) Object.assign(people, cfg.people);
  if (Object.keys(people).length === 0 && d.tty) {
    const answer = await d.ask("Who may join the studio? Tailscale logins and roles, like name@github=owner,friend@github=dev (empty for nobody yet): ");
    if (answer) Object.assign(people, parsePeople(answer));
  }
  if (Object.keys(people).length === 0) d.out("Nobody is allowed in yet: ggd host people add LOGIN ROLE (roles: viewer, dev, owner).");
  const hostname = o.hostname ?? prior.hostname ?? cfg.hosting?.hostname ?? DEFAULT_HOSTNAME;
  const tags = tagList(o.tags) ?? prior.tags ?? cfg.hosting?.tags ?? [];
  // The tagged devices that count as a person: what the owner passes, else what was kept, else the owner's hub.json.
  const devices: Record<string, string> = { ...(prior.devices ?? {}), ...(o.devices ? parseDevices(o.devices) : {}) };
  if (Object.keys(devices).length === 0) Object.assign(devices, cfg.devices ?? {});
  for (const [tag, login] of Object.entries(devices)) {
    if (tags.some((t) => t.toLowerCase() === tag.toLowerCase())) throw new Error(`${tag} is the studio's own tag, not a person's device`);
    if (!Object.hasOwn(people, login)) d.out(`Devices tagged ${tag} are claimed for ${login}, who isn't among the people: they count for nobody.`);
  }

  // The engine: a new Mac host gets GlassGames' own Colima; one made before engines were recorded stays on Docker.
  const choice = d.engine?.choose(parseKind(o.engine));
  if (choice?.record.kind === "podman") d.out("Container engine: Podman, GlassGames' own (free and open source; it runs in WSL, and never touches your own Podman machines or Docker Desktop).");
  if (choice?.record.kind === "colima") d.out(`Container engine: Colima, GlassGames' own (free and open source; it never touches your docker context or your own Colima profiles).`);
  const tokenFile = path.join(cfg.dataDir, "bridge.token");
  const root = d.mirrorRoot;
  // Folders the engine's VM must share exist before it starts (it can't share what isn't there).
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(cfg.dataDir, { recursive: true, mode: 0o700 });
  const bindFiles = bindSources({ mirrorRoot: root, hubJson: files(dir).hubJson, tokenFile, authKeyFile: files(dir).authKey });
  if (prior.enabled) {
    withStateLock(dir, () => writeState(dir, { ...readState(dir), enabled: false }));
    guard.restore = () => withStateLock(dir, () => writeState(dir, { ...readState(dir), enabled: true }));
  }
  await ensureDocker(d, bindFiles, o);

  // The background service: the bridge, which also keeps this container up.
  const ensured = await d.service.ensure({ config: o.config, game: game.name });
  if (ensured === "installed") d.out("Installed the GlassGames service (the bridge).");
  const bridge = await waitFor(d, d.wait.service, async () => (await d.service.probe()).answers);
  if (!bridge) {
    const p = await d.service.probe();
    throw new Error(p.foreign ? `the bridge can't start: ${PORT_BUSY(p.where)}` : `the bridge isn't answering (${p.logs})`);
  }
  if (!(await waitFor(d, d.wait.service, async () => fs.existsSync(tokenFile)))) throw new Error(`the bridge hasn't made its token (${tokenFile})`);

  // The image: built from the Dockerfile's context (the source tree, or the one inside a packaged ggd); a prebuilt one
  // is pulled only once it is published.
  const pull = d.packaged && PREBUILT_PUBLISHED;
  const image = pull ? `${PREBUILT_IMAGE}:${d.version}` : `glassgames:${d.version}`;
  if (pull) must(await d.run("docker", ["pull", image], { inherit: true }), "docker pull");
  else {
    d.out("Building the studio's image (the first build takes a few minutes)...");
    must(await d.run("docker", buildArgs({ image, context: d.context.dir(), contextHash: d.context.hash(), platform: d.platform, uid: d.uid, ...(cfg.hosting ? { hosting: cfg.hosting } : {}) }), { inherit: true }), "docker build");
  }
  const imageId = bareId((await d.run("docker", ["image", "inspect", "--format", "{{.Id}}", image])).out);

  // The config, and the auth key if the owner gave one (never printed; mounted as a file only root in the container sees).
  // The service may have let someone in while Docker and the build ran: they stay.
  Object.assign(people, withFresh(dir, prior, { enabled: false, people }).people);
  const configChanged = writeContainerConfig(dir, cfg, { people, devices, ...(prior.machines ? { machines: prior.machines } : {}), tags, hostname, platform: d.platform, port: PORT });
  if (o.authKeyFile) {
    const key = fs.readFileSync(path.resolve(o.authKeyFile));
    if (key.toString("utf8").trim().length === 0) throw new Error("the auth key file is empty");
    writePrivate(files(dir).authKey, key);
  }
  const settings: RunSettings = {
    image, platform: d.platform, hostname, tags, port: PORT, mirrorRoot: root, mirrorNames: mirrorGames(cfg).map((m) => m.game.name), hubJson: files(dir).hubJson, tokenFile,
    ...(fs.existsSync(files(dir).authKey) ? { authKeyFile: files(dir).authKey } : {}),
    ...(d.platform === "linux" ? { socketDir: path.dirname(linuxSocket(d.home, d.env)) } : {}),
  };

  // Every folder the container binds is really there inside the engine: a Mac engine's VM shows a folder it wasn't
  // given as an empty one, with no error, and the studio would run on an empty mirror or no config.
  const unseen = await d.engine?.missingInside([root, files(dir).hubJson, tokenFile, ...(settings.authKeyFile ? [settings.authKeyFile] : [])]);
  if (unseen?.length) throw new Error(`the engine can't see ${unseen.join(", ")}: the studio would find them empty, so it isn't started. ggd host up shares the folder by restarting the engine; if this stays, move the file under your home folder`);
  const engineRecord = d.engine ? await engineToKeep(d, d.engine.record(), bindFiles) : undefined;
  if (engineRecord) d.engine!.adopt(engineRecord);

  // The container: made when missing or when its image or settings changed; the volumes stay. The service must not
  // make one meanwhile, so it is switched off while this does.
  const next: HostState = { enabled: false, people, ...(engineRecord ? { engine: engineRecord } : {}), ...(Object.keys(devices).length ? { devices } : {}), ...(o.hostname ? { hostname: o.hostname } : prior.hostname ? { hostname: prior.hostname } : {}), ...(o.tags !== undefined ? { tags } : prior.tags ? { tags: prior.tags } : {}), run: settings };
  // Read again at each write: the service may have accepted an invite meanwhile (people, pending invites).
  const given = new Set(Object.keys(o.people ? parsePeople(o.people) : {}));
  const save = (n: HostState) => withStateLock(dir, () => writeState(dir, withFresh(dir, prior, n, given)));
  save(next);
  guard.restore = undefined; // from here on, the failure handling below puts `enabled` back
  try {
    await makeItRun(d, settings, configChanged, imageId);
  } catch (e) {
    // A failed step leaves the service as it was: a studio that was up stays looked after.
    save({ ...next, enabled: prior.enabled });
    throw e;
  }
  save({ ...next, enabled: true });

  if (tags.length && !settings.authKeyFile) d.out(`The machine asks for ${tags.join(", ")}: your tailnet policy must let you own it (tagOwners, below) or the sign-in is refused.`);
  await signIn(d, o);
  return await printStatus(d, o, dir, o.policyDone ? [] : policy(people, devices, hostname, tags));
}

/**
 * The engine record to keep in the host state. GlassGames' own engine: its profile, folders and the folders it shares.
 * The person's Docker: the engine they steer docker to now, so the service (which has none of their shell's variables)
 * looks at the same one and never at a different engine, where it would make a second studio with empty volumes. That is
 * DOCKER_CONTEXT if the shell sets it, else a `unix://` DOCKER_HOST (a remote or tcp one is refused: its daemon can't see
 * this computer's folders, which the container binds), else the docker context current now (a later `docker context use`
 * then doesn't move the studio).
 */
async function engineToKeep(d: HostDeps, r: EngineRecord, sources: { path: string; dir?: boolean }[]): Promise<EngineRecord> {
  if (r.kind === "podman") return r;
  if (r.kind === "colima") {
    const mounts = d.engine!.mountsFor(sources);
    return { ...r, ...(mounts.length ? { mounts } : {}) };
  }
  if (r.context || r.host) return r;
  const ctxName = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/;
  if (d.env.DOCKER_CONTEXT) {
    if (!ctxName.test(d.env.DOCKER_CONTEXT)) throw new Error(`DOCKER_CONTEXT=${d.env.DOCKER_CONTEXT.slice(0, 40)} isn't a docker context name`);
    return { ...r, context: d.env.DOCKER_CONTEXT };
  }
  if (d.env.DOCKER_HOST) {
    if (!validSocketHost(d.env.DOCKER_HOST)) throw new Error(`DOCKER_HOST=${d.env.DOCKER_HOST.slice(0, 60)} isn't a local socket (unix:///path): the studio's container binds folders of this computer, which another machine's docker can't see. Unset it, or point it at a local socket`);
    return { ...r, host: d.env.DOCKER_HOST };
  }
  const ctx = (await d.run("docker", ["context", "show"], { timeoutMs: 20_000 })).out.trim();
  return ctx && ctx !== "default" && ctxName.test(ctx) ? { ...r, context: ctx } : r;
}

/** Make the container run with these settings: made when missing or stale, started when stopped, restarted for a new config. */
async function makeItRun(d: HostDeps, settings: RunSettings, configChanged: boolean, imageId: string): Promise<void> {
  const now = await inspect(d);
  const stale = now.state !== "missing" && (now.key !== runKey(settings) || (imageId !== "" && bareId(now.imageId ?? "") !== imageId));
  if (now.state === "missing" || stale) {
    if (stale) {
      d.out(`Recreating ${CONTAINER} (its image or settings changed; the volumes stay)...`);
      await d.run("docker", ["stop", CONTAINER], { timeoutMs: 60_000 });
      must(await d.run("docker", ["rm", CONTAINER]), "docker rm");
    } else d.out(`Starting ${CONTAINER}...`);
    must(await d.run("docker", runArgs(settings), { timeoutMs: 120_000 }), "docker run");
  } else if (now.state === "stopped") {
    d.out(`Starting ${CONTAINER}...`);
    must(await d.run("docker", ["start", CONTAINER]), "docker start");
  } else if (configChanged) {
    d.out("The config changed: restarting the container (this ends every session in the studio).");
    must(await d.run("docker", ["restart", CONTAINER], { timeoutMs: 60_000 }), "docker restart");
  }
}

async function waitFor(d: HostDeps, ms: number, ok: () => Promise<boolean>): Promise<boolean> {
  const until = d.now() + ms;
  for (;;) {
    if (await ok()) return true;
    if (d.now() >= until) return false;
    await d.sleep(d.wait.poll);
  }
}

/** Until the machine is online on the tailnet: show the sign-in link `tailscale up` makes, and open it if a person is here. */
async function signIn(d: HostDeps, o: HostOptions): Promise<void> {
  const until = d.now() + d.wait.login;
  let shown: string | undefined;
  for (;;) {
    const ts = parseTailscale((await d.run("docker", ["exec", CONTAINER, "tailscale", "status", "--json"], { timeoutMs: 20_000 })).out);
    if (ts?.online) return;
    let url = ts?.authUrl;
    if (!url && ts?.loginNeeded) {
      const log = await d.run("docker", ["logs", "--tail", "200", CONTAINER], { timeoutMs: 20_000 });
      url = loginUrl(`${log.out}\n${log.err}`);
    }
    if (url && url !== shown) {
      shown = url;
      d.out(`Sign the studio's machine in to your tailnet: ${url}`);
      if (d.tty && !o.noOpen) await d.run(...openCommand(d.platform, url, d.env));
    }
    if (d.now() >= until) {
      d.out(`Still waiting for the sign-in after ${Math.round(d.wait.login / 1000)} seconds: ggd host up carries on from here (or ggd host status).`);
      return;
    }
    await d.sleep(d.wait.poll);
  }
}

/** A tagged studio's tailnet policy lines; an untagged one (the default) needs none, so there are none to show. */
const policy = (people: HostState["people"], devices: HostState["devices"], hostname: string, tags: string[]): string[] => (tags.length ? policyLines({ hostname, tags, sources: policySources(people, devices) }) : []);

// ---------- host status ----------

async function gather(d: HostDeps, dir: string): Promise<StatusReport> {
  const state = readState(dir);
  const docker = await dockerUp(d);
  const container = docker ? await inspect(d) : ({ state: "missing" } as Inspected);
  let tailscale: TailscaleView | undefined;
  if (container.state === "running") tailscale = parseTailscale((await d.run("docker", ["exec", CONTAINER, "tailscale", "status", "--json"], { timeoutMs: 20_000 })).out);
  const hostTailnet = tailscale?.tailnet ? await thisTailnet(d) : undefined;
  const sv = await d.service.probe();
  const mirror = readMirror(dir);
  let contextHash: string | undefined;
  let contextMissing = false;
  try {
    contextHash = d.context.hash();
  } catch {
    contextMissing = true;
  }
  let latest: string | undefined;
  try {
    const f = cachedAvailability({ dirs: dirsFor(d.platform, d.home, d.env), current: d.version });
    if (f.available) latest = f.latest?.version;
  } catch {
    // The cache is a nicety.
  }
  return buildStatus({ ggd: { version: d.version, ...(latest ? { latest } : {}) }, ...(contextHash ? { contextHash } : {}), ...(contextMissing ? { contextMissing } : {}), service: sv, docker: { up: docker, ...(d.engine ? { engine: d.engine.engine().label } : {}) }, container, ...(tailscale ? { tailscale } : {}), ...(hostTailnet ? { hostTailnet } : {}), ...(mirror ? { mirror } : {}), people: Object.keys(state.people).length, enabled: state.enabled, now: d.now() });
}

async function printStatus(d: HostDeps, o: HostOptions, dir: string, extra: string[] = []): Promise<number> {
  const report = await gather(d, dir);
  if (o.json) {
    const pending = readState(dir).invites ?? [];
    d.out(JSON.stringify(pending.length ? { ...report.json, invites: pending } : report.json, null, 2));
    return report.ok ? 0 : 1;
  }
  d.out("");
  const pending = readState(dir).invites ?? [];
  const lines = pending.length ? [...report.lines.slice(0, -1), `invites      ${pending.length} pending (ggd host invite list)`, ...report.lines.slice(-1)] : report.lines;
  for (const l of lines) d.out(l);
  if (extra.length) {
    d.out("");
    for (const l of extra) d.out(l);
  }
  return report.ok ? 0 : 1;
}

export async function status(o: HostOptions, d: HostDeps): Promise<number> {
  const dir = hostDir(d.env, d.home);
  const prior = readState(dir);
  // Pending invites are looked at here, so an accepted one is let in the next time the host looks.
  if (prior.invites?.length && prior.apiKeyFile) await checkNow(d, o, dir);
  // People let in by an invite since the policy lines were last shown: show them once.
  const s = readState(dir);
  let extra: string[] = [];
  if (s.policyDue && !o.json) {
    extra = policy(s.people, s.devices, s.run?.hostname ?? s.hostname ?? DEFAULT_HOSTNAME, s.run?.tags ?? s.tags ?? []);
    withStateLock(dir, () => writeState(dir, { ...readState(dir), policyDue: false }));
  }
  return printStatus(d, { ...o }, dir, extra);
}

// ---------- down, logs, remove ----------

async function stopContainer(d: HostDeps): Promise<"stopped" | "not running" | "no docker"> {
  if (!(await dockerUp(d))) return "no docker";
  if ((await inspect(d)).state !== "running") return "not running";
  must(await d.run("docker", ["stop", CONTAINER], { timeoutMs: 60_000 }), "docker stop");
  return "stopped";
}

export async function down(_o: HostOptions, d: HostDeps): Promise<number> {
  const dir = hostDir(d.env, d.home);
  const s = readState(dir);
  // First, so the service doesn't start it again.
  if (s.enabled) withStateLock(dir, () => writeState(dir, { ...readState(dir), enabled: false }));
  const r = await stopContainer(d);
  d.out(r === "stopped" ? `Stopped ${CONTAINER}.` : r === "not running" ? `${CONTAINER} wasn't running.` : "Docker isn't reachable, so the container is as it was; the service will no longer start it.");
  d.out("Its data, its Tailscale sign-in and the GlassGames service stay. ggd host up starts it again.");
  // GlassGames' own engine holds 4 to 6 GiB while it runs: ended with the studio (the supervisor does nothing while the host is off).
  if (r !== "no docker") await d.engine?.stop(d.out);
  return 0;
}

export async function logs(o: HostOptions, d: HostDeps): Promise<number> {
  const r = await d.run("docker", ["logs", ...(o.follow ? ["--follow"] : []), "--tail", "500", CONTAINER], { inherit: true });
  return r.ok ? 0 : 1;
}

export async function remove(o: HostOptions, d: HostDeps): Promise<number> {
  const dir = hostDir(d.env, d.home);
  // A damaged state is not "no host": it may hold a studio's people and its engine's name. Say so, remove nothing.
  if (stateUnreadable(dir)) {
    d.out(`${files(dir).state} can't be read, so ggd can't tell which studio or engine is here: move it aside (or fix it) and run this again.`);
    return 1;
  }
  const before = readState(dir);
  // Nothing recorded: no engine to start (a Mac would boot a VM, after downloading its programs, to remove nothing).
  if (d.engine && !before.run && !before.engine) {
    d.out("No studio is recorded on this computer (ggd host up hasn't made one here), so there is nothing to remove.");
    return 0;
  }
  const managed = d.engine?.engine().managed === true;
  // GlassGames' own engine is started to remove what is in it, if there is one to start (Podman: its program and its
  // machine exist). Whatever goes wrong starting it must not stop the removal: a machine that can't start is exactly
  // the one `--purge` has to be able to delete. The person's own Docker is theirs to start.
  if (managed && !(await dockerUp(d)) && (await d.engine!.present())) {
    try {
      await d.engine!.start(before.run ? bindSources(before.run) : [], d.out);
    } catch (e) {
      d.out(`The studio's engine didn't start (${firstLine((e as Error).message)}): removing what can be removed without it.`);
    }
  }
  const up = await dockerUp(d);
  if (!up && !managed) {
    d.out("Docker isn't reachable, so the container can't be removed: start Docker and run this again.");
    return 1;
  }
  if (before.enabled) withStateLock(dir, () => writeState(dir, { ...readState(dir), enabled: false }));
  if (up) {
    if ((await inspect(d)).state !== "missing") {
      await d.run("docker", ["stop", CONTAINER], { timeoutMs: 60_000 });
      must(await d.run("docker", ["rm", CONTAINER]), "docker rm");
      d.out(`Removed ${CONTAINER}.`);
    }
    if (o.purge) {
      for (const v of [DATA_VOLUME, TAILSCALE_VOLUME]) {
        const r = await d.run("docker", ["volume", "rm", v]);
        if (r.ok) d.out(`Removed the volume ${v}.`);
      }
    }
  } else d.out(`The studio's engine isn't running, so ${CONTAINER} wasn't touched${o.purge ? " (the engine and its data are deleted below)" : ""}.`);
  if (o.purge) await d.engine?.destroy(d.out);
  else {
    d.out(`The volumes ${DATA_VOLUME} and ${TAILSCALE_VOLUME} stay (the studio's data and its Tailscale sign-in): --purge removes them too.`);
    await d.engine?.stop(d.out);
  }
  // Only a folder that is a host state: its state file is there.
  if (path.basename(dir) === "host" && fs.existsSync(files(dir).state)) {
    fs.rmSync(dir, { recursive: true, force: true });
    d.out("Removed the host state (people, config, any auth key).");
  }
  d.out("The GlassGames service (the bridge) stays: your own studio uses it. ggd bridge uninstall removes it.");
  return 0;
}

// ---------- host people ----------

export async function people(sub: string, pos: string[], o: HostOptions, d: HostDeps): Promise<number> {
  const dir = hostDir(d.env, d.home);
  ensureDir(dir);
  if (sub !== "list") {
    // Changed with the state locked, so a knock recorded meanwhile can't bring back what this removes.
    let s: HostState = { enabled: false, people: {} };
    withStateLock(dir, () => {
      s = readState(dir);
      changePeople(sub, pos, s, d);
      writeState(dir, s);
    });
    if (!o.json) return applyPeople(d, o, dir, s, sub === "add");
    await applyPeople({ ...d, out: () => undefined }, o, dir, s, false);
    d.out(JSON.stringify({ people: s.people }));
    return 0;
  }
  const s = readState(dir);
  if (sub === "list") {
    if (o.json) return d.out(JSON.stringify({ people: s.people, devices: s.devices ?? {}, machines: s.machines ?? {} })), 0;
    const all = Object.entries(s.people);
    const tagsOf = (l: string): string => Object.entries(s.devices ?? {}).filter(([, x]) => x === l).map(([tag]) => tag).join(",");
    d.out(all.length ? all.map(([l, r]) => `${l}\t${r}${tagsOf(l) ? `\ton devices ${tagsOf(l)}` : ""}`).join("\n") : "Nobody yet: ggd host people add LOGIN ROLE");
    return 0;
  }
  return 0;
}

/** `people add LOGIN ROLE` or `people remove LOGIN`, on a state read under the lock. */
function changePeople(sub: string, pos: string[], s: HostState, d: HostDeps): void {
  if (sub === "add") {
    const [login, role] = pos;
    if (!login || !role) throw new Error("ggd host people add LOGIN ROLE (roles: viewer, dev, owner)");
    s.people[validLogin(login)] = validRole(role);
    d.out(`${validLogin(login)} may join as ${role}.`);
  } else if (sub === "remove") {
    // A person's login, or machine:NAME for a machine let in by itself.
    const login = /^machine:[a-z0-9][a-z0-9._-]{0,80}$/i.test(pos[0] ?? "") ? pos[0]!.toLowerCase() : validLogin(pos[0]);
    if (!Object.hasOwn(s.people, login)) throw new Error(`${login} isn't in the list (ggd host people list)`);
    delete s.people[login];
    // Their devices go with them: a claim for nobody would come back to life if the login were added again.
    for (const [tag, l] of Object.entries(s.devices ?? {})) if (l === login) delete s.devices![tag];
    if (s.devices && Object.keys(s.devices).length === 0) delete s.devices;
    // A machine let in by itself goes too (its key is machine:NAME).
    for (const [node, l] of Object.entries(s.machines ?? {})) if (l === login) delete s.machines![node];
    if (s.machines && Object.keys(s.machines).length === 0) delete s.machines;
    d.out(`${login} may no longer join.`);
  } else throw new Error("ggd host people add LOGIN ROLE | remove LOGIN | list");
}

// ---------- host devices ----------

/** Tagged devices that count as a person: for a tailnet that tags its people's devices (they then have no login). */
export async function devices(sub: string, pos: string[], o: HostOptions, d: HostDeps): Promise<number> {
  const usage = "ggd host devices add TAG LOGIN | remove TAG | list";
  const dir = hostDir(d.env, d.home);
  ensureDir(dir);
  const s = readState(dir);
  const claims: Record<string, string> = { ...(s.devices ?? {}) };
  if (sub === "list") {
    const all = Object.entries(claims);
    d.out(all.length ? all.map(([tag, l]) => `${tag}\t${l}`).join("\n") : `None: every person joins from an untagged device signed in as them (${usage})`);
    return 0;
  }
  if (sub === "add") {
    if (!pos[0] || !pos[1]) throw new Error(usage);
    const tag = validTag(pos[0]);
    const login = validLogin(pos[1]);
    if (!Object.hasOwn(s.people, login)) throw new Error(`${login} isn't among the people: ggd host people add ${login} ROLE first`);
    if ([...(s.run?.tags ?? s.tags ?? []), ...ownTagsIn(o.config)].some((t) => t.toLowerCase() === tag)) throw new Error(`${tag} is the studio's own tag, not a person's device`);
    claims[tag] = login;
    d.out(`Devices tagged ${tag} count as ${login}, who is now known only on the devices claimed for them.`);
  } else if (sub === "remove") {
    const tag = validTag(pos[0]);
    if (!Object.hasOwn(claims, tag)) throw new Error(`${tag} isn't claimed (ggd host devices list)`);
    delete claims[tag];
    d.out(`Devices tagged ${tag} no longer count as anyone.`);
  } else throw new Error(usage);
  const saved = withStateLock(dir, () => {
    const now = readState(dir);
    if (Object.keys(claims).length) now.devices = claims;
    else delete now.devices;
    writeState(dir, now);
    return now;
  });
  return applyPeople(d, o, dir, saved, sub === "add");
}

/** hub.json's hosting.tags, if it has any and loads. */
function ownTagsIn(config: string): string[] {
  try {
    return loadConfig(config).hosting?.tags ?? [];
  } catch {
    return [];
  }
}

/** Write the container's config from the state, and restart the container if it changed and is running. */
export async function applyPeople(d: Pick<HostDeps, "run" | "out">, o: Pick<HostOptions, "config">, dir: string, _given: HostState, showPolicy: boolean): Promise<number> {
  // The state as it is now, never the caller's copy: a copy applied late could bring back someone removed meanwhile
  // (found in review). The config is written with the state locked; the copy into the studio takes whatever is newest.
  const s = withStateLock(dir, () => readState(dir));
  if (!s.run) {
    d.out("Saved. ggd host up starts the studio with them.");
    return 0;
  }
  // The container copies its config when it starts; the door reads that copy for each new session, so copying it again
  // applies a change without ending anyone's session. A studio session keeps its role until it ends.
  const cfg = loadConfig(o.config);
  const hostname = s.run.hostname;
  const run = s.run;
  const changed = withStateLock(dir, () => {
    const f = readState(dir);
    return writeContainerConfig(dir, cfg, { people: f.people, ...(f.devices ? { devices: f.devices } : {}), ...(f.machines ? { machines: f.machines } : {}), tags: run.tags, hostname, platform: run.platform, port: run.port });
  });
  if (changed && (await dockerUp(d)) && (await inspect(d)).state === "running") {
    const live = await d.run("docker", ["exec", CONTAINER, "install", "-o", "root", "-g", "studio", "-m", "440", "/root/secrets/hub.json", "/run/hub/hub.json"], { timeoutMs: 30_000 });
    if (live.ok) d.out("Applied to the running studio (nobody's session ended).");
    else {
      must(await d.run("docker", ["restart", CONTAINER], { timeoutMs: 60_000 }), "docker restart");
      d.out("Restarted the container to apply it (this ended every session in the studio).");
    }
  } else d.out("Applied.");
  if (showPolicy) {
    d.out("");
    for (const l of policy(s.people, s.devices, hostname, s.run.tags)) d.out(l);
  }
  return 0;
}

// ---------- host invite ----------

/** Look at the pending invites now: an accepted one is added with its role and applied (the way `people add` applies it). */
async function checkNow(d: HostDeps, o: HostOptions, dir: string): Promise<void> {
  try {
    await checkInvites({
      dir, fetch: d.fetch, now: d.now, log: d.out,
      apply: async (s) => {
        await applyPeople(d, o, dir, s, true); // which shows the policy lines
        withStateLock(dir, () => {
          const { policyDue: _shown, ...rest } = readState(dir);
          writeState(dir, rest);
        });
      },
    });
  } catch (e) {
    d.out(`invites: couldn't check: ${firstLine((e as Error).message)}`);
  }
}

/** The studio's node ID, from its own Tailscale, or a plain reason it can't be had. */
async function studioNodeId(d: HostDeps): Promise<string> {
  if (!(await dockerUp(d))) throw new Error("Docker isn't reachable, so the studio can't be asked: start Docker, then run this again");
  if ((await inspect(d)).state !== "running") throw new Error("the studio isn't running: ggd host up starts it, then run this again");
  const ts = parseTailscale((await d.run("docker", ["exec", CONTAINER, "tailscale", "status", "--json"], { timeoutMs: 20_000 })).out);
  if (!ts?.online) throw new Error("the studio's Tailscale isn't signed in yet: ggd host up shows the sign-in link, then run this again");
  if (!ts.selfId) throw new Error("the studio's Tailscale didn't give its node ID (tailscale status --json has no Self.ID)");
  return ts.selfId;
}

/** `ggd host invite ROLE [--email A] [--github U]`, `invite list`, `invite revoke ID`. */
export async function invite(pos: string[], o: HostOptions, d: HostDeps): Promise<number> {
  const usage = "ggd host invite [ROLE] [--hours N] [--github GHUSER] [--tailscale-api-key-file PATH] | list | revoke ID (--link: the older Tailscale link, with --email)";
  const dir = hostDir(d.env, d.home);
  ensureDir(dir);
  const [first, second] = pos;
  if (first === "list") {
    if (readState(dir).apiKeyFile) await checkNow(d, o, dir);
    const s = readState(dir);
    const nowS = Math.floor(d.now() / 1000);
    const codes = (s.codes ?? []).filter((c) => c.expires > nowS && !c.used);
    if (o.json) {
      d.out(JSON.stringify({ invites: [...codes.map((c) => ({ id: c.id, role: c.role, created: c.created, expires: c.expires, used: false })), ...(s.invites ?? []).map((i) => ({ id: i.id, role: i.role, created: Math.floor(Date.parse(i.created) / 1000) || 0, link: true }))] }));
      return 0;
    }
    const lines = [...codes.map((c) => `${c.id}\t${c.role}\tcode, good for ${Math.max(1, Math.round((c.expires - nowS) / 3600))} more hours`), ...(s.invites ?? []).map(describeInvite)];
    d.out(lines.length ? lines.join("\n") : "No invites waiting: ggd host invite makes a code");
    return 0;
  }
  const s = readState(dir);
  if (first === "revoke" && second && (s.codes ?? []).some((c) => c.id === second.toUpperCase())) {
    const c = s.codes!.find((x) => x.id === second.toUpperCase())!;
    await inviteBox(d).revoke(c.id, c.revokeToken).catch((e: Error) => d.out(`glassgames.dev: ${e.message} Its token is dropped here all the same, so the code lets nobody in.`));
    withStateLock(dir, () => {
      const now = readState(dir);
      writeState(dir, { ...now, codes: (now.codes ?? []).filter((x) => x.id !== c.id), requests: (now.requests ?? []).filter((r) => r.invite !== c.id || r.status !== "waiting") });
    });
    say(d, o, { revoked: c.id }, [`Revoked code ${c.id}: it lets nobody knock now.`]);
    return 0;
  }
  if (first === "revoke") {
    if (!second) throw new Error(usage);
    validInviteId(second);
    const k = keyFor(s, o.tailscaleApiKeyFile, path.resolve);
    await revokeDeviceInvite({ fetch: d.fetch, key: k.key }, second);
    dropInvite(dir, second);
    d.out(`Revoked invite ${second}.`);
    return 0;
  }

  // A code unless the host asks for the older link (which adds whoever accepts it).
  if (!o.link) return inviteCode(first, o, d);
  // Running this is the person's explicit consent to create the share invite.
  const role = validRole(first);
  if (role === "owner") d.out("Warning: an owner can do everything in the studio, and whoever opens this link becomes one. Unless you really mean it, use dev: ggd host invite dev");
  const email = o.email === undefined ? undefined : validEmail(o.email);
  if (o.github !== undefined && !GH_USER.test(o.github)) throw new Error("--github is a GitHub username");
  const cfg = loadConfig(o.config);
  const ghRepo = githubRepoFor(cfg, o.game, o.github);
  const k = keyFor(s, o.tailscaleApiKeyFile, path.resolve);
  if (k.warn) d.out(`Warning: ${k.warn}`);
  const nodeId = await studioNodeId(d);
  const made = await createDeviceInvite({ fetch: d.fetch, key: k.key }, nodeId, email);
  const hostname = s.run?.hostname ?? s.hostname ?? cfg.hosting?.hostname ?? DEFAULT_HOSTNAME;
  // Recorded first: a failing GitHub invite below must not lose the Tailscale one.
  recordInvite(dir, { id: made.id, device: nodeId, role, ...(email ? { email } : {}), ...(o.github ? { github: o.github } : {}), created: new Date(d.now()).toISOString() }, k.file);
  d.out(`Made a single-use Tailscale invite for the studio's machine (${role}${email ? `, emailed to ${email}` : ""}). Whoever accepts it is added as a ${role} the next time ggd host looks (status, invite list, or the service within a few minutes).`);
  d.out("Accepting it restarts the container, which ends every session in the studio.");
  d.out("Anyone who holds the link can accept it and gets this role, so send it only to the person it is for.");
  if (o.github) d.out((await githubAccess(d, ghRepo, o.github, role)).note ?? "");
  const shared = (() => {
    try {
      const g = gameOf(cfg);
      return g.shared ? g.name : undefined;
    } catch {
      return undefined;
    }
  })();
  const lines = joinLines({ hostname, ...(cfg.github ? { repo: cfg.github } : shared ? { shared } : {}), invite: made.url });
  d.out("");
  d.out("Send them this line:");
  d.out(`  ${lines.unix}`);
  d.out("On Windows:");
  d.out(`  ${lines.windows}`);
  // A new person may need the policy's rules (the lines are shown again, with their login, when they accept).
  d.out("");
  for (const l of policy(s.people, s.devices, hostname, s.run?.tags ?? s.tags ?? [])) d.out(l);
  return 0;
}

// ---------- invite codes and join requests (src/host_join.ts) ----------

const DAY = 86_400;
const WEEK = 7 * DAY;
const inviteBox = (d: HostDeps): InviteApi => (d.invites ?? inviteApi(d.fetch));
/** Print a value as JSON (--json), or the lines. */
const say = (d: HostDeps, o: HostOptions, json: unknown, lines: string[]) => (o.json ? d.out(JSON.stringify(json)) : lines.forEach((l) => d.out(l)));
const ago = (now: number, at: number): string => {
  const m = Math.max(0, Math.round((now - at) / 60));
  return m < 1 ? "just now" : m < 60 ? `${m} min ago` : `${Math.round(m / 60)} h ago`;
};
const who = (r: JoinRequest): string => (r.kind === "person" ? `${r.login}${r.name && r.name !== r.login ? ` (${r.name})` : ""} on ${r.machine}` : `the machine ${r.machine} (${(r.tags ?? []).join(", ")})`);

/**
 * `ggd host invite [ROLE]`: a code for one person or machine. It lets them knock and nothing more: they come in when the
 * host approves their request. The code itself isn't kept here, only its id and a hash of its join token.
 */
async function inviteCode(roleArg: string | undefined, o: HostOptions, d: HostDeps): Promise<number> {
  const role = validRole(roleArg ?? "dev");
  const dir = hostDir(d.env, d.home);
  ensureDir(dir);
  const s = readState(dir);
  const cfg = loadConfig(o.config);
  if (!(await dockerUp(d))) throw new Error("Docker isn't reachable, so the studio can't be asked: start Docker, then run this again");
  if ((await inspect(d)).state !== "running") throw new Error("the studio isn't running: ggd host up starts it, then run this again");
  const ts = parseTailscale((await d.run("docker", ["exec", CONTAINER, "tailscale", "status", "--json"], { timeoutMs: 20_000 })).out);
  if (!ts?.online) throw new Error("the studio's Tailscale isn't signed in yet: ggd host up shows the sign-in link, then run this again");
  const hostname = s.run?.hostname ?? s.hostname ?? cfg.hosting?.hostname ?? DEFAULT_HOSTNAME;
  const tailnet = ts.dnsName?.split(".").slice(1).join(".") || undefined;
  if (o.github !== undefined && !GH_USER.test(o.github)) throw new Error("--github is a GitHub username");
  const ghRepo = githubRepoFor(cfg, o.game, o.github);
  const hours = o.hours === undefined ? 24 : o.hours;
  if (!Number.isFinite(hours) || hours <= 0) throw new Error("--hours is a number of hours, up to 168 (a week)");
  const ttl = Math.min(WEEK, Math.max(300, Math.round(hours * 3600)));
  // A share link for someone on another tailnet, when the host keeps a Tailscale API key. It lets them reach the door,
  // which still asks the host: it is not kept as a pending invite, whose acceptance would let them in on its own.
  let share: string | undefined;
  if (o.tailscaleApiKeyFile || s.apiKeyFile) {
    const k = keyFor(s, o.tailscaleApiKeyFile, path.resolve);
    if (!ts.selfId) throw new Error("the studio's Tailscale didn't give its node ID (tailscale status --json has no Self.ID)");
    share = (await createDeviceInvite({ fetch: d.fetch, key: k.key }, ts.selfId)).url;
  }
  const repo = cfg.github ?? (() => {
    try {
      const g = gameOf(cfg);
      return g.shared ? `studio:${g.name}` : undefined;
    } catch {
      return undefined;
    }
  })();
  const box = inviteBox(d);
  const nowS = Math.floor(d.now() / 1000);
  for (let attempt = 0; ; attempt++) {
    const code = newCode();
    const id = codeId(code);
    const token = newToken();
    const rv = newRevoke();
    const sealed = sealInvite(code, { v: 1, studio: hostname, token, role, ...(tailnet ? { tailnet } : {}), ...(repo ? { repo } : {}), ...(share ? { share } : {}), ...(cfg.project?.name ? { game: cfg.project.name } : {}) });
    let expires: number;
    try {
      ({ expires } = await box.put(id, sealed, rv.hash, ttl));
    } catch (e) {
      if ((e as { status?: number }).status === 409 && attempt < 2) continue; // that id is someone else's: another code
      throw e;
    }
    withStateLock(dir, () => {
      const fresh = readState(dir);
      writeState(dir, { ...fresh, codes: [...(fresh.codes ?? []).filter((c) => c.expires > nowS || c.used), { id, role, tokenHash: hashToken(token), revokeToken: rv.token, created: nowS, expires }] });
    });
    const shown = formatCode(code);
    const line = `ggd join ${shown}`;
    const prompt = `Join my GlassGames studio: follow https://glassgames.dev/ggd-agents-join with invite code ${shown}`;
    const notes: string[] = [];
    const gh = await githubAccess(d, ghRepo, o.github, role);
    if (gh.note) notes.push(gh.note);
    if (!share) notes.push("The code works for someone on your tailnet. For someone on another one, make it with --tailscale-api-key-file KEYFILE, so it carries a link that lets them reach the studio.");
    const hrs = Math.round((expires - nowS) / 3600);
    say(d, o, { invite: { id, code: shown, role, expires, line, prompt, share: Boolean(share), ...(gh.sent ? { github: gh.sent } : {}), ...(o.github && !gh.sent && gh.note ? { githubNote: gh.note } : {}) } }, [
      `Invite code: ${shown}`,
      `  for one ${role}, good for ${hrs} hour${hrs === 1 ? "" : "s"}. It lets them ask to join; you approve them.`,
      "",
      `They run: ${line}`,
      "Or they paste this into their coding agent:",
      `  ${prompt}`,
      "",
      "When they knock: ggd host requests, then ggd host approve ID (or ask your coding agent, or ggd manage).",
      ...(notes.length ? ["", ...notes] : []),
    ]);
    return 0;
  }
}

/**
 * The GitHub half of letting someone in: a collaborator invite to the game's repo, with the permission the role earns
 * (push for a dev, pull for a viewer). Only ever called for a person the host named (--github USER): the host's command,
 * the Studio Manager's confirmed button, or an agent acting on what the person said. Never part of setup.
 */
async function githubAccess(d: HostDeps, repo: string | undefined, user: string | undefined, role: Role): Promise<{ note?: string; sent?: { user: string; repo: string; permission: string } }> {
  if (!user) return {};
  const permission = githubPermission(role);
  if (!permission) return { note: `${user}: an owner has the repo already, so no GitHub invite.` };
  if (!repo) return { note: "hub.json has no \"github\" (the game isn't on GitHub): the repo invite wasn't sent." };
  const r = await inviteCollaborator(d.run, d.env.GH_BIN ?? "gh", repo, user, permission);
  if (r.ok && r.kept) return { note: `${user} already has ${r.kept} access to ${repo} on GitHub, as much as ${permission} gives: nothing changed (access is never lowered).` };
  return r.ok
    ? { note: `Invited ${user} to ${repo} on GitHub (${permission}): GitHub emails them.`, sent: { user, repo, permission } }
    : { note: `GitHub refused the repo invite for ${user} (${firstLine(r.err) || "failed"}): send it yourself.` };
}

/**
 * The repo `--github` invites to: the game named by `--game` (the first game by default, which is hub.json's own github).
 * A game that isn't on GitHub refuses, before anything is made or sent. Undefined when no GitHub user was asked for.
 */
export function githubRepoFor(cfg: HubConfig, game: string | undefined, user: string | undefined): string | undefined {
  if (!user) return undefined;
  const g = game === undefined ? gamesOf(cfg)[0] : findGame(gamesOf(cfg), game);
  const repo = g ? g.github : cfg.github;
  if (!repo) throw new Error(`${g ? `"${g.name}"` : "This game"} isn't on GitHub, so --github can't invite anyone to it (a local game has no repo to invite to)`);
  return repo;
}

/** `ggd host requests`: who is waiting at the door with a code. */
async function requests(o: HostOptions, d: HostDeps): Promise<number> {
  const s = readState(hostDir(d.env, d.home));
  const nowS = Math.floor(d.now() / 1000);
  const list = waiting(s, nowS);
  say(d, o, { requests: list.map((r) => ({ id: r.id, kind: r.kind, ...(r.login ? { login: r.login } : {}), ...(r.name ? { name: r.name } : {}), machine: r.machine, ...(r.os ? { os: r.os } : {}), ...(r.tags ? { tags: r.tags } : {}), role: r.role, check: r.check, at: r.at })) },
    list.length ? list.map((r) => `${r.id}\t${who(r)}${r.os ? `, ${r.os}` : ""}\twants ${r.role}\tcheck ${r.check}\t${ago(nowS, r.at)}`) : ["Nobody is waiting. ggd host invite makes a code to bring someone in."]);
  return 0;
}

/** `ggd host approve ID [--role R]`, `ggd host deny ID`. Only the host's say-so lets anyone in. */
async function answer(what: "approve" | "deny", id: string | undefined, o: HostOptions, d: HostDeps): Promise<number> {
  if (!id || !/^r[0-9a-f]{8}$/.test(id)) throw new Error(`ggd host ${what} ID (ggd host requests lists them)`);
  if (o.github !== undefined && !GH_USER.test(o.github)) throw new Error("--github is a GitHub username");
  // The game's repo is settled (and a game without GitHub refused) before anyone is let in.
  const ghRepo = what === "approve" ? githubRepoFor(loadConfig(o.config), o.game, o.github) : undefined;
  const dir = hostDir(d.env, d.home);
  const nowS = Math.floor(d.now() / 1000);
  if (what === "deny") {
    const r = withStateLock(dir, () => {
      const s = readState(dir);
      writeState(dir, denyRequest(s, id));
      return (s.requests ?? []).find((x) => x.id === id);
    });
    say(d, o, { denied: id }, [`Denied ${r ? who(r) : id}. Their code still lets nobody in.`]);
    return 0;
  }
  const { r, done } = withStateLock(dir, () => {
    const s = readState(dir);
    const r = (s.requests ?? []).find((x) => x.id === id);
    if (o.check !== undefined && r && o.check.toUpperCase() !== r.check) {
      // Three wrong check values turn the request down: a guess isn't a yes.
      const misses = (r.misses ?? 0) + 1;
      const next = { ...s, requests: (s.requests ?? []).map((x) => (x.id === id ? { ...x, misses, ...(misses >= 3 ? { status: "denied" as const } : {}) } : x)) };
      writeState(dir, next);
      throw new Error(misses >= 3 ? "That check value didn't match three times, so the request is turned down. Make a new code if it was them." : "That check value doesn't match this request: ask them to read theirs again, and turn it down if it still differs.");
    }
    const done = approveRequest(s, id, nowS, o.role === undefined ? undefined : validRole(o.role));
    writeState(dir, done.state);
    return { r, done };
  });
  // The box at glassgames.dev isn't needed any more: it goes now rather than when it expires (best effort).
  const used = done.state.codes?.find((c) => c.id === r!.invite);
  if (used) await inviteBox(d).revoke(used.id, used.revokeToken).catch(() => undefined);
  // The host named the person's GitHub user (the Manager's field, or an agent relaying what the person said).
  const gh = await githubAccess(d, ghRepo, o.github, done.role);
  if (!o.json) {
    d.out(`${r ? who(r) : done.key} may join as ${done.role}.`);
    if (done.note) d.out(done.note);
    if (gh.note) d.out(gh.note);
  }
  const quiet: HostDeps = o.json ? { ...d, out: () => undefined } : d;
  await applyPeople(quiet, o, dir, done.state, false);
  if (o.json) d.out(JSON.stringify({ approved: { id, key: done.key, role: done.role, ...(gh.sent ? { github: gh.sent } : {}), ...(o.github && !gh.sent && gh.note ? { githubNote: gh.note } : {}) } }));
  return 0;
}

// ---------- the studio's tailnet: who is on it, and moving the studio to another ----------

/** This computer's own tailnet, from its Tailscale (wherever its CLI is); undefined when it has none signed in. */
async function thisTailnet(d: HostDeps): Promise<string | undefined> {
  const bins = [d.env.TAILSCALE_BIN, "tailscale", ...(d.platform === "darwin" ? ["/Applications/Tailscale.app/Contents/MacOS/Tailscale"] : d.platform === "win32" ? [path.win32.join(d.env.ProgramFiles || "C:\\Program Files", "Tailscale", "tailscale.exe")] : [])].filter((b): b is string => !!b);
  for (const bin of bins) {
    const r = await d.run(bin, ["status", "--json"], { timeoutMs: 10_000 });
    if (r.missing) continue;
    return ownTailnet(r.out);
  }
  return undefined;
}

/** The studio's own `tailscale status --json`: it needs the container running. */
async function studioTailscale(d: HostDeps): Promise<string> {
  if (!(await dockerUp(d)) || (await inspect(d)).state !== "running") throw new Error("The studio isn't running: ggd host up starts it.");
  const r = await d.run("docker", ["exec", CONTAINER, "tailscale", "status", "--json"], { timeoutMs: 20_000 });
  if (!r.ok) throw new Error(`The studio's Tailscale didn't answer (${firstLine(r.err) || "no answer"}).`);
  return r.out;
}

/**
 * `ggd host tailnet [list] | allow KEY --role viewer|dev [--after-deny] | deny KEY`: everyone on the studio's tailnet, as
 * its own Tailscale sees them, and Allow or Deny for each. Nobody is let in by being listed; Deny is the default.
 */
export async function tailnet(sub: string, pos: string[], o: HostOptions, d: HostDeps): Promise<number> {
  const usage = "ggd host tailnet [list] | allow KEY --role viewer|dev [--after-deny] | deny KEY";
  const dir = hostDir(d.env, d.home);
  ensureDir(dir);
  const view = parseTailnet(await studioTailscale(d));
  if (!view) throw new Error("The studio's Tailscale answered with something unexpected.");
  if (sub === "list") {
    const rows = tailnetEntries(view, readState(dir));
    const hostTailnet = await thisTailnet(d);
    say(d, o, { tailnet: { ...(view.tailnet ? { name: view.tailnet } : {}), ...(view.studio ? { studio: view.studio } : {}), ...(hostTailnet ? { hostTailnet, sameTailnet: hostTailnet === view.tailnet } : {}), entries: rows } }, [
      `The studio is ${view.studio ?? "signed in"}${view.tailnet ? ` on ${view.tailnet}` : ""}.`,
      ...(rows.length ? rows.map((e) => `${e.key}\t${e.access === "allowed" ? `allowed as ${e.role}${e.claimedBy ? ` (as ${e.claimedBy})` : ""}` : e.access === "denied" ? "denied (you set it)" : "deny (default)"}\t${e.kind === "machine" ? `${e.tags?.join(",")}${e.os ? `, ${e.os}` : ""}` : e.devices.map((x) => x.name).join(", ")}${e.online ? "" : "\toffline"}${e.studioOwner ? "\tsigned the studio in" : ""}`) : ["Nobody else is on the studio's tailnet."]),
    ]);
    return 0;
  }
  if (sub !== "allow" && sub !== "deny") throw new Error(usage);
  const key = (pos[0] ?? "").toLowerCase();
  if (!key) throw new Error(usage);
  // Only someone the studio sees on its tailnet right now: a key typed from memory could name anyone.
  let row: TailnetEntry | undefined;
  const next = withStateLock(dir, () => {
    const st = readState(dir);
    row = tailnetEntries(view, st).find((e) => e.key === key);
    if (!row) throw new Error(`${key.slice(0, 80)} isn't on the studio's tailnet now (ggd host tailnet lists who is).`);
    const n = sub === "allow" ? allowRow(st, row, validRole(o.role ?? ""), o.afterDeny === true) : denyRow(st, row, Math.floor(d.now() / 1000));
    writeState(dir, n);
    return n;
  });
  const quiet: HostDeps = o.json ? { ...d, out: () => undefined } : d;
  if (!o.json) d.out(sub === "allow" ? `${row!.name} may join as ${o.role}.${row!.kind === "machine" ? " Only this machine comes in; others with its tags don't." : ""}` : `${row!.name} is set to Deny: they can't come in, and allowing them again takes a second yes.`);
  await applyPeople(quiet, o, dir, next, false);
  if (o.json) d.out(JSON.stringify(sub === "allow" ? { allowed: { key, role: o.role } } : { denied: { key } }));
  return 0;
}

/**
 * `ggd host tailscale move [--auth-key-file F] [--no-wait]`: sign the studio's machine out of its tailnet and in to another
 * (owner, 2026-12-18: "I need to be able to move the tailscale in studio"). Its game, mirror and settings stay. What
 * belonged to the old tailnet goes: machines let in by their node ID there, and invite codes that point there.
 */
export async function moveTailscale(o: HostOptions, d: HostDeps): Promise<number> {
  const dir = hostDir(d.env, d.home);
  const s = readState(dir);
  if (!s.run) throw new Error("This computer doesn't host a studio yet: ggd host up makes one.");
  const before = parseTailscale(await studioTailscale(d));
  let key: Buffer | undefined;
  if (o.authKeyFile) {
    key = fs.readFileSync(path.resolve(o.authKeyFile));
    if (!/^tskey-[A-Za-z0-9-]{10,200}\s*$/.test(key.toString("utf8"))) throw new Error("--auth-key-file: that file doesn't hold a Tailscale auth key (tskey-...)");
  }
  // Signed out first: if that fails, nothing here has changed and the studio is still on its tailnet.
  must(await d.run("docker", ["exec", CONTAINER, "tailscale", "logout"], { timeoutMs: 30_000 }), "tailscale logout");
  // The old tailnet's machines (by node ID) and codes (they name the old tailnet) mean nothing on the new one.
  const dropped = withStateLock(dir, () => {
    const f = readState(dir);
    const machineKeys = new Set(Object.values(f.machines ?? {}));
    const people = Object.fromEntries(Object.entries(f.people).filter(([k]) => !machineKeys.has(k)));
    const nowS = Math.floor(d.now() / 1000);
    const open = (f.codes ?? []).filter((c) => !c.used && c.expires > nowS);
    const next: HostState = { ...f, people, codes: (f.codes ?? []).filter((c) => c.used || c.expires <= nowS), requests: (f.requests ?? []).filter((r) => r.status !== "waiting") };
    delete next.machines;
    writeState(dir, next);
    return { machines: machineKeys.size, codes: open };
  });
  for (const c of dropped.codes) await inviteBox(d).revoke(c.id, c.revokeToken).catch(() => undefined);
  // The key the container was made with would sign it back in to the old tailnet if the container were made again: the
  // new one takes its place, or it is emptied (the entrypoint uses it only when it isn't empty).
  if (fs.existsSync(files(dir).authKey)) writePrivate(files(dir).authKey, key ?? "");
  // The studio's own list follows at once, so machines dropped here stop getting in now, not at the next restart.
  await applyPeople(o.json ? { ...d, out: () => undefined } : d, o, dir, readState(dir), false);
  const upArgs = ["--reset", `--hostname=${s.run.hostname}`, ...(s.run.tags.length ? [`--advertise-tags=${s.run.tags.join(",")}`] : [])];
  if (key) {
    // The key goes in a file only root can read, for this one sign-in, and is removed after.
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ggd-ts-"));
    const file = path.join(tmp, "key");
    try {
      writePrivate(file, key);
      must(await d.run("docker", ["cp", file, `${CONTAINER}:/root/ts-move-key`], { timeoutMs: 30_000 }), "docker cp");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
    const up = await d.run("docker", ["exec", CONTAINER, "tailscale", "up", ...upArgs, "--auth-key=file:/root/ts-move-key"], { timeoutMs: 60_000 });
    await d.run("docker", ["exec", CONTAINER, "rm", "-f", "/root/ts-move-key"], { timeoutMs: 20_000 });
    must(up, "tailscale up");
  } else {
    // Without a key `tailscale up` waits for the sign-in in the browser: it runs on its own, and its link is read back.
    must(await d.run("docker", ["exec", "-d", CONTAINER, "tailscale", "up", ...upArgs], { timeoutMs: 30_000 }), "tailscale up");
  }
  const kept = Object.keys(readState(dir).people).length;
  const notes = [
    ...(kept ? [`The ${kept === 1 ? "person you allowed stays" : `${kept} people you allowed stay`} allowed: a person is known by their login, so they get in from the new tailnet once they are on it (ggd host tailnet deny LOGIN takes someone out).`] : []),
    ...(dropped.machines ? [`${dropped.machines} machine${dropped.machines === 1 ? "" : "s"} let in on the old tailnet ${dropped.machines === 1 ? "was" : "were"} removed: machines are known by their node ID there.`] : []),
    ...(dropped.codes.length ? [`${dropped.codes.length} open invite code${dropped.codes.length === 1 ? "" : "s"} pointed at the old tailnet and ${dropped.codes.length === 1 ? "was" : "were"} revoked: make new ones.`] : []),
  ];
  if (o.noWait) {
    let ts = parseTailscale((await d.run("docker", ["exec", CONTAINER, "tailscale", "status", "--json"], { timeoutMs: 20_000 })).out);
    for (let i = 0; i < 10 && !ts?.online && !ts?.authUrl; i++) {
      await d.sleep(d.wait.poll);
      ts = parseTailscale((await d.run("docker", ["exec", CONTAINER, "tailscale", "status", "--json"], { timeoutMs: 20_000 })).out);
    }
    if (ts?.authUrl && !o.json) d.out(`Sign the studio's machine in to your tailnet: ${ts.authUrl}`);
    say(d, o, { move: { from: before?.tailnet ?? null, state: ts?.online ? "done" : ts?.authUrl ? "sign-in" : "waiting", ...(ts?.authUrl ? { url: ts.authUrl } : {}), ...(ts?.online && ts.tailnet ? { tailnet: ts.tailnet, dnsName: ts.dnsName } : {}), notes } }, ts?.online ? [`The studio is on ${ts.tailnet} now, as ${ts.dnsName}.`, ...notes] : notes);
    return 0;
  }
  await signIn(d, o);
  const after = parseTailscale((await d.run("docker", ["exec", CONTAINER, "tailscale", "status", "--json"], { timeoutMs: 20_000 })).out);
  say(d, o, { move: { from: before?.tailnet ?? null, state: after?.online ? "done" : "waiting", ...(after?.tailnet ? { tailnet: after.tailnet } : {}), ...(after?.dnsName ? { dnsName: after.dnsName } : {}), notes } },
    [after?.online ? `The studio is on ${after.tailnet} now, as ${after.dnsName}. Invite people again from there (ggd host invite, or the Studio Manager).` : "The studio isn't signed in yet: ggd host status shows its sign-in link.", ...notes]);
  return 0;
}

// ---------- ggd doctor's line ----------

/** One line for `ggd doctor`: whether host mode is set up and what the container is doing. Reads only. */
export async function summary(d: HostDeps): Promise<string> {
  const s = readState(hostDir(d.env, d.home));
  if (!s.run) return "host mode: not set up (ggd host up makes a shared studio)";
  if (!(await dockerUp(d))) return `host mode: ${s.enabled ? "on" : "off"}, Docker isn't reachable`;
  const c = await inspect(d);
  return `host mode: ${s.enabled ? "on" : "off"}; container ${c.state === "missing" ? "not made" : c.state}; ${Object.keys(s.people).length} allowed (ggd host status)`;
}

// ---------- the command ----------

export async function hostCommand(pos: string[], o: HostOptions, d: HostDeps = realDeps()): Promise<number> {
  const sub = pos[0] ?? "status";
  switch (sub) {
    case "up": return up(o, d);
    case "status": return status(o, d);
    case "down": return down(o, d);
    case "logs": return logs(o, d);
    case "context": return d.out(d.context.dir()), 0;
    case "remove": return remove(o, d);
    case "people": return people(pos[1] ?? "list", pos.slice(2), o, d);
    case "devices": return devices(pos[1] ?? "list", pos.slice(2), o, d);
    case "invite": return invite(pos.slice(1), o, d);
    case "requests": return requests(o, d);
    case "approve": return answer("approve", pos[1], o, d);
    case "deny": return answer("deny", pos[1], o, d);
    case "tailnet": return tailnet(pos[1] ?? "list", pos.slice(2), o, d);
    case "tailscale":
      if (pos[1] !== "move") throw new Error("ggd host tailscale move [--auth-key-file F] [--no-wait]");
      return moveTailscale(o, d);
    default: throw new Error("ggd host up | status | down | logs | context | remove | people | devices | invite | requests | approve | deny | tailnet | tailscale move");
  }
}
