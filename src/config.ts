// The hub's settings, read from hub.json (or --config). hub.json stays out of git because it names people;
// hub.example.json is the template.
import fs from "node:fs";
import path from "node:path";

export type Role = "owner" | "dev" | "viewer";
export const ROLES: readonly Role[] = ["viewer", "dev", "owner"];

/** True when `role` is at least `need` (viewer < dev < owner). */
export const atLeast = (role: Role, need: Role): boolean => ROLES.indexOf(role) >= ROLES.indexOf(need);

export interface SourceConfig {
  id: string;
  name: string;
  /** The working copy the assets come from. Its commit (and any uncommitted change) keys the cache. */
  repo: string;
  /** The command that prints the asset manifest on stdout; "{repo}" becomes the repo's path. Run from the hub's folder. */
  command: string[];
  /** The repo paths the command needs, for building the assets at an earlier commit (default: the whole tree). */
  paths?: string[];
}

export interface HubConfig {
  name: string;
  host: string;
  port: number;
  /** Requests from this computer itself count as the owner's: for running the hub on your own machine. Off in Docker. */
  localOwner: boolean;
  /** The host names the hub answers to. Anything else is refused, so a web page elsewhere can't reach it by DNS tricks. */
  hostnames: string[];
  /** Tailscale logins and their roles. Every other login is refused, and so is every tagged device that `devices` doesn't claim. */
  people: Record<string, Role>;
  /**
   * Tailscale tags whose devices count as a person: tag to a login in people. A tagged device has no login of its own, so
   * it is let in only when every tag it carries is claimed here by the same person. A person who claims devices is known
   * only on them, never on an untagged device signed in as them (tailnets that tag their owners' devices refuse those).
   */
  devices?: Record<string, string>;
  /**
   * Tagged machines let in one at a time, by their Tailscale node ID (StableID), to a key in people: what approving a
   * machine's join request adds. Exact, unlike devices: another machine with the same tags is not let in.
   */
  machines?: Record<string, string>;
  sources: SourceConfig[];
  /** Where built manifests are kept between restarts. */
  dataDir: string;
  /** Where tasks and claims live; the hub's own task list when this is left out. */
  work?: WorkConfig;
  /** The project overview in the studio: phases, claims, BuildTime estimates. */
  project?: ProjectConfig;
  /** The game's GitHub repo (owner/name): its bugs and pull requests in the studio, through each person's own gh. */
  github?: string;
  /**
   * The games this studio holds, when it holds more than one (src/games.ts). The first is the studio's own project and
   * github above; a studio without this list is a one-game studio, and gamesOf() reads it as a list of one.
   */
  games?: GameConfig[];
  /** The shared Terminal Studio (in the hub's container): the bridge to the owner's Mac, and the games it may watch. */
  shared?: SharedConfig;
  /** How `ggd host up` makes the shared studio's container from this config (ignored everywhere else). */
  hosting?: HostConfig;
}

/** One game of a studio: its own project (tasks and ideas), repo, art sources and, when it has one, GitHub repo. */
export interface GameConfig {
  /** Lowercase letters, digits and dashes: what `ggd games open ID` and the game's personal settings are filed under. */
  id: string;
  name: string;
  project?: ProjectConfig;
  github?: string;
  /** The ids of the sources (art) this game uses; left out means every source. */
  sources?: string[];
}
export const GAME_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;

/** The owner's choices for the hosted container (docs/hosting.md). */
export interface HostConfig {
  /** A source's command as the container runs it, by source id (the default is the source's own, with a host path in argv[0] cut to its name). */
  sources?: Record<string, string[]>;
  /** Language toolchains the image gets for the sources' commands: "dotnet". */
  toolchains?: string[];
  /** The machine's name on the tailnet (default "glassgames"). */
  hostname?: string;
  /** Tailscale tags the machine advertises (tag:glassgames): its tailnet policy then names the tag, not a person. */
  tags?: string[];
}

export const TOOLCHAINS: readonly string[] = ["dotnet"];

/** Where the project's work comes from. */
export interface WorkConfig {
  /** "local": the hub's own task list (the default). "glasswitness-local": the owner's GlassWitness on this computer. "connector": a work connector. */
  kind: "local" | "glasswitness-local" | "connector";
  /** Items carrying any of these refs (repo:example-game) are on the board; empty means the project's refs, or all of them. */
  refs: string[];
  /** For kind "connector". */
  connector?: ConnectorSettings;
}

