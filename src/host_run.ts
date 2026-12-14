// How `ggd host` runs other programs (docker, open): one injectable function, so tests use a fake and never reach a
// real Docker. Nothing secret goes through it: the callers pass no key or token as an argument.
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { DOCKER_APP_BIN, dockerSearchDirs, engineArgs, type Engine } from "./engine.ts";
import { winTool } from "./winsys.ts";

export { DOCKER_APP_BIN };

/** Docker Desktop for Windows' CLI folder (docker.exe and its credential helper), under Program Files. */
export const dockerWinBin = (env: NodeJS.ProcessEnv = process.env): string => path.win32.join(env.ProgramFiles || "C:\\Program Files", "Docker", "Docker", "resources", "bin");
/** Docker Desktop's own program on Windows: started when it isn't running. */
export const dockerDesktopExe = (env: NodeJS.ProcessEnv = process.env): string => path.win32.join(env.ProgramFiles || "C:\\Program Files", "Docker", "Docker", "Docker Desktop.exe");

export interface RunResult {
  ok: boolean;
  out: string;
  err: string;
  /** The program isn't installed. */
  missing?: boolean;
  /** Its exit code, when it ran to an exit. */
  code?: number;
  /** It was ended because it ran past its timeout. */
  timedOut?: boolean;
}

export interface RunOptions {
  timeoutMs?: number;
  /** Show the program's own output as it runs (a build): nothing is captured. */
  inherit?: boolean;
  /** Environment for this program, over the caller's (a value of undefined removes the variable). Used for the engine's own programs. */
  env?: Record<string, string | undefined>;
}

export type Run = (cmd: string, args: string[], o?: RunOptions) => Promise<RunResult>;

/** The PATH for docker: the caller's, plus Docker Desktop's own CLI folder (it also holds the credential helper `docker build` needs). */
export function dockerPath(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  if (platform === "win32") {
    // Windows names the variable Path (any case); docker.exe is found on it, or in Docker Desktop's own folder.
    const base = pathValue(env) ?? "";
    const bin = dockerWinBin(env);
    return base.split(";").some((p) => p.toLowerCase().replace(/[\\/]+$/, "") === bin.toLowerCase()) ? base : base ? `${base};${bin}` : bin;
  }
  const base = env.PATH ?? "/usr/bin:/bin";
  const have = base.split(":");
  const add = dockerSearchDirs(platform, os.homedir()).filter((d) => !have.includes(d));
  return add.length ? `${base}:${add.join(":")}` : base;
}

/** The PATH value, whatever its case (Windows keeps `Path`). */
const pathKey = (env: NodeJS.ProcessEnv): string => Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
const pathValue = (env: NodeJS.ProcessEnv): string | undefined => env[pathKey(env)];

/** An environment with docker's PATH set under the key the platform already uses (a second `PATH` beside `Path` would be ambiguous on Windows). */
export function dockerEnv(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  return { ...env, [platform === "win32" ? pathKey(env) : "PATH"]: dockerPath(env, platform) };
}

/** What opens a link in the person's own program: `open` (Mac), `xdg-open` (Linux), the URL handler rundll32 runs (Windows: no shell, so `&` in a link is safe). */
export function openCommand(platform: NodeJS.Platform, target: string, env: NodeJS.ProcessEnv = process.env): [string, string[]] {
  if (platform === "darwin") return ["open", [target]];
  if (platform === "win32") return [winTool("rundll32.exe", env), ["url.dll,FileProtocolHandler", target]];
  return ["xdg-open", [target]];
}

/** Start a program and leave it running on its own: no console, not tied to this one, nothing waited on. */
export function launchDetached(cmd: string, args: string[] = []): void {
  const c = spawn(cmd, args, { detached: true, stdio: "ignore", windowsHide: true });
  c.on("error", () => undefined);
  c.unref();
}

