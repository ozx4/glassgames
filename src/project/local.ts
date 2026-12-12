// The hub's own task list: work kept in a file in the hub's data folder, for people who have no tracker to connect.
// It implements WorkProvider like the others: list, claim, release, move, open, sub-tasks through a parent: ref, and
// claims that are leases and lapse on their own.
//
// The studio, the web hub, the bridge and the command line may all write at once, each in its own process. Every
// change is read, changed and written back under a lock file, and the write is a new file renamed over the old, so a
// reader sees the list before the change or after it, never half of it.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { isWorkId, newTaskId } from "./ids.ts";
import { cleanIon, loginName, REF, STATES, tidy, tree, type Ion, type State, type WorkProvider } from "./provider.ts";

interface Task {
  id: string;
  title: string;
  state: State;
  next: string;
  refs: string[];
  createdAt: string;
  updatedAt: string;
  claims: { holder: string; until: string }[];
}

interface Store {
  version: 1;
  tasks: Task[];
}

const MAX_TASKS = 5000;
const MAX_REFS = 12;
const MAX_FILE = 8 << 20;
const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_MS = 10_000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Run `fn` while holding `lock`: a file made with O_EXCL, so one process at a time. */
export async function withLock<T>(lock: string, fn: () => T | Promise<T>): Promise<T> {
  const token = `${process.pid}.${crypto.randomBytes(8).toString("hex")}`;
  const until = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      fs.writeFileSync(lock, token, { flag: "wx", mode: 0o600 });
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      // A lock older than any change takes was left by a process that died holding it.
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) takeStale(lock);
      } catch {
        // Gone already: try again.
      }
      if (Date.now() > until) throw new Error("the task list is busy: try again in a moment");
      await sleep(15 + Math.random() * 35);
    }
  }
  try {
    return await fn();
  } finally {
    // Only our own lock: if it was judged stale and taken over, it isn't ours to remove.
    try {
      if (fs.readFileSync(lock, "utf8") === token) fs.rmSync(lock, { force: true });
    } catch {
      // Already gone.
    }
  }
}

/**
 * Remove a lock left by a process that died holding it. Two waiters can judge it stale at once; moving it aside (an
 * atomic rename) and looking at what was moved means the second can't remove the first one's fresh lock: if what it
 * moved is fresh, it puts it back.
 */
export function takeStale(lock: string): void {
  const aside = `${lock}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.stale`;
  fs.renameSync(lock, aside);
  if (Date.now() - fs.statSync(aside).mtimeMs > LOCK_STALE_MS) return fs.rmSync(aside, { force: true });
  try {
    fs.linkSync(aside, lock);
  } catch {
    // Someone took the lock meanwhile; the one moved aside still goes.
  }
  fs.rmSync(aside, { force: true });
}