/** A work connector, as hub.json sets it up (docs/spec/work-connectors.md). */
export interface ConnectorSettings {
  /** The connector's folder: connector.json and the code it runs. */
  dir: string;
  /** Its settings, checked against the manifest's config_schema. */
  config: Record<string, unknown>;
  /** Where each credential the manifest names comes from: an environment variable of the hub, or a file only its owner reads. */
  credentials: Record<string, { env: string } | { file: string }>;
  /** Folders added to the PATH the connector runs with (it gets almost nothing else of the hub's environment). */
  pathDirs: string[];
}

export interface ProjectConfig {
  name: string;
  /** One or two sentences on the game (from its README when the import found one). */
  description?: string;
  /** Ions carrying any of these refs are the project's work. */
  refs: string[];
  /** Phases in order; an Ion belongs to one by a phase:ID ref. */
  phases: { id: string; name: string }[];
  buildtime?: { repo?: string; language?: string };
  /** The game's checkout on the computer the studio runs on: where Claude Code opens to work on a task. */
  repo?: string;
  /** A game without GitHub: its shared repo, a bare git repo on the host (~/GlassGames/NAME.git, src/shared_repo.ts). */
  shared?: string;
}

const isRole = (v: unknown): v is Role => v === "owner" || v === "dev" || v === "viewer";

export function parseConfig(raw: unknown, baseDir: string): HubConfig {
  if (!raw || typeof raw !== "object") throw new Error("hub config must be a JSON object");
  const o = raw as Record<string, unknown>;
  const str = (k: string, d: string): string => (o[k] === undefined ? d : typeof o[k] === "string" ? (o[k] as string) : fail(`${k} must be a string`));
  // No prototype: a login like "constructor" must not find anything it wasn't given.
  const people: Record<string, Role> = Object.create(null);
  for (const [login, role] of Object.entries((o.people as Record<string, unknown>) ?? {})) {
    if (!isRole(role)) fail(`people.${login} must be owner, dev or viewer`);
    if (Object.hasOwn(people, login.toLowerCase())) fail(`people lists ${login} twice (logins are compared without case)`);
    people[login.toLowerCase()] = role;
  }
  const sources = ((o.sources as unknown[]) ?? []).map((s, i): SourceConfig => {
    const r = s as Record<string, unknown>;
    if (typeof r.id !== "string" || !/^[a-z0-9-]{1,40}$/.test(r.id)) fail(`sources[${i}].id must be lowercase letters, digits and dashes`);
    if (typeof r.repo !== "string") fail(`sources[${i}].repo must be a path`);
    if (!Array.isArray(r.command) || !r.command.every((c) => typeof c === "string") || r.command.length === 0) fail(`sources[${i}].command must be a list of strings`);
    let paths: string[] | undefined;
    if (r.paths !== undefined) {
      const ok = Array.isArray(r.paths) && r.paths.every((p) => typeof p === "string" && /^[\w][\w./-]{0,200}$/.test(p) && !p.split("/").includes(".."));
      if (!ok) fail(`sources[${i}].paths must be relative paths inside the repo`);
      paths = r.paths as string[];
    }
    return { id: r.id as string, name: typeof r.name === "string" ? r.name : (r.id as string), repo: path.resolve(baseDir, r.repo as string), command: r.command as string[], ...(paths ? { paths } : {}) };
  });
  const port = o.port === undefined ? 8787 : Number(o.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) fail("port must be 0 to 65535");
  const localOwner = o.localOwner === undefined ? false : o.localOwner === true;
  let work: WorkConfig | undefined;
  if (o.work !== undefined) work = parseWork(o.work, localOwner, baseDir);
  let project: ProjectConfig | undefined = o.project !== undefined ? parseProject(o.project, baseDir, "project") : undefined;
  let github: string | undefined = o.github === undefined ? undefined : parseGithub(o.github);
  const games = o.games === undefined ? undefined : parseGames(o.games, sources, baseDir);
  // The first game is the studio's own project and github: everything that reads them keeps working.
  if (games?.length) {
    project = games[0].project ?? project;
    github = games[0].github ?? github;
  }
  let shared: SharedConfig | undefined;
  if (o.shared !== undefined) {
    const sh = o.shared as Record<string, unknown>;
    const bridgeOk = typeof sh.bridge === "string" && (/^https?:\/\/[\w.-]+(:\d+)?\/?$/.test(sh.bridge) || /^unix:\/[\w./-]{1,200}$/.test(sh.bridge));
    if (!bridgeOk || (sh.bridge as string).includes("/../")) fail("shared.bridge must be the bridge's address, like http://host.docker.internal:8791 (a Mac host) or unix:/run/bridge/bridge.sock (a Linux host)");
    if (typeof sh.tokenFile !== "string" || !path.isAbsolute(sh.tokenFile)) fail("shared.tokenFile must be an absolute path");
    const live = (sh.live ?? ["127.0.0.1:7777"]) as unknown[];
    if (!Array.isArray(live) || !live.every((l) => typeof l === "string" && /^[\w.-]+:\d{1,5}$/.test(l))) fail("shared.live lists host:port");
    // The shared studio's project tabs come through the bridge, never this computer's own memory.
    if (localOwner) fail("shared: a shared studio's hub is never localOwner");
    if (sh.repo !== undefined && (typeof sh.repo !== "string" || !/^[\w-][\w.-]{0,99}$/.test(sh.repo) || sh.repo.endsWith(".git"))) fail("shared.repo must be the shared repo's name, like workspace-1a2b3c4d");
    shared = { bridge: (sh.bridge as string).replace(/\/$/, ""), tokenFile: sh.tokenFile, live: live as string[], ...(typeof sh.repo === "string" ? { repo: sh.repo } : {}) };
  }
  const hosting = o.hosting === undefined ? undefined : parseHosting(o.hosting);
  const devices = o.devices === undefined ? undefined : parseDevices(o.devices, people, hosting?.tags ?? []);
  const machines = o.machines === undefined ? undefined : parseMachines(o.machines, people);
  return {
    name: str("name", "GlassGames"),
    host: str("host", "127.0.0.1"),
    port,
    localOwner,
    hostnames: ((o.hostnames as unknown[]) ?? ["localhost", "127.0.0.1"]).map(String).map((h) => h.toLowerCase()),
    people,
    ...(devices && Object.keys(devices).length ? { devices } : {}),
    ...(machines && Object.keys(machines).length ? { machines } : {}),
    sources,
    dataDir: path.resolve(baseDir, str("dataDir", "data")),
    ...(work ? { work } : {}),
    ...(project ? { project } : {}),
    ...(github ? { github } : {}),
    ...(games?.length ? { games } : {}),
    ...(shared ? { shared } : {}),
    ...(hosting ? { hosting } : {}),
  };
}

