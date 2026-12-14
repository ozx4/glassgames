// A Windows scheduled task runs the bridge with a hidden console, which has nowhere to show output: the bridge writes
// its own log instead, one line per call, appended. Past a size the old log is moved aside (one generation), so it
// can't grow without end.
import fs from "node:fs";
import path from "node:path";
import { format } from "node:util";

const MAX_BYTES = 5 << 20;

/** Send console.log, .info, .warn and .error to `file` (with a time on each line) from now on. */
export function logToFile(file: string, now: () => Date = () => new Date()): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    if (fs.statSync(file).size > MAX_BYTES) fs.renameSync(file, `${file}.1`);
  } catch {
    // No log yet, or it can't be moved: appending is still right.
  }
  const write = (...a: unknown[]): void => {
    try {
      fs.appendFileSync(file, `${now().toISOString()} ${format(...a)}\n`);
    } catch {
      // A log that can't be written must not stop the bridge.
    }
  };
  console.log = console.info = console.warn = console.error = write;
}
