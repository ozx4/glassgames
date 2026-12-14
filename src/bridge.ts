// The bridge: what only the owner's Mac has, served to the shared studio in the hub's container, and nothing more.
//
//   node src/bridge.ts [--config hub.json] [--port 8791]
//
// The Terminal Studio runs once, inside the hub's container (its own Tailscale machine), and everyone connects to it.
// Some of what it shows lives only on the owner's Mac: the project's work (the hub's own task list there, the owner's
// GlassWitness, or a work connector), GitHub through the owner's gh, BuildTime's history, and the game repo fetched
// with the owner's GitHub sign-in. The bridge serves exactly that over loopback (Docker reaches it as
// host.docker.internal), with a token only the container holds:
//
//   - Work: only items carrying one of the project's refs (repo:example-game); claims, moves and new items act as the person
//     the studio says is at the keys (holder person:<login>), and new items must carry a project ref. Any provider.
//   - GitHub: one repo; bugs and comments say who wrote them from the studio.
//   - BuildTime: estimates, never saved to the owner's history.
//   - The repo mirror: a clone fetched from GitHub on a timer, checked out at the default branch, mounted into the
//     container. The container never gets the owner's GlassWitness, gh sign-in or a shell on the Mac.
//
// The container is trusted to say who is at the keys (it learns it from Tailscale); the bridge checks the token, the
// shape of everything, and that every Ion it touches belongs to the project.
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { loadConfig, type HubConfig } from "./config.ts";
import { gamesOf, withGame } from "./games.ts";
import { defaultConfig } from "./self.ts";
import { startSupervisor } from "./host_supervisor.ts";
import { gameOf, mirrorGames } from "./host_core.ts";
import { ensureDir, hostDir, readState, recordMirror, withStateLock, writePrivate, writeState } from "./host_state.ts";
import { logToFile } from "./logfile.ts";
import { restrictToUser, type AclOptions } from "./private.ts";
import { powershellExe } from "./winsys.ts";
import { applyPush, oneAtATime, parseUpdates, sweepIncoming, syncServed, watchShared, type Update } from "./shared_repo.ts";
import { BuildTime, type Estimate, type EstimateInput, type Estimator } from "./project/buildtime.ts";
import { GitHubCli, type GitHubProvider, type Thread, type ThreadDetail } from "./project/github.ts";
import { isWorkId } from "./project/ids.ts";
import { cleanIon, loginName, REF, STATES, tree, Unavailable, type Ion, type State, type WorkProvider } from "./project/provider.ts";
import { Unusable, workProvider } from "./project/work.ts";
import { knock, NODE_ID, TOKEN, type Knock, type KnockAnswer } from "./host_join.ts";

/** A person's login as the studio sends it: what Tailscale logins look like, nothing else. */
const LOGIN = /^[\w.@+-]{1,100}$/;
/** Refs a new Ion may carry. */
const OPEN_REFS = /^(repo|phase|parent|kind|by|file|card|note):/;
const WRITES_A_MINUTE = 60;

export interface BridgeDeps {
  /** The project's refs: every item the bridge touches carries one. */
  refs: string[];
  token: string;
  /** The project's work (whatever provider), acting as one person. */
  work: (person: string) => WorkProvider;
  github?: GitHubProvider;
  estimator?: Estimator;
  log?: (line: string) => void;
  /**
   * A game without GitHub: its shared repo on this computer (src/shared_repo.ts). `mayPush` says whether a person may
   * share changes (a dev or the owner, by the host's people now); `after` refreshes the copies the studio reads.
   */
  shared?: { bare: string; mayPush: (person: string) => boolean; after?: () => Promise<void> };
  /**
   * A knock on the studio's door with an invite code's token (src/host_join.ts): who knocked, as the door learned it
   * from Tailscale. Records a waiting request for the host; it never lets anyone in by itself.
   */
  join?: (k: Knock) => KnockAnswer;
  /** The rate limits' counts, shared by every game of one bridge: a person's writes a minute count across all of them. */
  limits?: Map<string, number[]>;
}

/** A request body: JSON, at most 64 KB. */
function body(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const parts: Buffer[] = [];
    req.on("data", (b: Buffer) => {
      size += b.length;
      if (size > 64 << 10) {
        reject(new Error("too long"));
        req.destroy();
      } else parts.push(b);
    });
    req.on("end", () => {
      try {
        const v = JSON.parse(Buffer.concat(parts).toString("utf8") || "{}") as unknown;
        if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("not an object");
        resolve(v as Record<string, unknown>);
      } catch {
        reject(new Error("bad JSON"));
      }
    });
    req.on("error", reject);
  });
}

class Refused extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

/**
 * What the bridge answers for, game by game. The first game is always first (the shared repo, the estimates and the
 * default for a request that names no game stay with it); with no project its list of refs is empty, so every task
 * route refuses. A later game with no project has nothing to answer and is left out.
 */
export function bridgeGamesOf(cfg: HubConfig): { id: string; refs: string[]; github?: string; buildtime?: { repo?: string; language?: string } }[] {
  return gamesOf(cfg).flatMap((g, i) => {
    if (!g.project && i > 0) return [];
    return [{ id: g.id, refs: g.project?.refs ?? [], ...(g.github ? { github: g.github } : {}), ...(g.project?.buildtime ? { buildtime: g.project.buildtime } : {}) }];
  });
}

