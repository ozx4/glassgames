// Running another program on the hub's behalf. The program may be code from a repo that collaborators push to, so it
// gets a bare environment (no secrets of the hub's own), a deadline that kills its whole process group, and a cap on
// what it may print.
import { spawn, spawnSync } from "node:child_process";
import net from "node:net";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { packaged } from "./self.ts";

export interface RunLimits {
  timeoutMs: number;
  /** Most bytes of stdout kept (text mode) or read (hash mode). */
  maxBytes: number;
  /** "text": return stdout. "hash": return the sha256 of stdout, without keeping it. */
  mode?: "text" | "hash";
  /**
   * Run as another user (a uid and gid), through setpriv: only the hub's runner, which runs as root in the shared
   * studio's container, passes this. The child's scratch HOME is made theirs.
   */
  as?: { uid: number; gid: number };
}

/**
 * In the shared studio's container every program the hub starts (git, and the sources' commands, which are code from
 * the game's repo) goes to the runner (src/runner.ts) over this socket: it runs them as an unprivileged user that can
 * read no secret and reach nothing of the owner's Mac, and only it can stop them. Elsewhere they run here.
 */
const RUNNER = process.env.HUB_RUNNER;

function viaRunner(socket: string, cmd: readonly string[], cwd: string, limits: RunLimits): Promise<string> {
  return new Promise((resolve, reject) => {
    const c = net.connect(socket);
    // The runner answers within the command's time and its queue's; past that, the studio stops waiting.
    const giveUp = setTimeout(() => c.destroy(new Error("the runner didn't answer in time")), limits.timeoutMs * 2 + 60_000);
    c.on("close", () => clearTimeout(giveUp));
    let buf = "";
    c.setEncoding("utf8");
    c.on("connect", () => c.end(`${JSON.stringify({ cmd, cwd, timeoutMs: limits.timeoutMs, maxBytes: limits.maxBytes, mode: limits.mode ?? "text" })}\n`));
    c.on("data", (d: string) => {
      buf += d;
      if (buf.length > limits.maxBytes * 2 + 65536) c.destroy(new Error("the runner answered too much"));
    });
    c.on("error", (e) => reject(new RunError("the command could not start", `runner: ${e.message}`)));
    c.on("close", () => {
      try {
        const r = JSON.parse(buf) as { out?: string; error?: string; detail?: string; status?: number };
        if (typeof r.out === "string") resolve(r.out);
        else reject(new RunError(r.error ?? "the command failed", r.detail ?? "", r.status ?? 500));
      } catch {
        reject(new RunError("the command failed", "runner: no answer"));
      }
    });
  });
}

/** The only environment a child gets: a PATH that finds this Node and the usual tools, and its own scratch HOME. */
export function bareEnv(home: string): NodeJS.ProcessEnv {
  // Programs the hub starts (a game's exporter) find `node` beside this one; a packaged build has no node beside it.
  const nodeDir = packaged ? [] : [path.dirname(process.execPath)];
  if (process.platform === "win32") {
    return { PATH: [...nodeDir, process.env.PATH ?? ""].join(path.delimiter), SystemRoot: process.env.SystemRoot, USERPROFILE: home, TEMP: home, TMP: home, GIT_TERMINAL_PROMPT: "0" };
  }
  const base = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"];
  return { PATH: [...nodeDir, ...base].join(path.delimiter), HOME: home, TMPDIR: home, LANG: "C.UTF-8", GIT_TERMINAL_PROMPT: "0" };
}

export class RunError extends Error {
  /** What went wrong in detail (command, stderr): for logs and for devs, never for viewers. */
  readonly detail: string;
  /** The HTTP status that fits: 500 by default, 503 when busy, 413 for a picture too big. */
  readonly status: number;
  constructor(message: string, detail: string, status = 500) {
    super(message);
    this.detail = detail;
    this.status = status;
  }
}

/** Remove a scratch folder, even one a program left read-only; never throws (a leftover folder is harmless). */
export function forceRemove(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
    return;
  } catch {
    // A folder without write permission: make everything under it writable, then try again.
  }
  try {
    const walk = (d: string) => {
      fs.chmodSync(d, 0o700);
      for (const e of fs.readdirSync(d, { withFileTypes: true })) if (e.isDirectory() && !e.isSymbolicLink()) walk(path.join(d, e.name));
    };
    walk(dir);
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Left for the OS to clean from the temp folder.
  }
}

/** Run a short command as another user, never for long. */
function asUser(as: { uid: number; gid: number }, cmd: string[]): number | null {
  const d = dropTo(as);
  return spawnSync(d[0], [...d.slice(1), ...cmd], { stdio: "ignore", timeout: 10_000, killSignal: "SIGKILL" }).status;
}

