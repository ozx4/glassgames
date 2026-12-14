// Switching games in the studio without stacking processes. `ggd studio` runs the studio as a child and waits; a studio
// asked to show another game writes the game's id to the file named by GG_SWITCH_FILE and exits with SWITCH_EXIT, so the
// child is gone (its watchers, timers and sockets with it) before the next one starts. One supervisor and one studio at
// any time, however many switches.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const SWITCH_EXIT = 75;
export const SWITCH_ENV = "GG_SWITCH_FILE";
/** Set in the studio the supervisor started, so it knows it is supervised. */
export const CHILD_ENV = "GG_STUDIO_CHILD";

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

export interface SuperviseDeps {
  /** Runs one studio with these arguments and environment, and resolves with its exit code once it has exited. */
  run: (args: string[], env: Record<string, string>) => Promise<number>;
  file?: string;
}

/** Runs the studio, again for each switch it asks for; resolves with the exit code of the one that ended for any other reason. */
export async function superviseStudio(args: string[], d: SuperviseDeps): Promise<number> {
  const file = d.file ?? path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ggd-studio-")), "switch");
  try {
    for (;;) {
      fs.rmSync(file, { force: true });
      const code = await d.run(args, { [SWITCH_ENV]: file, [CHILD_ENV]: "1" });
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
    if (!d.file) fs.rmSync(path.dirname(file), { recursive: true, force: true });
  }
}

/** Asks the supervisor for another game; false when this studio isn't supervised (the caller says so). */
export function requestSwitch(game: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const file = env[SWITCH_ENV];
  if (!file || env[CHILD_ENV] !== "1") return false;
  fs.writeFileSync(file, `${game}\n`, { mode: 0o600 });
  return true;
}