/** The header that names the game a request is about; without it, the studio's first game. */
export const GAME_HEADER = "x-studio-game";

/**
 * One bridge for a studio that holds several games: each game has its own project, work, GitHub repo and estimates, and
 * a request names its game in X-Studio-Game (the first game when it names none). A game the studio doesn't hold is
 * refused, never answered with another game's tasks. Join knocks and the rest of the host's side are the studio's, so any
 * game's bridge answers them the same way.
 */
export function createGamesBridge(token: string, games: { id: string; deps: BridgeDeps }[]): http.Server {
  if (games.length === 0) throw new Error("a bridge needs a game");
  const expected = Buffer.from(`Bearer ${token}`);
  const limits = new Map<string, number[]>();
  const inner = games.map((g) => ({ id: g.id, handle: createBridge({ ...g.deps, token, limits }).listeners("request")[0] as http.RequestListener }));
  const server = http.createServer((req, res) => {
    const want = req.headers[GAME_HEADER];
    const hit = want === undefined ? inner[0] : inner.find((g) => g.id === want);
    if (hit) return hit.handle(req, res);
    const auth = Buffer.from(String(req.headers.authorization ?? ""));
    const ok = auth.length === expected.length && crypto.timingSafeEqual(auth, expected);
    res.writeHead(ok ? 404 : 401, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", [BRIDGE_HEADER]: "1" });
    res.end(JSON.stringify({ error: ok ? "this studio has no such game" : "who are you?" }));
  });
  server.requestTimeout = 35 * 60_000;
  return server;
}

export function createBridge(deps: BridgeDeps): http.Server {
  const expected = Buffer.from(`Bearer ${deps.token}`);
  const writes = deps.limits ?? new Map<string, number[]>();
  // The project's item ids, read again after a few seconds, so each write doesn't list everything first.
  let known: { at: number; ids: Set<string> } | undefined;
  const lister = deps.work("bridge");
  const projectIons = async (refs: string[] = deps.refs): Promise<Ion[]> => {
    const all = await lister.list(refs);
    const flat = all.flatMap(function walk(i: Ion): Ion[] {
      return [i, ...i.children.flatMap(walk)];
    });
    // Only the project's own: an item that carries kind:feature but no project ref isn't ours to show.
    return flat.filter((i) => i.refs.some((r) => deps.refs.includes(r)));
  };
  const ours = async (id: string) => {
    if (!isWorkId(id)) throw new Refused("not a work item id");
    if (!known || Date.now() - known.at > 5_000 || !known.ids.has(id)) known = { at: Date.now(), ids: new Set((await projectIons([...deps.refs, "kind:feature"])).map((i) => i.id)) };
    if (!known.ids.has(id)) throw new Refused("not one of the project's tasks", 404);
  };
  /** At most `limit` of a kind of request a minute per person. */
  const limited = (kind: string, person: string, limit: number) => {
    const now = Date.now();
    const key = `${kind}|${person}`;
    const recent = (writes.get(key) ?? []).filter((t) => now - t < 60_000);
    if (recent.length >= limit) throw new Refused("too many requests a minute", 429);
    recent.push(now);
    writes.set(key, recent);
    if (writes.size > 2000) for (const [k, v] of writes) if (!v.some((t) => now - t < 60_000)) writes.delete(k);
  };
  const mayWrite = (person: string) => limited("write", person, WRITES_A_MINUTE);
  const str = (v: unknown, name: string, max: number): string => {
    if (typeof v !== "string" || v.length > max) throw new Refused(`${name}?`);
    return v;
  };
  const num = (v: unknown, name: string): number => {
    if (!Number.isInteger(v) || (v as number) < 1) throw new Refused(`${name}?`);
    return v as number;
  };
  const thread = (b: Record<string, unknown>): Pick<Thread, "kind" | "number"> => {
    if (b.kind !== "issue" && b.kind !== "pr") throw new Refused("kind?");
    return { kind: b.kind, number: num(b.number, "number") };
  };

  const server = http.createServer(async (req, res) => {
    const send = (status: number, v: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", [BRIDGE_HEADER]: "1" });
      res.end(JSON.stringify(v));
    };
    try {
      const auth = Buffer.from(String(req.headers.authorization ?? ""));
      if (auth.length !== expected.length || !crypto.timingSafeEqual(auth, expected)) return send(401, { error: "who are you?" });
      if (req.method !== "POST") return send(405, { error: "POST only" });
      const person = String(req.headers["x-studio-person"] ?? "");
      if (!LOGIN.test(person)) return send(400, { error: "who is at the keys?" });
      // A push into the shared repo: the body is a pack (streamed straight into git, not read as JSON), and the
      // branch updates it asks for come in a header.
      if (req.url === "/shared/push") {
        if (!deps.shared) throw new Refused("this studio shares no repo", 404);
        limited("push", person, 30);
        if (!deps.shared.mayPush(person)) throw new Refused("a viewer can fetch the game but not share changes", 403);
        let updates: Update[];
        try {
          updates = parseUpdates(JSON.parse(Buffer.from(String(req.headers["x-shared-updates"] ?? ""), "base64").toString("utf8")));
        } catch (e) {
          throw new Refused((e as Error).message);
        }
        const moved = await applyPush(deps.shared.bare, updates, req).catch((e: Error) => {
          // The pusher is told one of applyPush's own sentences, never git's (it can name folders on this computer).
          const ours = /would lose shared changes|didn't carry that commit|someone shared changes first|no branch to update/.test(e.message);
          if (!ours) deps.log?.(`shared: ${person}'s push was refused: ${e.message}`);
          throw new Refused(ours ? e.message : e.message === "too big" ? "the push is too big for one go: share fewer changes at a time" : "the host couldn't take the push (its bridge log says why)", 409);
        });
        deps.log?.(`shared: ${person} shared ${moved.join(", ")}`);
        await deps.shared.after?.().catch((e: Error) => deps.log?.(`shared: refreshing the studio's copy: ${e.message}`));
        return send(200, { moved });
      }
      const b = await body(req);
      const work = () => deps.work(person);
      const url = new URL(req.url ?? "/", "http://bridge.invalid");
      if (url.pathname === "/join/knock") {
        if (!deps.join) throw new Refused("this studio takes no invite codes", 404);
        // Per address the door says it came from, and a higher limit for them all: one visitor can't lock others out.
        const from = typeof b.from === "string" && /^[0-9a-fA-F.:]{3,45}$/.test(b.from) ? b.from : "unknown";
        limited("knock", `from:${from}`, 10);
        limited("knock", "door", 120);
        const opt = (v: unknown, re: RegExp, name: string): string | undefined => {
          if (v === undefined || v === "") return undefined;
          if (typeof v !== "string" || !re.test(v)) throw new Refused(`${name}?`);
          return v;
        };
        const tags = b.tags === undefined ? [] : Array.isArray(b.tags) && b.tags.length <= 20 && b.tags.every((t) => typeof t === "string" && /^tag:[a-z0-9-]{1,63}$/i.test(t)) ? (b.tags as string[]) : (() => { throw new Refused("tags?"); })();
        const k: Knock = {
          token: opt(b.token, TOKEN, "token") ?? (() => { throw new Refused("token?"); })(),
          machine: opt(b.machine, /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/, "machine") ?? (() => { throw new Refused("machine?"); })(),
          tags,
          ...(opt(b.login, LOGIN, "login") ? { login: b.login as string } : {}),
          ...(typeof b.name === "string" ? { name: b.name.slice(0, 80) } : {}),
          ...(opt(b.nodeId, NODE_ID, "nodeId") ? { nodeId: b.nodeId as string } : {}),
          ...(opt(b.os, /^[\w .-]{1,20}$/, "os") ? { os: b.os as string } : {}),
        };
        const a = deps.join(k);
        return send(200, a.status === "invalid" ? { status: "invalid" } : { status: a.status, role: a.role, check: a.request.check });
      }
      switch (url.pathname) {
        case "/work/list": {
          limited("read", person, 120);
          const refs = Array.isArray(b.refs) ? b.refs.map(String) : [];
          // Only the project's refs, and kind:feature (filtered to the project's below).
          if (!refs.length || !refs.every((r) => deps.refs.includes(r) || r === "kind:feature")) throw new Refused("only the project's refs");
          return send(200, { items: await projectIons(refs) });
        }
        case "/work/claim":
          mayWrite(person);
          await ours(str(b.id, "id", 100));
          await work().claim(b.id as string, typeof b.minutes === "number" ? Math.min(24 * 60, Math.max(5, b.minutes)) : undefined);
          return send(200, {});
        case "/work/release":
          mayWrite(person);
          await ours(str(b.id, "id", 100));
          await work().release(b.id as string);
          return send(200, {});
        case "/work/move": {
          mayWrite(person);
          await ours(str(b.id, "id", 100));
          if (!(STATES as readonly string[]).includes(String(b.state))) throw new Refused("state?");
          await work().move(b.id as string, b.state as State, typeof b.next === "string" ? b.next.slice(0, 800) : undefined);
          return send(200, {});
        }
        case "/work/open": {
          mayWrite(person);
          const refs = Array.isArray(b.refs) ? b.refs.map(String) : [];
          if (!refs.some((r) => deps.refs.includes(r))) throw new Refused("a new task carries one of the project's refs");
          if (!refs.every((r) => REF.test(r) && OPEN_REFS.test(r)) || refs.length > 12) throw new Refused("refs?");
          // At most one parent, and it must be one of the project's.
          const parents = refs.filter((r) => r.startsWith("parent:"));
          if (parents.length > 1) throw new Refused("one parent at most");
          if (parents[0]) await ours(parents[0].slice("parent:".length));
          const state = b.state === undefined ? undefined : String(b.state);
          if (state !== undefined && !(STATES as readonly string[]).includes(state)) throw new Refused("state?");
          const id = await work().open(str(b.title, "title", 300), refs, state as State | undefined, typeof b.next === "string" ? b.next.slice(0, 800) : undefined);
          known = undefined;
          return send(200, { id });
        }
        case "/github/list":
          if (!deps.github) throw new Refused("no GitHub repo", 404);
          limited("read", person, 120);
          return send(200, { repo: deps.github.repo, threads: await deps.github.list() });
        case "/github/detail":
          if (!deps.github) throw new Refused("no GitHub repo", 404);
          limited("read", person, 120);
          return send(200, await deps.github.detail(thread(b)));
        case "/github/bug": {
          if (!deps.github) throw new Refused("no GitHub repo", 404);
          limited("github", person, 10);
          // Filed with the owner's sign-in, so the text says who wrote it.
          const n = await deps.github.fileBug(str(b.title, "title", 300), `${str(b.body ?? "", "body", 20_000)}\n\n— filed by ${person} from the Terminal Studio`);
          return send(200, { number: n });
        }
        case "/github/comment":
          if (!deps.github) throw new Refused("no GitHub repo", 404);
          limited("github", person, 10);
          await deps.github.comment(thread(b), `${str(b.body, "body", 20_000)}\n\n— ${person}, from the Terminal Studio`);
          return send(200, {});
        case "/buildtime/estimate": {
          if (!deps.estimator) throw new Refused("no BuildTime", 404);
          limited(b.fresh === true ? "estimate-fresh" : "estimate", person, b.fresh === true ? 6 : 60);
          const parts = Array.isArray(b.parts) ? b.parts.slice(0, 40).map((p) => String(p).slice(0, 120)) : [];
          const i: EstimateInput = { title: str(b.title, "title", 300), parts, ...(typeof b.files === "number" ? { files: Math.min(10_000, Math.max(1, Math.round(b.files))) } : {}) };
          try {
            return send(200, { estimate: await deps.estimator.estimate(i, b.fresh === true) });
          } catch (e) {
            // Not having BuildTime is a setup, not a fault: the studio shows no estimates and a hint.
            if (e instanceof Unavailable) throw new Refused(e.message, 404);
            throw e;
          }
        }
        default:
          return send(404, { error: "no such thing" });
      }
    } catch (e) {
      if (e instanceof Refused) return send(e.status, { error: e.message });
      if (e instanceof Unavailable) {
        // Which tool, where it's meant to be: that's the Mac's business. People get the plain fact.
        deps.log?.(`bridge: ${e.message}`);
        return send(503, { error: "the project's work source on the owner's computer isn't available" });
      }
      // The tools' own errors (GlassWitness, gh, BuildTime) can name paths on the Mac: they stay in the Mac's log.
      const ref = crypto.randomBytes(4).toString("hex");
      deps.log?.(`bridge [${ref}]: ${(e as Error).message}`);
      send(502, { error: `the owner's computer couldn't do that (ref ${ref})` });
    }
  });
  // A push's pack can be big and slow to arrive: the whole request may take up to 35 minutes (the hook allows 30).
  server.requestTimeout = 35 * 60_000;
  return server;
}

/** One provider per person at the keys (a connector reads its manifest once, not on every request). */
function workFor(cfg: HubConfig): (person: string) => WorkProvider {
  const made = new Map<string, WorkProvider>();
  return (person) => {
    let w = made.get(person);
    if (!w) {
      if (made.size >= 200) made.clear();
      w = workProvider(cfg, person);
      // One that couldn't be set up (a connector not installed yet) is tried again next time, not kept.
      if (!(w instanceof Unusable)) made.set(person, w);
    }
    return w;
  };
}

// ---------- the container's side ----------

export class BridgeClient {
  readonly #url: string;
  readonly #token: string;
  readonly person: string;
  /** The game these calls are about (a studio that holds several); the bridge's first game when left out. */
  readonly game?: string;

  constructor(url: string, token: string, person: string, game?: string) {
    this.#url = url.replace(/\/$/, "");
    this.#token = token;
    this.person = person;
    if (game !== undefined) this.game = game;
  }

  async call<T>(what: string, payload: Record<string, unknown> = {}): Promise<T> {
    const headers = { Authorization: `Bearer ${this.#token}`, "X-Studio-Person": this.person, "Content-Type": "application/json", ...(this.game ? { "X-Studio-Game": this.game } : {}) };
    const r = await post(this.#url, what, headers, JSON.stringify(payload), 60_000);
    let v: Record<string, unknown> = {};
    try {
      v = JSON.parse(r.body) as Record<string, unknown>;
    } catch {
      // Not JSON: the status says enough.
    }
    if (r.status < 200 || r.status > 299) throw Object.assign(new Error(typeof v.error === "string" ? v.error : `the bridge answered ${r.status}`), { status: r.status });
    return v as T;
  }
}

/**
 * A knock, recorded in the host's state: a new waiting request is told to the host (a notification on a Mac), who
 * answers it with ggd host approve or deny, their coding agent, ggd manage or the Mac app.
 */
export function knockHere(k: Knock, dir = hostDir(), now = Math.floor(Date.now() / 1000), notify: (text: string) => void = notifyHost): KnockAnswer {
  const { changed, answer } = withStateLock(dir, () => {
    const s = readState(dir);
    const r = knock(s, k, now);
    if (r.state !== s) writeState(dir, r.state);
    return { changed: r.state !== s, answer: r.answer };
  });
  if (changed && answer.status === "waiting") {
    const r = answer.request;
    notify(`Join request: ${r.kind === "person" ? r.login : `the machine ${r.machine}`} wants to join as ${r.role} (check ${r.check}). Approve: ggd host approve ${r.id}`);
  }
  return answer;
}

/**
 * The Windows toast: a fixed script (run with -EncodedCommand) that reads the text from an environment variable and
 * puts it in the toast's XML as a text node. The text is never part of the command line or the script, so no quote,
 * `$()`, backtick or line break in it can run or change anything. Exported for the tests.
 */
export const TOAST_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "try {",
  "  $t = $env:GLASSGAMES_TOAST_TEXT",
  "  [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null",
  "  [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null",
  "  $x = New-Object Windows.Data.Xml.Dom.XmlDocument",
  "  $x.LoadXml('<toast><visual><binding template=\"ToastGeneric\"><text>GlassGames</text><text></text></binding></visual></toast>')",
  "  [void]$x.GetElementsByTagName('text').Item(1).AppendChild($x.CreateTextNode($t))",
  "  $n = [Windows.UI.Notifications.ToastNotification]::new($x)",
  "  [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe').Show($n)",
  "} catch { }",
].join("\n");

/** What runs a toast: the program, its arguments (all fixed) and the environment that carries the text. */
export function toastCommand(text: string, env: NodeJS.ProcessEnv = process.env): { file: string; args: string[]; env: NodeJS.ProcessEnv } {
  return {
    file: powershellExe(env),
    args: ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-EncodedCommand", Buffer.from(TOAST_SCRIPT, "utf16le").toString("base64")],
    env: { ...env, GLASSGAMES_TOAST_TEXT: text.replace(/\0/g, "").slice(0, 600) },
  };
}

/** A notification on the host's computer (a Mac, or Windows; nowhere else yet): the text goes in as an argument or the environment, never as script. */
export function notifyHost(text: string, o: { platform?: NodeJS.Platform; exec?: typeof execFile; env?: NodeJS.ProcessEnv } = {}): void {
  const platform = o.platform ?? process.platform;
  const exec = o.exec ?? execFile;
  if (platform === "darwin") exec("osascript", ["-e", "on run argv", "-e", 'display notification (item 1 of argv) with title "GlassGames"', "-e", "end run", text], { timeout: 10_000 }, () => undefined);
  else if (platform === "win32") {
    const c = toastCommand(text, o.env);
    exec(c.file, c.args, { timeout: 15_000, env: c.env, windowsHide: true }, () => undefined);
  }
}

/** On every answer: what `ggd bridge status` looks for, to tell this bridge from another program that took the port (it carries no secret). */
export const BRIDGE_HEADER = "x-glassgames-bridge";

/**
 * The token file the container holds, made once. On Windows its folder is locked to the user first (what is made in it
 * inherits that), so the file never exists with anyone else's access, not even between being made and being locked.
 */
export function makeTokenFile(tokenFile: string, acl: AclOptions = {}): void {
  if ((acl.platform ?? process.platform) === "win32") ensureDir(path.dirname(tokenFile), acl);
  if (fs.existsSync(tokenFile)) return;
  fs.mkdirSync(path.dirname(tokenFile), { recursive: true, mode: 0o700 });
  writePrivate(tokenFile, crypto.randomBytes(32).toString("base64url"), acl); // 0600, or locked to the user's account on Windows
}

/** The socket file of a `unix:/path` bridge address, or undefined for an http one. */
export const socketOf = (url: string): string | undefined => (url.startsWith("unix:") ? url.slice("unix:".length) : undefined);

const MAX_ANSWER = 32 << 20;

/** One POST to the bridge: `http://host:port`, or `unix:/path` (a Linux host, where a container can't reach loopback). */
export function post(url: string, what: string, headers: Record<string, string>, body: string, timeoutMs: number): Promise<{ status: number; body: string; headers?: http.IncomingHttpHeaders }> {
  const socketPath = socketOf(url);
  const where = socketPath ? { socketPath, path: what } : (() => {
    const u = new URL(what, `${url}/`);
    return { host: u.hostname.replace(/^\[(.*)\]$/, "$1"), port: u.port || 80, path: u.pathname };
  })();
  return new Promise((resolve, reject) => {
    const req = http.request({ ...where, method: "POST", headers: { ...headers, "Content-Length": Buffer.byteLength(body) }, timeout: timeoutMs }, (res) => {
      const parts: Buffer[] = [];
      let size = 0;
      res.on("data", (b: Buffer) => {
        size += b.length;
        if (size > MAX_ANSWER) req.destroy(new Error("the bridge's answer is too big"));
        else parts.push(b);
      });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(parts).toString("utf8"), headers: res.headers }));
      res.on("error", reject);
    });
    req.on("timeout", () => req.destroy(new Error("the bridge didn't answer in time")));
    req.on("error", reject);
    req.end(body);
  });
}

