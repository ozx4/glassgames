// The runner: in the shared studio's container, every program the hub starts goes through here.
//
//   node src/runner.ts --socket /run/hub/runner.sock --user builder --allow /data/src --allow /tmp
//
// It runs as root, so it can start programs as the unprivileged `builder` user and stop them, and nothing else can.
// The builder can't read the bridge's token or the hub's data, and the container's firewall keeps it off the owner's
// Mac and local network. The studio sessions (user `studio`) ask over a socket only their group can open; every
// request is a command, a folder under an allowed root, and the caps (time, output) the hub would have used.
//
// It also keeps each source's checkout fresh: a clone, owned by the builder, of the read-only mirror the owner's Mac
// fetches. So nothing the studio runs ever executes in a folder the builds can write to (git reads a repo's own
// settings, so a build could plant some for the next `git status`), and nothing in the container can write to the
// mirror the Mac's git uses.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { RunError, runCapped } from "./run.ts";

export interface RunnerOptions {
  /** The unprivileged user's ids. */
  as: { uid: number; gid: number };
  /** Folders a command may run in. */
  allow: string[];
}

/**
 * One command at a time, so that when one ends every process its user has left can be ended too (a build that
 * daemonizes or leaves its process group doesn't outlive it). The checkouts' syncs take the same turn.
 */
let turn: Promise<unknown> = Promise.resolve();
export function inTurn<T>(job: () => Promise<T>): Promise<T> {
  const next = turn.catch(() => undefined).then(job);
  turn = next.catch(() => undefined);
  return next;
}

/** Check one request: a list of short strings, a folder under an allowed root, caps within reason. */
export function checkRequest(raw: unknown, allow: string[]): { cmd: string[]; cwd: string; timeoutMs: number; maxBytes: number; mode: "text" | "hash" } {
  const r = raw as Record<string, unknown>;
  if (!r || typeof r !== "object") throw new RunError("bad request", "not an object", 400);
  const cmd = r.cmd;
  if (!Array.isArray(cmd) || cmd.length === 0 || cmd.length > 200 || !cmd.every((a) => typeof a === "string" && a.length <= 4096 && !a.includes("\0"))) throw new RunError("bad request", "cmd", 400);
  if (typeof r.cwd !== "string" || !path.isAbsolute(r.cwd)) throw new RunError("bad request", "cwd", 400);
  let cwd: string;
  try {
    cwd = fs.realpathSync(r.cwd);
  } catch {
    throw new RunError("bad request", "no such folder", 400);
  }
  if (!allow.some((root) => cwd === root || cwd.startsWith(root + path.sep))) throw new RunError("bad request", `not under an allowed folder: ${cwd}`, 403);
  const timeoutMs = Math.min(600_000, Math.max(1_000, Number(r.timeoutMs) || 60_000));
  const mode = r.mode === "hash" ? "hash" : "text";
  // Output that comes back is held in the runner's memory: at most 64 MiB of it (a hash streams, so it may read more).
  const maxBytes = Math.min(mode === "hash" ? 512 << 20 : 64 << 20, Math.max(1024, Number(r.maxBytes) || 1 << 20));
  return { cmd: cmd as string[], cwd, timeoutMs, maxBytes, mode };
}