function parseProject(raw: unknown, baseDir: string, where: string): ProjectConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail(`${where} must be an object`);
  const pj = raw as Record<string, unknown>;
  const refs = Array.isArray(pj.refs) ? pj.refs : [];
  if (refs.length === 0 || !refs.every((r) => typeof r === "string" && /^[a-z]+:[\w./-]{1,100}$/.test(r))) fail(`${where}.refs must list refs like repo:example-game`);
  const phases = (Array.isArray(pj.phases) ? pj.phases : []).map((ph, i) => {
    const x = ph as Record<string, unknown>;
    if (typeof x.id !== "string" || !/^[\w-]{1,20}$/.test(x.id) || typeof x.name !== "string") fail(`${where}.phases[${i}] needs an id and a name`);
    return { id: x.id as string, name: (x.name as string).slice(0, 80) };
  });
  const bt = pj.buildtime as Record<string, unknown> | undefined;
  return {
    name: typeof pj.name === "string" ? pj.name.slice(0, 80) : "Project",
    ...(typeof pj.description === "string" && pj.description.trim() ? { description: pj.description.slice(0, 300) } : {}),
    refs: refs as string[],
    phases,
    ...(typeof pj.repo === "string" ? { repo: path.resolve(baseDir, pj.repo) } : {}),
    ...(typeof pj.shared === "string" ? { shared: path.resolve(baseDir, pj.shared) } : {}),
    ...(bt ? { buildtime: { ...(typeof bt.repo === "string" ? { repo: path.resolve(baseDir, bt.repo) } : {}), ...(typeof bt.language === "string" ? { language: bt.language.slice(0, 20) } : {}) } } : {}),
  };
}

function parseGithub(v: unknown): string {
  if (typeof v !== "string" || !/^[\w.-]{1,100}\/[\w.-]{1,100}$/.test(v) || v.split("/").some((p) => p === "." || p === "..")) fail("github must be owner/repo, like example-org/example-game");
  return v;
}