/**
 * A request whose body is a stream (a push's pack), sent as it is read; the answer is JSON. For the shared repo's
 * pre-receive hook (src/shared_hook.ts).
 */
export function postStream(url: string, what: string, headers: Record<string, string>, body: NodeJS.ReadableStream, timeoutMs: number): Promise<{ status: number; body: string }> {
  const socketPath = socketOf(url);
  const where = socketPath ? { socketPath, path: what } : (() => {
    const u = new URL(what, `${url}/`);
    return { host: u.hostname.replace(/^\[(.*)\]$/, "$1"), port: u.port || 80, path: u.pathname };
  })();
  return new Promise((resolve, reject) => {
    const req = http.request({ ...where, method: "POST", headers: { ...headers, "Content-Type": "application/x-git-packfile" }, timeout: timeoutMs }, (res) => {
      const parts: Buffer[] = [];
      let size = 0;
      res.on("data", (b: Buffer) => {
        size += b.length;
        if (size > MAX_ANSWER) req.destroy(new Error("the bridge's answer is too big"));
        else parts.push(b);
      });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(parts).toString("utf8") }));
      res.on("error", reject);
    });
    req.on("timeout", () => req.destroy(new Error("the bridge didn't answer in time")));
    req.on("error", reject);
    body.on("error", (e: Error) => req.destroy(e));
    body.pipe(req);
  });
}

