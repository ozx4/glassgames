// A lock between processes, for work that takes minutes (starting the engine's VM, installing a tool): a folder made
// with mkdir (atomic), holding the owner's pid. A holder that died leaves a lock the next caller takes over; a live
// one is waited for. `withStateLock` in host_state.ts is the same idea for the host state's short read-modify-write.
import fs from "node:fs";
import path from "node:path";

export interface LockOptions {
  /** How long to wait for a holder to finish. Default 20 minutes (a first engine start fetches an image). */
  waitMs?: number;
  /** A lock older than this whose holder can't be told is taken over. Default 30 minutes. */
  staleMs?: number;
  /** Whether a process is alive (tests). */
  alive?: (pid: number) => boolean;
  sleep?: (ms: number) => Promise<void>;
  /** Said once if the lock is held, so a waiting person knows why nothing happens. */
  onWait?: (holderPid: number | undefined) => void;
}

export const pidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};

const holderOf = (dir: string): number | undefined => {
  try {
    const n = Number(fs.readFileSync(path.join(dir, "pid"), "utf8").trim());
    return Number.isInteger(n) && n > 0 ? n : undefined;
  } catch {
    return undefined;
  }
};

export async function withLock<T>(dir: string, fn: () => Promise<T> | T, o: LockOptions = {}): Promise<T> {
  const alive = o.alive ?? pidAlive;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const until = Date.now() + (o.waitMs ?? 20 * 60_000);
  const token = `${process.pid}.${Math.random().toString(36).slice(2)}`;
  fs.mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 });
  let told = false;
  for (;;) {
    try {
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, "pid"), String(process.pid));
      fs.writeFileSync(path.join(dir, "token"), token);
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      const pid = holderOf(dir);
      let age = 0;
      try {
        age = Date.now() - fs.statSync(dir).mtimeMs;
      } catch {
        continue; // gone meanwhile
      }
      // A holder that is gone (or, when none can be read, a lock nobody has touched for a long time): moved aside in one step, so of two that see it only one takes it over.
      if ((pid !== undefined && !alive(pid)) || (pid === undefined && age > (o.staleMs ?? 30 * 60_000))) {
        const aside = `${dir}.stale.${token}`;
        try {
          fs.renameSync(dir, aside);
          fs.rmSync(aside, { recursive: true, force: true });
        } catch {
          // another took it over
        }
        continue;
      }
      if (!told) {
        told = true;
        o.onWait?.(pid);
      }
      if (Date.now() >= until) throw new Error(`${path.basename(dir)} is held by another ggd${pid ? ` (process ${pid})` : ""} and didn't finish within ${Math.round((o.waitMs ?? 20 * 60_000) / 1000)} seconds`);
      await sleep(250);
    }
  }
  try {
    return await fn();
  } finally {
    // Only our own lock: never one another process took over meanwhile.
    try {
      if (fs.readFileSync(path.join(dir, "token"), "utf8") === token) fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // already gone
    }
  }
}
