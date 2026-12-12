// The hub's web server: the viewers' page and the API behind it.
//
//   node src/server.ts [--config hub.json]
//
// Every request but /healthz is tied to a person (src/identity.ts) before anything else happens, and only the
// host names in hub.json are answered.
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import zlib from "node:zlib";
import { BridgeClient, BridgeWork } from "./bridge.ts";
import { atLeast, loadConfig, type HubConfig } from "./config.ts";
import { defaultConfig, packaged, readAsset } from "./self.ts";
import { makeIdentify, plainAddress, tailscaleWhois, type Identify, type Person } from "./identity.ts";
import { sourceApi } from "./api.ts";
import { RunError } from "./run.ts";
import { Sources } from "./sources.ts";
import { FeatureDump, FileFeedback, localName, type Feature } from "./project/features.ts";
import { isWorkId } from "./project/ids.ts";
import { Unavailable, type Ion, type WorkProvider } from "./project/provider.ts";
import { workProvider, workRefs } from "./project/work.ts";

const WEB = path.resolve(import.meta.dirname, "../web");
const TYPES: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png" };
const SECURITY_HEADERS: Record<string, string> = {
  "Content-Security-Policy": "default-src 'self'; img-src 'self' data: blob:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
};

export interface HubDeps {
  cfg: HubConfig;
  identify: Identify;
  sources: Sources;
  /** The project's work, whatever provider holds it; the Work tab shows when there is one. */
  work?: WorkProvider;
  /** The Feature Dump, when hub.json has a project. */
  features?: FeatureDump;
  log?: (line: string) => void;
}

type Res = http.ServerResponse;

function send(res: Res, status: number, body: string | Buffer, type = "text/plain; charset=utf-8", extra: Record<string, string> = {}): void {
  res.writeHead(status, { ...SECURITY_HEADERS, "Content-Type": type, "Cache-Control": "no-store", ...extra });
  res.end(body);
}
const json = (res: Res, status: number, v: unknown) => send(res, status, JSON.stringify(v), "application/json; charset=utf-8");

/** The host name a request was sent to, without its port. */
function hostOf(req: http.IncomingMessage): string {
  const h = (req.headers.host ?? "").toLowerCase();
  return h.startsWith("[") ? h.slice(0, h.indexOf("]") + 1) : h.split(":")[0];
}

/** A small JSON body, or a RunError: declared as JSON, at most `max` bytes, and an object. */
function readJson(req: http.IncomingMessage, res: Res, max = 8192): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    // Past the limit, the connection closes once the answer is sent: the rest of the body is never waited for.
    const tooBig = () => {
      res.setHeader("Connection", "close");
      reject(new RunError("that's too long", `body over ${max} bytes`, 413));
    };
    if (!/^application\/json\b/i.test(String(req.headers["content-type"] ?? ""))) return reject(new RunError("send JSON (Content-Type: application/json)", "body not declared as JSON", 415));
    if (Number(req.headers["content-length"] ?? 0) > max) return tooBig();
    let size = 0;
    const parts: Buffer[] = [];
    // Past the limit the rest is read and dropped (never kept), so the answer can still be sent; Node closes the
    // connection after it.
    req.on("data", (b: Buffer) => {
      size += b.length;
      if (size > max) tooBig();
      else parts.push(b);
    });
    req.on("end", () => {
      if (size > max) return;
      try {
        const v = JSON.parse(Buffer.concat(parts).toString("utf8")) as unknown;
        if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("not an object");
        resolve(v as Record<string, unknown>);
      } catch {
        reject(new RunError("send a JSON object", "bad JSON body", 400));
      }
    });
    req.on("error", reject);
  });
}

/** Changes to the Feature Dump each person may make in a minute. */
const CHANGES_A_MINUTE = 30;

/** What a person sees of a feature: everything but other people's raw log. */
const featureView = (f: Feature) => ({ id: f.id, title: f.title, pitch: f.pitch, state: f.state, by: f.by, updatedAt: f.updatedAt, likes: f.likes, dislikes: f.dislikes, mine: f.mine, likedBy: f.likedBy, dislikedBy: f.dislikedBy, comments: f.comments, theme: { id: f.placement.theme.id, name: f.placement.theme.name, chosen: f.placement.chosen, because: f.placement.because } });