/** The project's work through the bridge, acting as the person at the keys. */
export class BridgeWork implements WorkProvider {
  readonly holder: string;
  readonly label = "the owner's computer, through the bridge";
  readonly #c: BridgeClient;
  constructor(c: BridgeClient) {
    this.#c = c;
    this.holder = `person:${loginName(c.person)}`;
  }
  async list(refs: string[]): Promise<Ion[]> {
    const { items } = await this.#c.call<{ items: Record<string, unknown>[] }>("/work/list", { refs });
    // Checked again here, and hung under their parents again.
    return tree((Array.isArray(items) ? items : []).map((i) => cleanIon(i)).filter((i): i is Ion => !!i));
  }
  async claim(id: string, minutes?: number): Promise<void> {
    await this.#c.call("/work/claim", { id, minutes });
  }
  async release(id: string): Promise<void> {
    await this.#c.call("/work/release", { id });
  }
  async move(id: string, state: State, next?: string): Promise<void> {
    await this.#c.call("/work/move", { id, state, next });
  }
  async open(title: string, refs: string[], state?: State, next?: string): Promise<string> {
    return (await this.#c.call<{ id: string }>("/work/open", { title, refs, state, next })).id;
  }
}

export class BridgeGitHub implements GitHubProvider {
  readonly repo: string;
  readonly #c: BridgeClient;
  constructor(c: BridgeClient, repo: string) {
    this.#c = c;
    this.repo = repo;
  }
  async list(): Promise<Thread[]> {
    return (await this.#c.call<{ threads: Thread[] }>("/github/list")).threads;
  }
  detail(t: Pick<Thread, "kind" | "number">): Promise<ThreadDetail> {
    return this.#c.call<ThreadDetail>("/github/detail", { kind: t.kind, number: t.number });
  }
  async fileBug(title: string, body: string): Promise<number> {
    return (await this.#c.call<{ number: number }>("/github/bug", { title, body })).number;
  }
  async comment(t: Pick<Thread, "kind" | "number">, body: string): Promise<void> {
    await this.#c.call("/github/comment", { kind: t.kind, number: t.number, body });
  }
}

export class BridgeEstimator implements Estimator {
  readonly #c: BridgeClient;
  readonly #cache = new Map<string, { at: number; value: Estimate }>();
  constructor(c: BridgeClient) {
    this.#c = c;
  }
  #key = (i: EstimateInput) => JSON.stringify([i.title, i.parts, i.files ?? null]);
  cached(i: EstimateInput): Estimate | undefined {
    const hit = this.#cache.get(this.#key(i));
    return hit && Date.now() - hit.at < 12 * 3600_000 ? hit.value : undefined;
  }
  async estimate(i: EstimateInput, fresh = false): Promise<Estimate> {
    const hit = fresh ? undefined : this.cached(i);
    if (hit) return hit;
    const { estimate } = await this.#c.call<{ estimate: Estimate }>("/buildtime/estimate", { ...i, fresh }).catch((e: Error & { status?: number }) => {
      throw e.status === 404 ? new Unavailable(e.message) : e;
    });
    this.#cache.set(this.#key(i), { at: Date.now(), value: estimate });
    if (this.#cache.size > 300) this.#cache.delete(this.#cache.keys().next().value as string);
    return estimate;
  }
}

// ---------- the repo mirror ----------

/** Settings that keep git from running anything a repo names: hooks, file monitors, external protocols. */
const SAFE_GIT = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=", "-c", "protocol.ext.allow=never", "-c", "protocol.file.allow=user"];

/**
 * Fetch the game repo and check out its default branch, in a folder the container mounts. `repo` is a GitHub repo
 * (owner/name, fetched with the owner's GitHub sign-in) or, for a team without GitHub, the full path of the host's own
 * checkout (fetched from that folder).
 */
export async function syncMirror(repo: string, dir: string, run = gitRun): Promise<string> {
  const local = path.isAbsolute(repo);
  if (local ? /[\0\r\n]/.test(repo) : !/^[\w.-]{1,100}\/[\w.-]{1,100}$/.test(repo)) throw new Error(local ? "not a folder" : "not a GitHub repo");
  // The owner's git, in a folder only the Mac writes (the container mounts it read-only), and still told to run no
  // hooks, monitors or helpers but gh's.
  const via = local ? SAFE_GIT : ["-c", "credential.helper=", "-c", "credential.helper=!gh auth git-credential", ...SAFE_GIT];
  const want = local ? repo : `https://github.com/${repo}.git`;
  if (!fs.existsSync(path.join(dir, ".git"))) {
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    // A local checkout is copied, not linked: the mirror shares no files with the owner's own repo.
    await run([...via, "clone", "--quiet", ...(local ? ["--no-hardlinks", "--", repo] : [want]), dir]);
  } else {
    // The game's source changed (local to GitHub, or a moved folder, with the same name): follow it in place. The
    // folder stays (the container is mounted on it); its origin, commits and checkout become the new game's. A marker
    // in .git says a repoint is under way, so one cut short (a failed fetch) is finished on the next sync, default
    // branch included. Files the old game's builds left that both games' .gitignore cover may stay: the container
    // only reads the tree, and the next build of the new game replaces what it uses.
    const pending = path.join(dir, ".git", "glassgames-repoint");
    const remotes = (await run([...SAFE_GIT, "-C", dir, "remote"]).catch(() => "")).split("\n").map((r) => r.trim());
    const have = remotes.includes("origin") ? (await run([...SAFE_GIT, "-C", dir, "config", "--get", "remote.origin.url"]).catch(() => "")).trim() : "";
    if (have !== want) {
      fs.writeFileSync(pending, `${want}\n`);
      await run([...SAFE_GIT, "-C", dir, "remote", remotes.includes("origin") ? "set-url" : "add", "origin", want]);
    }
    await run([...via, "-C", dir, "fetch", "--quiet", "--prune", "origin"]);
    if (fs.existsSync(pending)) {
      await run([...via, "-C", dir, "remote", "set-head", "origin", "--auto"]);
      fs.rmSync(pending, { force: true });
    }
  }
  const head = (await run([...SAFE_GIT, "-C", dir, "symbolic-ref", "--short", "refs/remotes/origin/HEAD"]).catch(() => "origin/main")).trim() || "origin/main";
  await run([...SAFE_GIT, "-C", dir, "checkout", "--quiet", "--force", "--detach", head]);
  // Files the container's builds left behind that git tracks nothing of, but not ignored outputs (bin, obj): a build
  // of the same commit then has nothing to redo.
  await run([...SAFE_GIT, "-C", dir, "clean", "--quiet", "-fd"]);
  return (await run([...SAFE_GIT, "-C", dir, "rev-parse", "HEAD"])).trim();
}

/**
 * Listen on a Unix socket, for a Linux host: its container can't reach the host's loopback, but it can mount this
 * socket's folder. The socket is 0600, so in the container only a user with the owner's uid (the studio, built with
 * STUDIO_UID) can connect: not the builder. A leftover socket is replaced; anything else at that path is refused.
 */
export async function listenOnSocket(server: http.Server, file: string, ready: () => void): Promise<void> {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o755 });
  const there = fs.lstatSync(file, { throwIfNoEntry: false });
  if (there && !there.isSocket()) throw new Error(`${file} exists and isn't a socket`);
  // A socket something still answers on (or is too busy to answer yet) is another bridge's: replacing it would cut
  // that one off. Only a socket nobody listens on is a leftover.
  const leftover = (e: NodeJS.ErrnoException) => e.code === "ECONNREFUSED" || e.code === "ENOENT";
  if (there && !(await post(`unix:${file}`, "/", {}, "", 1000).then(() => false, leftover))) throw new Error(`a bridge is already listening on ${file}`);
  if (there) fs.rmSync(file);
  const umask = process.umask(0o177);
  try {
    server.listen(file, () => {
      fs.chmodSync(file, 0o600);
      ready();
    });
  } finally {
    process.umask(umask);
  }
}

