// How `ggd setup` runs other programs (gh, tailscale, claude, ssh, git, the clipboard, open): one injectable function,
// so tests use a fake and never reach a real one. It has what host_run.ts's Run has, plus text to feed the program's
// input (the clipboard). No secret goes through it: no key or token is ever an argument or fed as input.
import { execFile, spawn } from "node:child_process";
import type { RunResult } from "./host_run.ts";
import { ghBin, gitBin } from "./save.ts";

export interface SetupRunOptions {
  timeoutMs?: number;
  /** Show the program's own output as it runs, and let it read the terminal. */
  inherit?: boolean;
  /** Text for the program's input. */
  input?: string;
  /** Environment variables added to this process's own (never a secret). */
  env?: Record<string, string | undefined>;
}

export type SetupRun = (cmd: string, args: string[], o?: SetupRunOptions) => Promise<RunResult>;

/** The exit code of a program execFile ran: 0, or the number it exited with (a string code is a spawn error). */
const exitCode = (err: Error | null): { code?: number } => {
  const code: unknown = (err as { code?: unknown } | null)?.code;
  return !err ? { code: 0 } : typeof code === "number" ? { code } : {};
};

export const realSetupRun: SetupRun = (name, args, o = {}) =>
  new Promise((resolve) => {
    // git and gh: the copy that came with GlassGames when there is one (Windows), else the PATH's.
    const cmd = name === "git" ? gitBin() : name === "gh" ? ghBin() : name;
    const gone = (e: Error): void => resolve({ ok: false, out: "", err: e.message, missing: (e as NodeJS.ErrnoException).code === "ENOENT" });
    if (o.inherit) {
      const c = spawn(cmd, args, { stdio: "inherit", ...(o.env ? { env: { ...process.env, ...o.env } } : {}) });
      // A deadline that holds, in the terminal's own group (a detached child would lose the terminal, and sudo its password prompt):
      // SIGTERM when it passes, SIGKILL ten seconds later, and the answer says it timed out.
      let timedOut = false;
      let hard: NodeJS.Timeout | undefined;
      const term = o.timeoutMs === undefined ? undefined : setTimeout(() => {
        timedOut = true;
        c.kill("SIGTERM");
        hard = setTimeout(() => c.kill("SIGKILL"), 10_000);
        hard.unref();
        // Don't wait for a program that ignores both: the caller gets its answer now.
        resolve({ ok: false, out: "", err: `timed out after ${Math.round((o.timeoutMs ?? 0) / 1000)} seconds and was ended`, timedOut: true });
      }, o.timeoutMs);
      term?.unref();
      c.on("error", (e) => (clearTimeout(term), gone(e)));
      c.on("exit", (code) => {
        clearTimeout(term);
        clearTimeout(hard);
        if (!timedOut) resolve({ ok: code === 0, out: "", err: code === 0 ? "" : `exit ${code}`, ...(code !== null ? { code } : {}) });
      });
      return;
    }
    const c = execFile(cmd, args, { windowsHide: true, encoding: "utf8", timeout: o.timeoutMs ?? 30_000, maxBuffer: 8 << 20, ...(o.env ? { env: { ...process.env, ...o.env } } : {}) }, (err, stdout, stderr) =>
      resolve({ ok: !err, out: String(stdout ?? ""), err: String(stderr ?? "") || (err ? err.message : ""), ...(err && (err as NodeJS.ErrnoException).code === "ENOENT" ? { missing: true } : {}), ...exitCode(err) }),
    );
    if (o.input !== undefined) {
      c.stdin?.on("error", () => undefined);
      c.stdin?.end(o.input);
    } else c.stdin?.end();
  });
