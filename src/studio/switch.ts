// Switching games in the studio without stacking processes. `ggd studio` runs the studio as a child and waits; a studio
// asked to show another game writes the game's id to the file named by GG_SWITCH_FILE and exits with SWITCH_EXIT, so the
// child is gone (its watchers, timers and sockets with it) before the next one starts. One supervisor and one studio at
// any time, however many switches. A hangup, terminate or interrupt stops the supervisor and its child, and nothing is
// started after it.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const SWITCH_EXIT = 75;
export const SWITCH_ENV = "GG_SWITCH_FILE";
/** Set in the studio the supervisor started, so it knows it is supervised. */
export const CHILD_ENV = "GG_STUDIO_CHILD";

const SIGNALS = ["SIGHUP", "SIGTERM", "SIGINT"] as const;
const SIGNUM: Record<(typeof SIGNALS)[number], number> = { SIGHUP: 1, SIGINT: 2, SIGTERM: 15 };

/** The studio's arguments for another game: the old game's --game, --open and --mode go (the new one opens on its own tab). */
export function rewriteGameArgs(args: string[], game: string): string[] {
  const keep: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--game" || args[i] === "--open" || args[i] === "--mode") i++;
    else if (args[i].startsWith("--game=") || args[i].startsWith("--open=") || args[i].startsWith("--mode=")) continue;
    else keep.push(args[i]);
  }
  return [...keep, "--game", game];
}

/** One running studio: how to signal it, and its exit code once it has exited. */
export interface Child {
  kill: (signal: NodeJS.Signals) => void;
  done: Promise<number>;
}

export interface SuperviseDeps {
  /** Starts one studio with these arguments and environment. */
  run: (args: string[], env: Record<string, string>) => Child;
  file?: string;
  /** Where the signals arrive (the real process, or a test's). */
  process?: Pick<NodeJS.Process, "on" | "off">;
  /** How long a child gets to leave after a signal before it is killed outright. */
  graceMs?: number;
}

/**
 * Runs the studio, again for each switch it asks for; resolves with the exit code of the one that ended for any other
 * reason. A hangup, terminate or interrupt sets `stopping` first of all: the child is told, no switch is followed after it,
 * and a child started in that moment is killed at once.
 */
export async function superviseStudio(args: string[], d: SuperviseDeps): Promise<number> {
  const file = d.file ?? path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ggd-studio-")), "switch");
  const proc = d.process ?? process;
  let stopping: (typeof SIGNALS)[number] | undefined;
  let live: Child | undefined;
  let timer: NodeJS.Timeout | undefined;
  const stopLive = (sig: (typeof SIGNALS)[number]) => {
    live?.kill(sig);
    clearTimeout(timer);
    const c = live;
    if (c) {
      timer = setTimeout(() => c.kill("SIGKILL"), d.graceMs ?? 5000);
      timer.unref();
    }
  };
  const handlers = SIGNALS.map((sig) => {
    const h = () => {
      stopping ??= sig;
      stopLive(sig);
    };
    proc.on(sig, h);
    return [sig, h] as const;
  });
  try {
    for (;;) {
      if (stopping) return 128 + SIGNUM[stopping];
      fs.rmSync(file, { force: true });
      const child = d.run(args, { [SWITCH_ENV]: file, [CHILD_ENV]: "1" });
      live = child;
      // A signal that came while it was starting.
      if (stopping) stopLive(stopping);
      const code = await child.done;
      clearTimeout(timer);
      live = undefined;
      if (stopping) return 128 + SIGNUM[stopping];
      if (code !== SWITCH_EXIT) return code;
      let next = "";
      try {
        next = fs.readFileSync(file, "utf8").trim();
      } catch {
        return code;
      }
      if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(next)) return 1;
      args = rewriteGameArgs(args, next);
    }
  } finally {
    clearTimeout(timer);
    for (const [sig, h] of handlers) proc.off(sig, h);
    if (!d.file) fs.rmSync(path.dirname(file), { recursive: true, force: true });
  }
}

/** The real thing: the studio as a child process (app.ts from source; the packaged ggd's own `studio` command). */
export function runSupervised(argv: string[], o: { packaged: boolean; execPath: string; appPath: string; spawnFn?: typeof spawn; process?: SuperviseDeps["process"]; graceMs?: number }): Promise<number> {
  const sp = o.spawnFn ?? spawn;
  return superviseStudio(argv, {
    ...(o.process ? { process: o.process } : {}),
    ...(o.graceMs !== undefined ? { graceMs: o.graceMs } : {}),
    run: (args, env) => {
      const [exe, ...pre] = o.packaged ? [o.execPath, "studio"] : [o.execPath, o.appPath];
      const c = sp(exe, [...pre, ...args], { stdio: "inherit", env: { ...process.env, ...env } });
      return {
        kill: (sig) => void c.kill(sig),
        done: new Promise<number>((resolve) => {
          c.on("error", () => resolve(1));
          c.on("exit", (code, sig) => resolve(code ?? (sig ? 128 + (os.constants.signals[sig] ?? 1) : 1)));
        }),
      };
    },
  });
}

/** What a studio keeps of its supervision: the file to ask in. Read once at start, and taken out of the environment. */
export interface Supervision {
  file: string;
}

/** Reads the supervision from the environment and removes it, so nothing the studio starts (a pane, an agent) inherits it. */
export function takeSupervision(env: NodeJS.ProcessEnv = process.env): Supervision | undefined {
  const file = env[SWITCH_ENV];
  const supervised = env[CHILD_ENV] === "1";
  delete env[SWITCH_ENV];
  delete env[CHILD_ENV];
  return file && supervised ? { file } : undefined;
}

/** The environment without the supervision (for a program that must not think it is the supervised studio). */
export function stripSupervision(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const { [SWITCH_ENV]: _f, [CHILD_ENV]: _c, ...rest } = env;
  return rest;
}

/** Asks the supervisor for another game; false when this studio isn't supervised (the caller says so). */
export function requestSwitch(game: string, supervision: Supervision | undefined): boolean {
  if (!supervision) return false;
  fs.writeFileSync(supervision.file, `${game}\n`, { mode: 0o600 });
  return true;
}
