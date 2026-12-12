// How `ggd host` runs other programs (docker, open): one injectable function, so tests use a fake and never reach a
// real Docker. Nothing secret goes through it: the callers pass no key or token as an argument.
import { execFile, spawn } from "node:child_process";

/** Docker Desktop's CLI on a Mac. */
export const DOCKER_APP_BIN = "/Applications/Docker.app/Contents/Resources/bin";

export interface RunResult {
  ok: boolean;
  out: string;
  err: string;
  /** The program isn't installed. */
  missing?: boolean;
  /** Its exit code, when it ran to an exit. */
  code?: number;
}

export interface RunOptions {
  timeoutMs?: number;
  /** Show the program's own output as it runs (a build): nothing is captured. */
  inherit?: boolean;
}

export type Run = (cmd: string, args: string[], o?: RunOptions) => Promise<RunResult>;

/** The PATH for docker: the caller's, plus Docker Desktop's own CLI folder (it also holds the credential helper `docker build` needs). */
export function dockerPath(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  const base = env.PATH ?? "/usr/bin:/bin";
  return platform === "darwin" && !base.split(":").includes(DOCKER_APP_BIN) ? `${base}:${DOCKER_APP_BIN}` : base;
}

export const realRun: Run = (cmd, args, o = {}) =>
  new Promise((resolve) => {
    const env = { ...process.env, PATH: dockerPath() };
    if (o.inherit) {
      const c = spawn(cmd, args, { stdio: "inherit", env });
      c.on("error", (e) => resolve({ ok: false, out: "", err: e.message, missing: (e as NodeJS.ErrnoException).code === "ENOENT" }));
      c.on("exit", (code) => resolve({ ok: code === 0, out: "", err: code === 0 ? "" : `exit ${code}` }));
      return;
    }
    execFile(cmd, args, { env, encoding: "utf8", timeout: o.timeoutMs ?? 60_000, maxBuffer: 16 << 20 }, (err, stdout, stderr) =>
      resolve({ ok: !err, out: String(stdout ?? ""), err: String(stderr ?? "") || (err ? err.message : ""), ...(err && (err as NodeJS.ErrnoException).code === "ENOENT" ? { missing: true } : {}) }),
    );
  });

/** The first line of a program's complaint, cut short: for one-line logs and messages. */
export const firstLine = (s: string): string => (s.trim().split("\n")[0] ?? "").slice(0, 200);
