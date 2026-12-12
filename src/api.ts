// The asset API under /api/sources/:id/, for the hub's page. Every route is a read for a signed-in person (the
// server checks who's asking before it gets here); building at a commit is queued and capped in src/sources.ts.
//
//   manifest?at=REF        the asset manifest (gzip), now or at a commit
//   commits                recent commits of the source's repo, for the pickers
//   checks?at=REF          asset checks
//   diff?from=REF&to=REF   what changed (to: leave out for uncommitted changes)
//   diffshot?from&to&asset&frame&plate&zoom      before · after · what changed, as PNG
//   shot?asset&frame&plate&zoom&strip&mirror&at  a frame, strip or scene moment, as PNG
//   events                 server-sent events: "built" when the source's files change and its art is rebuilt
import fs from "node:fs";
import type http from "node:http";
import { diffAssets, diffPicture } from "./core/diff.ts";
import { lintAssets } from "./core/lint.ts";
import { load } from "./core/load.ts";
import { shot } from "./core/shot.ts";
import { atLeast, type Role } from "./config.ts";
import { RunError, runCapped } from "./run.ts";
import type { Sources } from "./sources.ts";
import { PictureTooBig, png } from "./view/draw.ts";

type Send = (status: number, body: string | Buffer, type?: string, extra?: Record<string, string>) => void;

const ASSET = /^[\w./:-]{1,140}$/;
const int = (v: string | null, lo: number, hi: number): number | undefined => {
  if (v === null || !/^\d{1,6}$/.test(v)) return undefined;
  return Math.max(lo, Math.min(hi, Number(v)));
};
const ref = (v: string | null): string | undefined => (v ? v : undefined);

// ---------- live rebuilds ----------

const MAX_LISTENERS = 64;
const MAX_PER_PERSON = 6;
const watchers = new Map<string, { watcher: fs.FSWatcher; listeners: Set<http.ServerResponse>; timer?: NodeJS.Timeout }>();
let listenerCount = 0;
const perPerson = new Map<string, number>();

function subscribe(sources: Sources, id: string, res: http.ServerResponse, head: Record<string, string>, who: string): void {
  if (listenerCount >= MAX_LISTENERS || (perPerson.get(who) ?? 0) >= MAX_PER_PERSON) {
    res.writeHead(503, { ...head, "Content-Type": "text/plain" });
    return void res.end("Too many live views open.");
  }
  const src = sources.find(id)!;
  let w = watchers.get(id);
  if (!w) {
    const listeners = new Set<http.ServerResponse>();
    const skip = /(^|[/\\])(\.git|node_modules|dist|build|bin|obj)([/\\]|$)/;
    const watcher = fs.watch(src.repo, { recursive: true }, (_e, file) => {
      if (!file || skip.test(String(file))) return;
      const entry = watchers.get(id);
      if (!entry) return;
      clearTimeout(entry.timer);
      entry.timer = setTimeout(async () => {
        try {
          const built = await sources.manifest(id, { fresh: true });
          for (const r of entry.listeners) r.write(`event: built\ndata: ${JSON.stringify({ commit: built.commit, builtAt: built.builtAt })}\n\n`);
        } catch (e) {
          const message = e instanceof RunError ? e.message : "the rebuild failed";
          for (const r of entry.listeners) r.write(`event: failed\ndata: ${JSON.stringify({ message })}\n\n`);
        }
      }, 800);
    });
    // A watcher can fail (too many open files, the folder removed): end its live views instead of crashing.
    watcher.on("error", () => {
      const entry = watchers.get(id);
      if (!entry) return;
      clearTimeout(entry.timer);
      watchers.delete(id);
      for (const r of entry.listeners) r.end();
    });
    w = { watcher, listeners };
    watchers.set(id, w);
  }
  res.writeHead(200, { ...head, "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive" });
  res.write(": live\n\n");
  w.listeners.add(res);
  listenerCount++;
  perPerson.set(who, (perPerson.get(who) ?? 0) + 1);
  const ping = setInterval(() => res.write(": ping\n\n"), 25_000);
  res.on("close", () => {
    clearInterval(ping);
    listenerCount--;
    const left = (perPerson.get(who) ?? 1) - 1;
    if (left > 0) perPerson.set(who, left);
    else perPerson.delete(who);
    const entry = watchers.get(id);
    if (!entry) return;
    entry.listeners.delete(res);
    if (entry.listeners.size === 0) {
      clearTimeout(entry.timer);
      entry.watcher.close();
      watchers.delete(id);
    }
  });
}