function parseGames(raw: unknown, sources: SourceConfig[], baseDir: string): GameConfig[] {
  if (!Array.isArray(raw)) fail("games must be a list");
  const seen = new Set<string>();
  return raw.map((g, i): GameConfig => {
    const r = g as Record<string, unknown>;
    if (!r || typeof r !== "object" || Array.isArray(r)) fail(`games[${i}] must be an object`);
    if (typeof r.id !== "string" || !GAME_ID.test(r.id)) fail(`games[${i}].id must be lowercase letters, digits and dashes`);
    if (seen.has(r.id)) fail(`games lists ${r.id} twice`);
    seen.add(r.id);
    if (typeof r.name !== "string" || !r.name.trim() || /[\u0000-\u001f\u007f-\u009f]/.test(r.name)) fail(`games[${i}].name must be a name`);
    let gsources: string[] | undefined;
    if (r.sources !== undefined) {
      if (!Array.isArray(r.sources) || !r.sources.every((x) => typeof x === "string" && sources.some((s) => s.id === x))) fail(`games[${i}].sources must list ids from sources`);
      gsources = r.sources as string[];
    }
    return {
      id: r.id,
      name: r.name.trim().slice(0, 80),
      ...(r.project !== undefined ? { project: parseProject(r.project, baseDir, `games[${i}].project`) } : {}),
      ...(r.github !== undefined ? { github: parseGithub(r.github) } : {}),
      ...(gsources ? { sources: gsources } : {}),
    };
  });
}

/** hub.json's machines: Tailscale node IDs to keys in people. */
export function parseMachines(raw: unknown, people: Record<string, Role>): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail("machines must map Tailscale node IDs to keys in people");
  const out: Record<string, string> = Object.create(null);
  for (const [id, key] of Object.entries(raw as Record<string, unknown>)) {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) fail(`machines: "${id.slice(0, 70)}" isn't a Tailscale node ID`);
    if (typeof key !== "string" || !Object.hasOwn(people, key.toLowerCase())) fail(`machines: ${id} must name a key in people`);
    out[id] = key.toLowerCase();
  }
  return out;
}

export const TS_NAME = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
export const TS_TAG = /^tag:[a-z][a-z0-9-]{0,62}$/;

/** hub.json's devices: tag to a login in people, with no tag twice and none of the studio's own tags. */
export function parseDevices(raw: unknown, people: Record<string, Role>, ownTags: string[]): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail("devices must map Tailscale tags to logins in people, like { \"tag:owner-mac\": \"you@example.com\" }");
  const own = new Set(ownTags.map((x) => x.toLowerCase()));
  const out: Record<string, string> = Object.create(null);
  for (const [rawTag, rawLogin] of Object.entries(raw as Record<string, unknown>)) {
    const tag = rawTag.toLowerCase();
    if (!TS_TAG.test(tag)) fail(`devices: "${rawTag.slice(0, 70)}" isn't a Tailscale tag like tag:owner-mac`);
    if (Object.hasOwn(out, tag)) fail(`devices lists ${rawTag} twice (tags are compared without case)`);
    if (own.has(tag)) fail(`devices: ${rawTag} is the studio's own tag (hosting.tags), not a person's device`);
    if (typeof rawLogin !== "string" || !Object.hasOwn(people, rawLogin.toLowerCase())) fail(`devices.${rawTag} must name a login in people`);
    out[tag] = (rawLogin as string).toLowerCase();
  }
  return out;
}

function parseHosting(raw: unknown): HostConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail("hosting must be an object");
  const h = raw as Record<string, unknown>;
  for (const k of Object.keys(h)) if (!["sources", "toolchains", "hostname", "tags"].includes(k)) fail(`hosting.${k} isn't a setting (sources, toolchains, hostname, tags)`);
  const out: HostConfig = {};
  if (h.sources !== undefined) {
    const src = h.sources as Record<string, unknown>;
    if (!src || typeof src !== "object" || Array.isArray(src)) fail("hosting.sources must map a source id to its command");
    const sources: Record<string, string[]> = Object.create(null);
    for (const [id, cmd] of Object.entries(src)) {
      if (!/^[a-z0-9-]{1,40}$/.test(id)) fail(`hosting.sources.${id}: ids are lowercase letters, digits and dashes`);
      if (!Array.isArray(cmd) || cmd.length === 0 || !cmd.every((c) => typeof c === "string")) fail(`hosting.sources.${id} must be a list of strings`);
      sources[id] = cmd as string[];
    }
    out.sources = sources;
  }
  if (h.toolchains !== undefined) {
    if (!Array.isArray(h.toolchains) || !h.toolchains.every((t) => typeof t === "string" && TOOLCHAINS.includes(t))) fail(`hosting.toolchains lists ${TOOLCHAINS.join(", ")}`);
    out.toolchains = [...new Set(h.toolchains as string[])];
  }
  if (h.hostname !== undefined) {
    if (typeof h.hostname !== "string" || !TS_NAME.test(h.hostname)) fail("hosting.hostname must be a machine name: lowercase letters, digits and dashes");
    out.hostname = h.hostname;
  }
  if (h.tags !== undefined) {
    if (!Array.isArray(h.tags) || !h.tags.every((t) => typeof t === "string" && TS_TAG.test(t))) fail("hosting.tags lists Tailscale tags like tag:glassgames");
    out.tags = h.tags as string[];
  }
  return out;
}