/** Write `text` to `file` as a new file renamed into place. */
export function writeAtomic(file: string, text: string): void {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  try {
    const fd = fs.openSync(tmp, "w", 0o600);
    try {
      fs.writeSync(fd, text);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

function badFile(file: string, why: string): never {
  throw new Error(`the task list ${file} is damaged (${why}): fix or move it`);
}

/** A task as it must be in the file; anything else means the file was edited wrongly or is damaged. */
function checked(raw: unknown, file: string): Task {
  const t = raw as Record<string, unknown>;
  if (!t || typeof t !== "object" || !isWorkId(t.id) || typeof t.title !== "string" || !(STATES as readonly string[]).includes(String(t.state))) return badFile(file, "a task has no valid id, title or state");
  const refs = Array.isArray(t.refs) ? t.refs.map(String) : [];
  if (!refs.every((r) => REF.test(r))) badFile(file, `${t.id} has a bad ref`);
  const claims = (Array.isArray(t.claims) ? (t.claims as Record<string, unknown>[]) : []).map((c) => ({ holder: tidy(String(c.holder ?? ""), 80), until: String(c.until ?? "") })).filter((c) => c.holder && c.until);
  return {
    id: t.id as string,
    title: tidy(t.title as string, 200),
    state: t.state as State,
    next: typeof t.next === "string" ? tidy(t.next, 800) : "",
    refs,
    createdAt: String(t.createdAt ?? ""),
    updatedAt: String(t.updatedAt ?? ""),
    claims,
  };
}

export class LocalWork implements WorkProvider {
  readonly holder: string;
  readonly label = "this hub's task list";
  readonly #file: string;
  readonly #now: () => number;

  /** `dir` is the folder the list lives in (the hub's data folder, work/); `who` is the login that acts. */
  readonly #maxFile: number;
  constructor(dir: string, who = os.userInfo().username, now = Date.now, maxFile = MAX_FILE) {
    this.#maxFile = maxFile;
    this.#file = path.join(dir, "tasks.json");
    this.holder = `person:${loginName(who)}`;
    this.#now = now;
  }

  #read(): Store {
    let text: string;
    try {
      const size = fs.statSync(this.#file).size;
      if (size > this.#maxFile) badFile(this.#file, "too large");
      text = fs.readFileSync(this.#file, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, tasks: [] };
      throw e;
    }
    let raw: { version?: unknown; tasks?: unknown };
    try {
      raw = JSON.parse(text) as typeof raw;
    } catch {
      return badFile(this.#file, "not JSON");
    }
    if (raw.version !== 1 || !Array.isArray(raw.tasks)) badFile(this.#file, "not a version 1 task list");
    return { version: 1, tasks: (raw.tasks as unknown[]).map((t) => checked(t, this.#file)) };
  }

  /** Read the list, let `fn` change it, write it back: all under the lock. */
  async #change<T>(fn: (store: Store) => T): Promise<T> {
    fs.mkdirSync(path.dirname(this.#file), { recursive: true, mode: 0o700 });
    return withLock(`${this.#file}.lock`, () => {
      const store = this.#read();
      const out = fn(store);
      const text = `${JSON.stringify(store, null, 1)}\n`;
      // Never write a list that reading would refuse: the change is turned down instead.
      if (Buffer.byteLength(text) > this.#maxFile) throw new Error(`the task list is full: remove done and dropped tasks from ${this.#file}`);
      writeAtomic(this.#file, text);
      return out;
    });
  }

  #find(store: Store, id: string): Task {
    if (!isWorkId(id)) throw new Error("not a task id");
    const t = store.tasks.find((x) => x.id === id);
    if (!t) throw new Error("no such task");
    return t;
  }

  #live(t: Task): Task["claims"] {
    return t.claims.filter((c) => Date.parse(c.until) > this.#now());
  }

  async check(): Promise<string> {
    return `${this.#read().tasks.length} tasks in ${this.#file}`;
  }

  async list(refs: string[]): Promise<Ion[]> {
    for (const r of refs) if (!REF.test(r)) throw new Error(`not a ref: ${r}`);
    const tasks = this.#read().tasks.filter((t) => !refs.length || t.refs.some((r) => refs.includes(r)));
    const ions = tasks.map((t) => cleanIon({ id: t.id, title: t.title, state: t.state, nextAction: t.next, updatedAt: t.updatedAt, refs: t.refs, holders: this.#live(t).map((c) => ({ holder: c.holder, until: c.until, session: "" })) }, isWorkId, this.#now()));
    return tree(ions.filter((i): i is Ion => !!i));
  }

  async claim(id: string, minutes = 120): Promise<void> {
    const mins = Math.min(24 * 60, Math.max(1, Math.round(minutes)));
    await this.#change((store) => {
      const t = this.#find(store, id);
      const others = this.#live(t).filter((c) => c.holder !== this.holder);
      if (others.length) throw new Error(`${t.title.slice(0, 40)} is held by ${others[0].holder} until ${new Date(others[0].until).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`);
      // One lease each, renewed by claiming again; lapsed ones are dropped as the file is written.
      t.claims = [{ holder: this.holder, until: new Date(this.#now() + mins * 60_000).toISOString() }];
      t.updatedAt = new Date(this.#now()).toISOString();
    });
  }

  async release(id: string): Promise<void> {
    await this.#change((store) => {
      const t = this.#find(store, id);
      const before = t.claims.length;
      t.claims = this.#live(t).filter((c) => c.holder !== this.holder);
      if (t.claims.length !== before) t.updatedAt = new Date(this.#now()).toISOString();
    });
  }

  async move(id: string, state: State, next?: string): Promise<void> {
    if (!(STATES as readonly string[]).includes(state)) throw new Error("not a state");
    await this.#change((store) => {
      const t = this.#find(store, id);
      t.state = state;
      if (next !== undefined) t.next = tidy(next, 800);
      // Finished work isn't held by anyone.
      if (state === "done" || state === "dropped") t.claims = [];
      t.updatedAt = new Date(this.#now()).toISOString();
    });
  }

  async open(title: string, refs: string[], state: State = "ready", next?: string): Promise<string> {
    const clean = tidy(title, 200).trim();
    if (!clean) throw new Error("a task needs a title");
    if (!(STATES as readonly string[]).includes(state)) throw new Error("not a state");
    const uniq = [...new Set(refs)];
    if (uniq.length > MAX_REFS || !uniq.every((r) => REF.test(r))) throw new Error("refs must be a few like repo:example-game");
    const parents = uniq.filter((r) => r.startsWith("parent:"));
    if (parents.length > 1) throw new Error("a task has one parent at most");
    return this.#change((store) => {
      if (store.tasks.length >= MAX_TASKS) throw new Error(`the task list holds ${MAX_TASKS} tasks at most`);
      // A sub-task's parent is a task here; otherwise the list would hold items that hang from nothing.
      if (parents[0] && !store.tasks.some((t) => `parent:${t.id}` === parents[0])) throw new Error("no such parent task");
      const at = new Date(this.#now()).toISOString();
      const id = newTaskId();
      store.tasks.push({ id, title: clean, state, next: next ? tidy(next, 800) : "", refs: uniq, createdAt: at, updatedAt: at, claims: [] });
      return id;
    });
  }
}