/** Handle /api/sources/:id/:what. Returns false when the path isn't one of these. */
export async function sourceApi(sources: Sources, id: string, what: string, q: URLSearchParams, res: http.ServerResponse, send: Send, head: Record<string, string>, person: { login: string; role: Role }): Promise<boolean> {
  const json = (v: unknown) => send(200, JSON.stringify(v), "application/json; charset=utf-8");
  const pngOut = (b: Buffer) => send(200, b, "image/png");
  const at = ref(q.get("at"));
  // Building a commit not built before costs minutes of CPU: viewers read what's built, devs build.
  const opts = { build: atLeast(person.role, "dev") };
  const picture = (make: () => Buffer) => {
    try {
      pngOut(make());
    } catch (e) {
      if (e instanceof PictureTooBig) send(413, e.message);
      else if (e instanceof Error && /^No asset|^Plate|^No plate|heading/.test(e.message)) send(404, e.message.slice(0, 200));
      // Anything else is the hub's own fault: logged with a reference by the server.
      else throw e;
    }
  };
  switch (what) {
    case "events":
      subscribe(sources, id, res, head, person.login);
      return true;
    case "commits": {
      const src = sources.find(id)!;
      const out = await runCapped(["git", "--no-optional-locks", "-C", src.repo, "log", "-n", "40", "--date=short", "--format=%H%x09%ad%x09%s"], src.repo, { timeoutMs: 15_000, maxBytes: 1 << 20 });
      const commits = out
        .split("\n")
        .filter(Boolean)
        .map((l) => l.split("\t"))
        .filter((p) => /^[0-9a-f]{40}$/.test(p[0] ?? ""))
        .map(([sha, date, subject]) => ({ sha, date, subject: (subject ?? "").slice(0, 120) }));
      json({ commits });
      return true;
    }
    case "checks": {
      const { assets, manifest, built } = await load(sources, id, at, opts);
      json({ commit: built.commit, findings: lintAssets(assets, manifest.palette) });
      return true;
    }
    case "diff": {
      const from = ref(q.get("from")) ?? "HEAD";
      const to = ref(q.get("to"));
      const before = await load(sources, id, from, opts);
      const after = await load(sources, id, to, opts);
      json({ from: before.built.commit, to: after.built.commit, ...diffAssets(before.assets, after.assets, before.manifest.palette, after.manifest.palette) });
      return true;
    }
    case "diffshot": {
      const asset = q.get("asset") ?? "";
      if (!ASSET.test(asset)) return send(400, "asset?"), true;
      const before = await load(sources, id, ref(q.get("from")) ?? "HEAD", opts);
      const after = await load(sources, id, ref(q.get("to")), opts);
      picture(() => {
        const pic = diffPicture(before.assets, after.assets, asset, int(q.get("frame"), 1, 100_000) ?? 1, int(q.get("plate"), 0, 15) ?? 0, int(q.get("zoom"), 1, 8) ?? 3);
        if (!pic) throw new Error("No asset on either side");
        return png(pic);
      });
      return true;
    }
    case "shot": {
      const asset = q.get("asset") ?? "";
      if (!ASSET.test(asset)) return send(400, "asset?"), true;
      const { assets } = await load(sources, id, at, opts);
      picture(() => png(shot(assets, asset, { frame: int(q.get("frame"), 1, 100_000), plate: int(q.get("plate"), 0, 15), zoom: int(q.get("zoom"), 1, 8), strip: q.get("strip") === "1", mirror: q.get("mirror") === "1" }).pic));
      return true;
    }
    default:
      return false;
  }
}