export function createRunner(o: RunnerOptions): net.Server {
  const allow = o.allow.map((a) => fs.realpathSync(a));
  let waiting = 0;
  // Half-open: a request ends the client's side, and the answer still goes back on ours.
  const server = net.createServer({ allowHalfOpen: true }, (c) => {
    // A request must arrive within a minute; then the connection waits as long as its command takes.
    c.setTimeout(60_000, () => c.destroy());
    let buf = "";
    c.setEncoding("utf8");
    c.on("data", (d: string) => {
      buf += d;
      if (buf.length > 1 << 20) c.destroy();
    });
    c.on("error", () => undefined);
    c.on("end", async () => {
      const answer = (v: unknown) => c.end(JSON.stringify(v));
      let req: ReturnType<typeof checkRequest>;
      try {
        req = checkRequest(JSON.parse(buf.split("\n")[0] ?? ""), allow);
      } catch (e) {
        return answer({ error: e instanceof RunError ? e.message : "bad request", detail: e instanceof RunError ? e.detail : "", status: 400 });
      }
      c.setTimeout(0);
      // A short queue: past it, the hub is busy; a request that waited longer than its own time limit isn't run.
      if (waiting >= 8) return answer({ error: "the hub is busy: try again in a minute", detail: `${waiting} commands waiting`, status: 503 });
      const arrived = Date.now();
      waiting++;
      try {
        answer({
          out: await inTurn(() => {
            waiting--;
            if (Date.now() - arrived > req.timeoutMs) throw new RunError("the hub is busy: try again in a minute", "waited longer than the command's time limit", 503);
            return runCapped(req.cmd, req.cwd, { timeoutMs: req.timeoutMs, maxBytes: req.maxBytes, mode: req.mode, as: o.as });
          }),
        });
      } catch (e) {
        const err = e instanceof RunError ? e : new RunError("the command failed", (e as Error).message);
        answer({ error: err.message, detail: err.detail, status: err.status });
      }
    });
  });
  // Few at once: each holds its answer in memory until it's sent.
  server.maxConnections = 16;
  return server;
}

/**
 * Keep a source's checkout a fresh clone of the mirror, as the builder. The checkout's folder is made by the
 * entrypoint, the builder's, inside a folder root owns: the builder can't swap it for a link, and nothing here runs as
 * root on it.
 */
export async function syncCheckout(mirror: string, checkout: string, as: { uid: number; gid: number }): Promise<void> {
  const st = fs.lstatSync(checkout);
  if (!st.isDirectory() || st.uid !== as.uid) throw new Error(`${checkout} isn't the builder's own folder`);
  const git = (args: string[]) => inTurn(() => runCapped(["git", ...args], checkout, { timeoutMs: 120_000, maxBytes: 1 << 20, as }));
  if (!fs.existsSync(path.join(checkout, ".git"))) await git(["-c", `safe.directory=${mirror}`, "clone", "--quiet", "--no-hardlinks", mirror, "."]);
  await git(["-c", `safe.directory=${mirror}`, "fetch", "--quiet", "--prune", "origin", "+HEAD:refs/heads/mirror-head", "+refs/remotes/origin/*:refs/remotes/origin/*"]);
  await git(["checkout", "--quiet", "--force", "--detach", "mirror-head"]);
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const flag = (n: string) => (args.includes(n) ? args[args.indexOf(n) + 1] : undefined);
  const user = flag("--user") ?? "builder";
  const ids = { uid: Number(execFileSync("id", ["-u", user], { encoding: "utf8" }).trim()), gid: Number(execFileSync("id", ["-g", user], { encoding: "utf8" }).trim()) };
  const socket = flag("--socket") ?? "/run/hub/runner.sock";
  const allow = args.flatMap((a, i) => (args[i - 1] === "--allow" ? [a] : []));
  fs.rmSync(socket, { force: true });
  const server = createRunner({ as: ids, allow });
  server.listen(socket, () => {
    // Only the studio's group may ask.
    fs.chmodSync(socket, 0o660);
    execFileSync("chgrp", [flag("--group") ?? "studio", socket]);
    console.log(`runner: ${socket}, running commands as ${user}`);
  });
  // Each mirror's clone, fresh every minute.
  const pairs = args.flatMap((a, i) => (args[i - 1] === "--sync" ? [a.split("=")] : []));
  let syncing = false;
  const sync = async () => {
    // One sync at a time: a slow one isn't joined by the next tick's.
    if (syncing) return;
    syncing = true;
    for (const [mirror, checkout] of pairs) await syncCheckout(mirror, checkout, ids).catch((e) => console.error(`sync ${checkout}: ${(e as Error).message}`));
    syncing = false;
  };
  // Homes a crash left in /tmp go (as the builder, whose they are).
  void inTurn(() => runCapped(["/usr/bin/find", "/tmp", "-maxdepth", "1", "-name", "hub-run-*", "-user", user, "-mmin", "+60", "-exec", "rm", "-rf", "{}", "+"], "/tmp", { timeoutMs: 60_000, maxBytes: 1 << 16, as: ids })).catch(() => undefined);
  void sync();
  setInterval(() => void sync(), 60_000);
}