/** A POST must come from the hub's own page. */
function sameOrigin(req: http.IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (!origin) return false;
  try {
    return new URL(origin).host.toLowerCase() === (req.headers.host ?? "").toLowerCase();
  } catch {
    return false;
  }
}

function serveStatic(res: Res, raw: string): void {
  let rel: string;
  try {
    rel = decodeURIComponent(raw);
  } catch {
    return send(res, 404, "Not found");
  }
  if (packaged) {
    // A single executable holds the web files as assets, under exactly these names.
    const body = rel.includes("\0") ? undefined : readAsset(`web/${rel}`);
    return body && TYPES[path.extname(rel)] ? send(res, 200, body, TYPES[path.extname(rel)]) : send(res, 404, "Not found");
  }
  const file = path.resolve(WEB, rel);
  if (rel.includes("\0") || !file.startsWith(WEB + path.sep) || !TYPES[path.extname(file)]) return send(res, 404, "Not found");
  fs.readFile(file, (err, body) => (err ? send(res, 404, "Not found") : send(res, 200, body, TYPES[path.extname(file)])));
}

/** What the web board shows of an item: the flat list, with only the refs that say where the work is. */
function boardItems(tree: Ion[]): unknown[] {
  const flat = tree.flatMap(function walk(i: Ion): Ion[] {
    return [i, ...i.children.flatMap(walk)];
  });
  return flat
    .map((i) => ({ id: i.id, title: i.title, state: i.state, nextAction: i.nextAction, updatedAt: i.updatedAt, holders: i.holders.map((h) => ({ holder: h.holder, until: h.until })), refs: i.refs.filter((r) => /^(repo|phase|file|host|card):/.test(r)) }))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export function createHub({ cfg, identify, sources, work, features, log = (l) => console.error(l) }: HubDeps): http.Server {
  const hostnames = new Set(cfg.hostnames);
  const changes = new Map<string, number[]>();
  /** Whether this person may make one more change now (a sliding minute). */
  const mayChange = (login: string): boolean => {
    const now = Date.now();
    const recent = (changes.get(login) ?? []).filter((t) => now - t < 60_000);
    if (recent.length >= CHANGES_A_MINUTE) return changes.set(login, recent), false;
    recent.push(now);
    changes.set(login, recent);
    if (changes.size > 1000) for (const [k, v] of changes) if (!v.some((t) => now - t < 60_000)) changes.delete(k);
    return true;
  };
  const server = http.createServer(async (req, res) => {
    let person: Person | undefined;
    try {
      // Only origin-form targets ("/path"): no absolute URLs, no "//host" that a URL parser would read as a host.
      const target = req.url ?? "";
      if (!target.startsWith("/") || target.startsWith("//") || target.includes("\\")) return send(res, 400, "Bad request");
      const url = new URL(target, "http://hub.invalid");
      if (!hostnames.has(hostOf(req))) return send(res, 421, "This hub doesn't answer to that host name.");
      if (url.pathname === "/healthz") return send(res, 200, "ok");

      // Who is asking, from the connection itself (never from the request's headers).
      person = await identify(req.socket.remoteAddress);
      if (!person) {
        return send(res, 403, "You're not on this hub's list. Ask its owner to add your Tailscale login.");
      }

      if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) return serveStatic(res, "index.html");
      if (req.method === "GET" && url.pathname.startsWith("/web/")) return serveStatic(res, url.pathname.slice(5));
      if (req.method === "GET" && url.pathname === "/api/me") return json(res, 200, { ...person, hub: cfg.name });
      if (req.method === "GET" && url.pathname === "/api/sources") return json(res, 200, sources.list());
      if (req.method === "GET" && url.pathname === "/api/work") {
        if (!work) return json(res, 404, { error: "This hub has no work board." });
        const refs = workRefs(cfg);
        try {
          return json(res, 200, { from: work.label ?? "the hub's work source", refs, ions: boardItems(await work.list(refs)) });
        } catch (e) {
          // A provider that isn't set up (GlassWitness or a connector missing) says so in a line; the rest of the hub is fine.
          if (e instanceof Unavailable) return json(res, 503, { error: e.message });
          throw e;
        }
      }

      // The Feature Dump: everyone reads it, likes and comments; devs add ideas. Writes only from the hub's own page
      // (or a client that says it is, with the hub's Origin: never a page on another site).
      if (url.pathname === "/api/features" || url.pathname.startsWith("/api/features/")) {
        if (!features) return json(res, 404, { error: "This hub has no Feature Dump (no project in hub.json)." });
        // The owner at this computer is the same person as in the studio and on the tailnet.
        const voter = person.via === "local" ? localName(cfg) : person.login;
        try {
          if (req.method === "GET" && url.pathname === "/api/features") return json(res, 200, { me: voter, features: (await features.list(voter)).map(featureView) });
        } catch (e) {
          if (e instanceof Unavailable) return json(res, 503, { error: e.message });
          throw e;
        }
        if (req.method !== "POST") return json(res, 405, { error: "GET the list, POST to change it" });
        if (!sameOrigin(req)) return json(res, 403, { error: "Changes only from the hub's own page." });
        if (!mayChange(voter)) return json(res, 429, { error: `At most ${CHANGES_A_MINUTE} changes a minute: try again shortly.` });
        if (url.pathname === "/api/features") {
          if (!atLeast(person.role, "dev")) return json(res, 403, { error: "Adding ideas needs the dev role; you can like and comment." });
          const b = await readJson(req, res);
          if (typeof b.title !== "string") return json(res, 400, { error: "title?" });
          return json(res, 200, { id: await features.add(b.title, voter, typeof b.pitch === "string" ? b.pitch : "") });
        }
        const m = /^\/api\/features\/([\w:.-]{1,100})\/(vote|comments)$/.exec(url.pathname);
        if (!m || !isWorkId(m[1])) return json(res, 404, { error: "no such feature" });
        const b = await readJson(req, res);
        try {
          if (m[2] === "vote") {
            if (b.vote !== 1 && b.vote !== -1 && b.vote !== 0) return json(res, 400, { error: "vote is 1, -1 or 0" });
            await features.vote(m[1], voter, b.vote);
          } else {
            if (typeof b.text !== "string") return json(res, 400, { error: "text?" });
            await features.comment(m[1], voter, b.text);
          }
        } catch (e) {
          // Unknown ids, empty comments, a full log or quota: the person's mistake, said plainly.
          if (e instanceof Error && /^(no such feature|not a feature id|say something|this feature has had|you've)/.test(e.message)) return json(res, 400, { error: e.message });
          throw e;
        }
        const f = (await features.list(voter)).find((x) => x.id === m[1]);
        return json(res, 200, f ? featureView(f) : {});
      }

      const sub = /^\/api\/sources\/([a-z0-9-]{1,40})\/(events|commits|checks|diff|diffshot|shot)$/.exec(url.pathname);
      if (sub && req.method === "GET") {
        if (!sources.find(sub[1])) return json(res, 404, { error: `no source ${sub[1]}` });
        await sourceApi(sources, sub[1], sub[2], url.searchParams, res, (status, body, type, extra) => send(res, status, body, type, extra), SECURITY_HEADERS, person);
        return;
      }
      const m = /^\/api\/sources\/([a-z0-9-]{1,40})\/(manifest|rebuild)$/.exec(url.pathname);
      if (m) {
        const [, id, what] = m;
        if (!sources.find(id)) return json(res, 404, { error: `no source ${id}` });
        if (what === "rebuild") {
          if (req.method !== "POST") return json(res, 405, { error: "POST only" });
          if (!sameOrigin(req)) return json(res, 403, { error: "Rebuild only from the hub's own page." });
          if (!atLeast(person.role, "dev")) return json(res, 403, { error: "Rebuilding needs the dev role." });
        } else if (req.method !== "GET") return json(res, 405, { error: "GET only" });
        const at = what === "manifest" ? url.searchParams.get("at") : null;
        const built = at ? await sources.manifestAt(id, at, { build: atLeast(person.role, "dev") }) : await sources.manifest(id, { force: what === "rebuild" });
        const head = { ...SECURITY_HEADERS, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Source-Commit": built.commit, "X-Built-At": built.builtAt };
        if (/\bgzip\b/.test(String(req.headers["accept-encoding"] ?? ""))) {
          res.writeHead(200, { ...head, "Content-Encoding": "gzip", Vary: "Accept-Encoding" });
          return void res.end(built.gz);
        }
        // Unpacked as it streams, so one client can't block the hub.
        res.writeHead(200, head);
        const gunzip = zlib.createGunzip();
        gunzip.on("error", () => res.destroy());
        gunzip.pipe(res);
        gunzip.end(built.gz);
        return;
      }
      return send(res, 404, "Not found");
    } catch (err) {
      // The detail (commands, paths, a program's errors) goes to the log, and to devs; everyone else gets a reference.
      const ref = crypto.randomBytes(4).toString("hex");
      const detail = err instanceof RunError ? err.detail : (err as Error).stack ?? String(err);
      // As JSON, so a program's stderr can't forge extra log lines.
      log(`[${ref}] ${JSON.stringify({ method: req.method, url: req.url, detail })}`);
      const message = err instanceof RunError ? err.message : "something went wrong";
      const body = person && atLeast(person.role, "dev") ? { error: message, ref, detail: detail.slice(0, 1500) } : { error: message, ref };
      if (!res.headersSent) json(res, err instanceof RunError ? err.status : 500, body);
      else res.destroy();
    }
  });
  // A request (headers and body) must arrive within half a minute: slow senders can't hold connections. The live
  // event streams are answers, not requests, so they aren't cut.
  server.requestTimeout = 30_000;
  server.headersTimeout = 20_000;
  return server;
}

/** This machine's own tailnet addresses, so programs here can't pass as the machine's owner. */
function tailnetSelf(): Set<string> {
  try {
    const out = execFileSync(process.env.TAILSCALE_BIN ?? "tailscale", ["ip"], { timeout: 3000, encoding: "utf8" });
    return new Set(out.split(/\s+/).map((a) => plainAddress(a)).filter((a): a is string => !!a));
  } catch {
    return new Set();
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const flag = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
  const cfg = loadConfig(flag("--config") ?? defaultConfig());
  const self = tailnetSelf();
  if (!cfg.localOwner && self.size === 0) {
    // Without them, a program on this machine would pass as the machine's owner. Fail closed.
    console.error("Can't learn this machine's tailnet addresses (tailscale ip failed). Not starting.");
    process.exit(1);
  }
  const identify = makeIdentify(cfg, tailscaleWhois(), { selfAddresses: self });
  // A hub in the shared container reaches the project's work through the bridge, like its studio does; else the hub's own provider.
  const bridge = cfg.shared ? new BridgeClient(cfg.shared.bridge, fs.readFileSync(cfg.shared.tokenFile, "utf8").trim(), "web-hub") : undefined;
  const work = bridge ? new BridgeWork(bridge) : cfg.work || cfg.project ? workProvider(cfg) : undefined;
  const features = cfg.project && work ? new FeatureDump(work, new FileFeedback(path.join(cfg.dataDir, "features")), cfg.project.refs) : undefined;
  const server = createHub({ cfg, identify, sources: new Sources(cfg), ...(work ? { work } : {}), ...(features ? { features } : {}) });
  server.listen(cfg.port, cfg.host, () => {
    const a = server.address();
    const port = typeof a === "object" && a ? a.port : cfg.port;
    console.log(`${cfg.name}: http://${cfg.host.includes(":") ? `[${cfg.host}]` : cfg.host}:${port}/ (${cfg.sources.length} source${cfg.sources.length === 1 ? "" : "s"}${cfg.localOwner ? ", this computer is the owner" : ""})`);
  });
}