/** The processes a user has, from /proc (Linux). */
function processesOf(uid: number): number[] {
  const pids: number[] = [];
  let entries: string[] = [];
  try {
    entries = fs.readdirSync("/proc");
  } catch {
    return pids;
  }
  for (const e of entries) {
    if (!/^\d+$/.test(e)) continue;
    try {
      const st = fs.readFileSync(`/proc/${e}/status`, "utf8");
      const m = /^Uid:\s+(\d+)/m.exec(st);
      if (m && Number(m[1]) === uid && !/^State:\s+Z/m.test(st)) pids.push(Number(e));
    } catch {
      // Gone already.
    }
  }
  return pids;
}

/** End every process a user has: again until none is left (one forking as it's killed leaves a child otherwise). */
export function endAll(as: { uid: number; gid: number }): boolean {
  for (let i = 0; i < 10; i++) {
    if (!processesOf(as.uid).length) return true;
    // The shell's own kill: procps's /bin/kill won't take -1 (every process the user may signal).
    asUser(as, ["/bin/sh", "-c", "kill -KILL -1"]);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  }
  const left = processesOf(as.uid);
  if (left.length) console.error(`runner: ${left.length} processes of uid ${as.uid} outlived the kill`);
  return left.length === 0;
}

/** Become another user with nothing to gain: no extra groups, no capabilities, no setuid programs. */
export function dropTo(as: { uid: number; gid: number }): string[] {
  return ["setpriv", `--reuid=${as.uid}`, `--regid=${as.gid}`, "--clear-groups", "--no-new-privs", "--bounding-set=-all", "--inh-caps=-all", "--"];
}

export function runCapped(cmd: readonly string[], cwd: string, limits: RunLimits): Promise<string> {
  if (RUNNER && !limits.as) return viaRunner(RUNNER, cmd, cwd, limits);
  return new Promise((resolve, reject) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "hub-run-"));
    let argv: readonly string[] = cmd;
    if (limits.as) {
      fs.chownSync(home, limits.as.uid, limits.as.gid);
      // Its HOME is its own; what it makes is readable by others but writable only by it.
      argv = [...dropTo(limits.as), "/bin/sh", "-c", 'umask 022 && exec "$@"', "sh", ...cmd];
    }
    const child = spawn(argv[0], argv.slice(1), { cwd, env: bareEnv(home), detached: true, stdio: ["ignore", "pipe", "pipe"] });
    const chunks: Buffer[] = [];
    const hash = crypto.createHash("sha256");
    let bytes = 0;
    let stderr = "";
    let settled = false;
    const label = cmd.join(" ").slice(0, 200);
    const killGroup = () => {
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    };
    const finish = (err?: RunError, out?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // Whatever the command left running in its group goes too, whether it passed or failed.
      killGroup();
      if (limits.as) {
        // As another user: end every process that user has (the runner runs one command at a time, so these are all
        // this command's, even ones that left its group), then remove its home as that user. Root never walks a tree
        // that user could still be changing.
        endAll(limits.as);
        asUser(limits.as, ["/bin/chmod", "-R", "u+rwX", "--", home]);
        asUser(limits.as, ["/bin/rm", "-rf", "--", home]);
      } else forceRemove(home);
      if (err) reject(err);
      else resolve(out ?? "");
    };
    const timer = setTimeout(() => finish(new RunError("the command took too long", `${label}: no answer after ${limits.timeoutMs} ms`)), limits.timeoutMs);
    child.stdout.on("data", (b: Buffer) => {
      if (settled) return;
      bytes += b.length;
      if (bytes > limits.maxBytes) return finish(new RunError("the command printed too much", `${label}: more than ${limits.maxBytes} bytes`));
      if (limits.mode === "hash") hash.update(b);
      else chunks.push(b);
    });
    child.stderr.on("data", (b: Buffer) => {
      if (stderr.length < 4000) stderr += b.toString("utf8");
    });
    child.on("error", (e) => finish(new RunError("the command could not start", `${label}: ${e.message}`)));
    // A daemon the command left (a build server) can hold its output open: once the command itself has exited, give
    // the pipes a moment, then finish anyway; what's left is ended with it.
    child.on("exit", (code, signal) => {
      setTimeout(() => {
        // Settled already (by close, a limit or the deadline): the hash is spent, nothing more to do.
        if (settled) return;
        if (code === 0) finish(undefined, limits.mode === "hash" ? hash.digest("hex") : Buffer.concat(chunks).toString("utf8"));
        else finish(new RunError("the command failed", `${label}: exited with ${code ?? signal}: ${stderr.trim().slice(0, 1500)}`));
      }, 1500).unref();
    });
    child.on("close", (code, signal) => {
      if (settled) return;
      if (code === 0) finish(undefined, limits.mode === "hash" ? hash.digest("hex") : Buffer.concat(chunks).toString("utf8"));
      else finish(new RunError("the command failed", `${label}: exited with ${code ?? signal}: ${stderr.trim().slice(0, 1500)}`));
    });
  });
}
