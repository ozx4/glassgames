// A Windows scheduled task runs the bridge with a hidden console, which has nowhere to show output: the bridge writes
// its own log instead, one line per call, appended. The size is checked every 100 lines and a log past 5 MB is moved
// aside (one generation), so it can't grow without end. An uncaught exception or unhandled rejection is logged (its
// message and stack: paths, never a secret, which no code here holds in an error) before the process exits, so a crash
// leaves its reason where `ggd host status` points. The log's folder is the user's alone on Windows (it names paths).
import fs from "node:fs";
import path from "node:path";
import { format } from "node:util";
import { restrictToUser, type AclOptions } from "./private.ts";

export interface LogOptions extends AclOptions {
  now?: () => Date;
  maxBytes?: number;
  /** How many lines between size checks. */
  every?: number;
  /** Tests: where crashes are listened for, and what ends the process. */
  proc?: Pick<NodeJS.Process, "on">;
  exit?: (code: number) => void;
}

/** Send console.log, .info, .warn and .error to `file` (with a time on each line) from now on. */
export function logToFile(file: string, o: LogOptions = {}): void {
  const now = o.now ?? (() => new Date());
  const max = o.maxBytes ?? 5 << 20;
  const every = o.every ?? 100;
  const proc = o.proc ?? process;
  const exit = o.exit ?? ((c: number) => process.exit(c));
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const win = (o.platform ?? process.platform) === "win32";
  if (win) restrictToUser(dir, { ...o, dir: true });
  const rotate = (): void => {
    try {
      if (fs.statSync(file).size > max) fs.renameSync(file, `${file}.1`);
    } catch {
      // No log yet, or it can't be moved: appending is still right.
    }
  };
  rotate();
  let lines = 0;
  const write = (...a: unknown[]): void => {
    try {
      if (++lines % every === 0) rotate();
      fs.appendFileSync(file, `${now().toISOString()} ${format(...a)}\n`);
    } catch {
      // A log that can't be written must not stop the bridge.
    }
  };
  console.log = console.info = console.warn = console.error = write;
  const crash = (kind: string) => (e: unknown): void => {
    write(`${kind}: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
    exit(1);
  };
  proc.on("uncaughtException", crash("uncaught exception"));
  proc.on("unhandledRejection", crash("unhandled rejection"));
}