/**
 * docker.exe's absolute path on Windows: the first docker.exe in an absolute PATH folder, else Docker Desktop's own
 * folder. Never the current folder, which Windows searches first for a bare name (a docker.exe left in a game's
 * folder must not run), and never a relative PATH entry. Undefined when Docker isn't installed.
 */
export function findDocker(env: NodeJS.ProcessEnv = process.env, exists: (f: string) => boolean = fs.existsSync): string | undefined {
  const dirs = (pathValue(env) ?? "").split(";").map((d) => d.trim().replace(/^"(.*)"$/, "$1")).filter((d) => /^[A-Za-z]:[\\/]/.test(d));
  for (const dir of [...dirs, dockerWinBin(env)]) {
    const exe = path.win32.join(dir, "docker.exe");
    if (exists(exe)) return exe;
  }
  return undefined;
}

/** The environment a program runs with: the process's, with the engine's variables over it (undefined removes one). */
export function engineProcessEnv(engine: Engine | undefined, o: RunOptions, base: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  const env = dockerEnv(base, platform);
  for (const [k, v] of Object.entries({ ...(engine?.env ?? {}), ...(o.env ?? {}) })) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return env;
}

/**
 * The Run every `ggd host` call goes through. `docker` means the engine's docker: its CLI and the environment that
 * reaches its daemon (src/engine.ts), never whatever the shell's current context says. Any other program runs as named.
 * The engine is asked on each call, so a host moved to another engine (or one recorded after the run was made) is followed.
 */
export function makeRun(engineOf: () => Engine | undefined): Run {
  return (cmd, args, o = {}) =>
    new Promise((resolve) => {
      const engine = engineOf();
      // The engine's variables apply to docker, and to the engine's own programs (which pass their env in o.env).
      const env = engineProcessEnv(cmd === "docker" ? engine : undefined, o);
      if (cmd === "docker") {
        if (engine && engine.cli !== "docker") {
          if (!fs.existsSync(engine.cli)) return resolve({ ok: false, out: "", err: `${engine.label}: ${engine.cli} isn't installed yet`, missing: true });
          cmd = engine.cli;
          args = engineArgs(engine, args);
        } else if (process.platform === "win32") {
          const exe = findDocker(env);
          if (!exe) return resolve({ ok: false, out: "", err: "docker.exe isn't on the PATH or in Docker Desktop's folder", missing: true });
          cmd = exe;
        }
      }
      if (o.inherit) {
        const c = spawn(cmd, args, { stdio: "inherit", env, windowsHide: true });
        // A timeout asked for (a machine init) ends the program when it passes; a build, which asks for none, runs as long as it takes.
        let late = false;
        const timer = o.timeoutMs ? setTimeout(() => ((late = true), c.kill()), o.timeoutMs) : undefined;
        c.on("error", (e) => (clearTimeout(timer), resolve({ ok: false, out: "", err: e.message, missing: (e as NodeJS.ErrnoException).code === "ENOENT" })));
        c.on("exit", (code) => (clearTimeout(timer), resolve({ ok: code === 0 && !late, out: "", err: late ? "timed out" : code === 0 ? "" : `exit ${code}`, ...(code !== null ? { code } : {}), ...(late ? { timedOut: true } : {}) })));
        return;
      }
      execFile(cmd, args, { env, windowsHide: true, encoding: "utf8", timeout: o.timeoutMs ?? 60_000, maxBuffer: 16 << 20 }, (err, stdout, stderr) =>
        resolve({ ok: !err, out: String(stdout ?? ""), err: String(stderr ?? "") || (err ? err.message : ""), ...(err && typeof (err as { code?: unknown }).code === "number" ? { code: (err as { code: number }).code } : {}), ...(err && (err as NodeJS.ErrnoException).code === "ENOENT" ? { missing: true } : {}), ...(err && (err as { killed?: boolean }).killed ? { timedOut: true } : {}) }),
      );
    });
}

/** The first line of a program's complaint, cut short: for one-line logs and messages. */
export const firstLine = (s: string): string => (s.trim().split("\n")[0] ?? "").slice(0, 200);