const REFS = /^[a-z]+:[\w./-]{1,100}$/;

function parseWork(raw: unknown, localOwner: boolean, baseDir: string): WorkConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail("work must be an object");
  const w = raw as Record<string, unknown>;
  const kind = w.kind ?? "local";
  if (kind !== "local" && kind !== "glasswitness-local" && kind !== "connector") fail("work.kind must be local, glasswitness-local or connector");
  // It reads this computer's own memory store, which holds every project: never on a hub others reach.
  if (kind === "glasswitness-local" && !localOwner) fail("work: glasswitness-local reads this computer's own memory, so it needs localOwner: true. A shared hub keeps its tasks in the hub (kind local) or in a connector.");
  const refs = w.refs === undefined ? [] : w.refs;
  if (!Array.isArray(refs) || !refs.every((r) => typeof r === "string" && REFS.test(r))) fail("work.refs must list refs like repo:example-game");
  if (kind === "glasswitness-local" && refs.length === 0) fail("work.refs must list refs like repo:example-game");
  if (kind !== "connector") {
    if (w.connector !== undefined) fail("work.connector is only for kind connector");
    return { kind, refs: refs as string[] };
  }
  return { kind, refs: refs as string[], connector: parseConnector(w.connector, baseDir) };
}

function parseConnector(raw: unknown, baseDir: string): ConnectorSettings {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail("work.connector must be an object with the connector's dir");
  const c = raw as Record<string, unknown>;
  for (const k of Object.keys(c)) if (!["dir", "config", "credentials", "pathDirs"].includes(k)) fail(`work.connector.${k} isn't a setting (dir, config, credentials, pathDirs)`);
  if (typeof c.dir !== "string" || !c.dir || c.dir.includes("\0")) fail("work.connector.dir must be the connector's folder");
  const config = c.config ?? {};
  if (!config || typeof config !== "object" || Array.isArray(config)) fail("work.connector.config must be an object");
  const credentials: ConnectorSettings["credentials"] = Object.create(null);
  for (const [name, src] of Object.entries((c.credentials ?? {}) as Record<string, unknown>)) {
    const s = src as Record<string, unknown> | null;
    if (!/^[a-z][a-z0-9_]{0,31}$/.test(name)) fail(`work.connector.credentials.${name}: names are lowercase letters, digits and _`);
    if (s && typeof s.env === "string" && Object.keys(s).length === 1 && /^[A-Z_][A-Z0-9_]{0,63}$/.test(s.env)) credentials[name] = { env: s.env };
    else if (s && typeof s.file === "string" && Object.keys(s).length === 1 && path.isAbsolute(s.file) && !s.file.includes("\0")) credentials[name] = { file: s.file };
    else fail(`work.connector.credentials.${name} must be {"env": "NAME"} or {"file": "/absolute/path"}`);
  }
  const pathDirs = c.pathDirs ?? [];
  if (!Array.isArray(pathDirs) || !pathDirs.every((p) => typeof p === "string" && path.isAbsolute(p) && !p.includes(path.delimiter) && !p.includes("\0"))) fail("work.connector.pathDirs must be absolute folders");
  return { dir: path.resolve(baseDir, c.dir), config: config as Record<string, unknown>, credentials, pathDirs: pathDirs as string[] };
}

export interface SharedConfig {
  /** The bridge on the owner's Mac (src/bridge.ts), as the container reaches it. */
  bridge: string;
  /** The bridge's token, in a file only the container holds. */
  tokenFile: string;
  /** The games' live streams the shared studio may connect to (host:port); nothing else. */
  live: string[];
  /** A game without GitHub: the name of the shared repo the studio's door serves (NAME.git), from the host's mirror. */
  repo?: string;
}

export function loadConfig(file: string): HubConfig {
  const abs = path.resolve(file);
  return parseConfig(JSON.parse(fs.readFileSync(abs, "utf8")), path.dirname(abs));
}

function fail(msg: string): never {
  throw new Error(`hub config: ${msg}`);
}