function gitRun(args: string[]): Promise<string> {
  return new Promise((resolve, reject) =>
    execFile("git", args, { timeout: 120_000, maxBuffer: 8 << 20, encoding: "utf8", env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1" } }, (err, stdout, stderr) =>
      err ? reject(new Error((stderr || err.message).trim().split("\n")[0].slice(0, 200))) : resolve(stdout),
    ),
  );
}

/**
 * Who may share changes into the shared repo: a dev or an owner among the host's people (`ggd host people`, the same
 * list the studio's door goes by), else hub.json's. Read each time, so a person removed can't push a minute later.
 */
export function mayShare(person: string, cfg: HubConfig, dir = hostDir()): boolean {
  const host = readState(dir).people;
  const people: Record<string, string> = Object.keys(host).length ? host : cfg.people;
  const role = people[person.toLowerCase()];
  return role === "dev" || role === "owner";
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const flag = (n: string) => (args.includes(n) ? args[args.indexOf(n) + 1] : undefined);
  // A Windows task (no console, no environment of its own): its log file and the config folder come as flags.
  const logFile = flag("--log");
  if (logFile) logToFile(path.resolve(logFile));
  const configHome = flag("--config-home");
  if (configHome && path.isAbsolute(configHome)) process.env.XDG_CONFIG_HOME = configHome;
  const cfg: HubConfig = loadConfig(flag("--config") ?? defaultConfig());
  if (!cfg.project) {
    console.error("hub.json has no project: the bridge has nothing to serve.");
    process.exit(1);
  }
  // The token the container holds: made once, kept in a file only the owner can read.
  const tokenFile = flag("--token-file") ?? path.join(cfg.dataDir, "bridge.token");
  try {
    makeTokenFile(tokenFile);
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
  // A token file a crash left empty would let "Bearer " in; one others can read isn't a secret.
  const token = fs.readFileSync(tokenFile, "utf8").trim();
  if (token.length < 32) {
    console.error(`${tokenFile} holds no usable token: delete it and start the bridge again to make a new one.`);
    process.exit(1);
  }
  if (process.platform === "win32") {
    // No mode bits here: the file is locked to the user's account at every start (a file someone loosened is made
    // right again). If that can't be done the token is not a secret, so the bridge doesn't start.
    try {
      restrictToUser(tokenFile);
    } catch (e) {
      console.error(`${(e as Error).message} (rotate the token: delete it, restart the bridge and the container).`);
      process.exit(1);
    }
  } else if (fs.statSync(tokenFile).mode & 0o077) {
    console.error(`${tokenFile} can be read by others: chmod 600 it (and rotate it: delete it, restart the bridge and the container).`);
    process.exit(1);
  }
  const mirror = flag("--mirror");
  const game = (() => {
    try {
      return gameOf(cfg);
    } catch (e) {
      if (mirror) console.error(`mirror: none (${(e as Error).message})`);
      return undefined;
    }
  })();
  // A game without GitHub that has a shared repo: the studio serves fetches from a read-only copy of it beside the
  // build checkout (NAME.git in the mirror folder), and the bridge applies pushes to it.
  const served = game?.shared && mirror ? `${path.resolve(mirror)}.git` : undefined;
  const label = game ? (game.github ?? `${game.name} (local)`) : "";
  // The studio's other games are mirrored beside the first, each in a folder of its own named for the game.
  const others = mirror ? mirrorGames(cfg).filter((m) => m.game.name !== game?.name).map((m) => ({ ...m.game, dir: path.join(path.dirname(path.resolve(mirror)), m.game.name) })) : [];
  // One sync at a time: a push, a moved branch and the minute can all ask at once.
  const sync = oneAtATime(async () => {
    if (!game || !mirror) return;
    try {
      if (served) await syncServed(game.local!, served);
      const sha = await syncMirror(game.github ?? game.local!, path.resolve(mirror));
      console.log(`mirror: ${label} at ${sha.slice(0, 7)}`);
      recordMirror(label, sha); // for `ggd host status`
    } catch (e) {
      console.error(`mirror: ${(e as Error).message}`);
    }
    for (const o of others) {
      try {
        if (o.shared) await syncServed(o.local!, `${o.dir}.git`);
        const sha = await syncMirror(o.github ?? o.local!, o.dir);
        console.log(`mirror: ${o.github ?? `${o.name} (local)`} at ${sha.slice(0, 7)}`);
      } catch (e) {
        console.error(`mirror: ${o.name}: ${(e as Error).message}`);
      }
    }
  });
  // One bridge answers for every game: each has its own project, work, GitHub repo and estimates; only the first game's
  // shared repo is served through the studio's door.
  const server = createGamesBridge(token, bridgeGamesOf(cfg).map((g, i) => {
    const gc = withGame(cfg, g.id);
    return {
      id: g.id,
      deps: {
        refs: g.refs,
        token,
        work: workFor(gc),
        ...(g.github ? { github: new GitHubCli(g.github) } : {}),
        estimator: new BuildTime({ ...g.buildtime, cacheFile: path.join(cfg.dataDir, i === 0 ? "buildtime.json" : `buildtime-${g.id}.json`) }),
        log: (l: string) => console.error(l),
        ...(i === 0 && game?.shared ? { shared: { bare: game.local!, mayPush: (p: string) => mayShare(p, cfg), after: sync } } : {}),
        join: (k: Knock) => knockHere(k),
      },
    };
  }));
  const socket = flag("--socket");
  if (socket) {
    listenOnSocket(server, path.resolve(socket), () => console.log(`bridge: unix:${path.resolve(socket)} (token in ${tokenFile})`)).catch((e: Error) => {
      console.error(`bridge: ${e.message}`);
      process.exit(1);
    });
  } else {
    const port = Number(flag("--port") ?? 8791);
    server.listen(port, "127.0.0.1", () => console.log(`bridge: http://127.0.0.1:${port}/ (token in ${tokenFile})`));
  }
  if (game?.shared) for (const n of sweepIncoming(game.local!)) console.error(`shared: removed ${n}, left by a stopped bridge`);
  if (game && mirror) {
    void sync();
    setInterval(() => void sync(), 60_000);
    // The host's own saves reach co-devs at once, not at the next minute.
    if (served) watchShared(game.local!, () => void sync(), 300, (l) => console.error(l));
  }
  // As the GlassGames service it also keeps the shared studio's container up, once `ggd host up` has asked it to.
  startSupervisor({ config: path.resolve(flag("--config") ?? defaultConfig()) });
}
