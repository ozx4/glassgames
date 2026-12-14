// The project's work: items (tasks), their sub-tasks (items whose refs name a parent), who holds each one, and the
// actions on them. One interface, so the source can change: the hub's own task list (local.ts), a work connector
// (connector.ts), or the GlassWitness CLI on this computer, run as the owner (here). An item is called an Ion for
// historical reasons; its id is any work id (ids.ts), not only GlassWitness's.
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import os from "node:os";
import { isIonId, isWorkId } from "./ids.ts";

export const STATES = ["active", "ready", "blocked", "backlog", "done", "dropped"] as const;
export type State = (typeof STATES)[number];

export interface Ion {
  id: string;
  title: string;
  state: State;
  nextAction: string;
  updatedAt: string;
  holders: { holder: string; until: string; session: string }[];
  refs: string[];
  /** The Ion this one is a sub-task of. */
  parent?: string;
  /** The project phase (a phase:N ref). */
  phase?: string;
  files: string[];
  cards: string[];
  children: Ion[];
}

export interface WorkProvider {
  /** Every Ion carrying any of these refs, with sub-tasks hung under their parents. */
  list(refs: string[]): Promise<Ion[]>;
  claim(id: string, minutes?: number): Promise<void>;
  release(id: string): Promise<void>;
  move(id: string, state: State, next?: string): Promise<void>;
  /** Open a new Ion (a sub-task when refs name a parent); returns its id. */
  open(title: string, refs: string[], state?: State, next?: string): Promise<string>;
  /** Who this provider acts as. */
  readonly holder: string;
  /** Where the work comes from, in a few words, for status lines ("this hub's task list"). */
  readonly label?: string;
  /** One line on whether the provider is set up and what it holds, for `ggd task status`. */
  check?(): Promise<string>;
}

/** The tool behind a provider isn't there (not installed, not runnable): the studio says so in one line and goes on. */
export class Unavailable extends Error {}

/**
 * The tool can't be started: not installed (ENOENT), not runnable (EACCES), or, on Windows, EINVAL, which Node answers
 * for a `.cmd` or `.bat` shim (npm and scoop install their tools that way) because it won't run those without a shell.
 */
export const toolGone = (err: unknown, platform: NodeJS.Platform = process.platform): boolean => {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "EACCES" || (platform === "win32" && code === "EINVAL");
};

/** The one-line why, with the Windows way out: point the tool's variable at its real .exe. */
export const goneHint = (what: string, envVar: string, err: unknown, platform: NodeJS.Platform = process.platform): string =>
  platform === "win32" && (err as NodeJS.ErrnoException | undefined)?.code === "EINVAL"
    ? `${what} is a .cmd or .bat shim, which can't be started directly: set ${envVar} to the program's own .exe`
    : `${what} isn't installed here`;

type Exec = (args: string[]) => Promise<string>;
const glasswitness: Exec = (args) =>
  new Promise((resolve, reject) =>
    // The owner's own tool, with the owner's environment (its home and token). It never runs repo code.
    execFile(process.env.GLASSWITNESS_BIN ?? "glasswitness", args, { timeout: 15_000, maxBuffer: 16 << 20, encoding: "utf8" }, (err, stdout, stderr) => {
      if (!err) return resolve(stdout);
      if (toolGone(err)) return reject(new Unavailable(`${goneHint("GlassWitness", "GLASSWITNESS_BIN", err)} (work.kind "local" keeps tasks in the hub's own list)`));
      reject(new Error((stderr || err.message).trim().split("\n")[0].slice(0, 200)));
    }),
  );

/** A ref: a kind, a colon, then plain characters (repo:example-game, phase:1, parent:task:...). */
export const REF = /^[a-z]+:[\w./:@-]{1,120}$/;

/** Ions as nested sub-tasks, top-level ones first by state then recency. */
export function tree(flat: Ion[]): Ion[] {
  const byId = new Map(flat.map((i) => [i.id, { ...i, children: [] as Ion[] }]));
  const roots: Ion[] = [];
  for (const i of byId.values()) {
    const p = i.parent ? byId.get(i.parent) : undefined;
    if (p && p !== i) p.children.push(i);
    else roots.push(i);
  }
  const order = (a: Ion, b: Ion) => STATES.indexOf(a.state) - STATES.indexOf(b.state) || b.updatedAt.localeCompare(a.updatedAt);
  const sortAll = (xs: Ion[]) => (xs.sort(order), xs.forEach((x) => sortAll(x.children)));
  sortAll(roots);
  return roots;
}

/** Ion text is written by many people and agents: no control or invisible formatting characters reach anyone. */
export const tidy = (s: string, max: number) => s.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, " ").slice(0, max);
/** A value passed to a CLI can't start with "-", or it would read as a flag. */
export const value = (s: string) => (s.startsWith("-") ? `\u2010${s.slice(1)}` : s);

/** An Ion as GlassWitness prints it. */
export function parseIon(raw: Record<string, unknown>): Ion | undefined {
  const claims = Array.isArray(raw.claims) ? (raw.claims as Record<string, unknown>[]) : [];
  // GlassWitness leases always end; one that doesn't say when isn't a lease.
  const holders = claims.map((c) => ({ holder: String(c.holderId ?? ""), until: String(c.expiresAt ?? ""), session: String(c.sessionId ?? "") })).filter((h) => h.until);
  return cleanIon({ ...raw, holders }, isIonId);
}

/** A holder's lease is live when it has no end (a connector may not know one) or the end is ahead. */
const live = (until: string, now: number) => until === "" || Date.parse(until) > now;

/**
 * An item from any source (a CLI's output, a file, the bridge's answer) as the studio holds it: only the fields it
 * knows, text cleaned and cut, ids checked with `ok`, lapsed leases gone.
 */
export function cleanIon(raw: Record<string, unknown>, ok: (id: unknown) => boolean = isWorkId, now = Date.now()): Ion | undefined {
  if (!ok(raw.id) || typeof raw.title !== "string") return undefined;
  const refs = (Array.isArray(raw.refs) ? raw.refs : []).map(String);
  const holders = Array.isArray(raw.holders) ? (raw.holders as Record<string, unknown>[]) : [];
  const parent = refs.find((r) => r.startsWith("parent:"))?.slice("parent:".length);
  return {
    id: raw.id as string,
    title: tidy(raw.title, 300),
    state: (STATES as readonly string[]).includes(String(raw.state)) ? (raw.state as State) : "backlog",
    nextAction: typeof raw.nextAction === "string" ? tidy(raw.nextAction, 800) : "",
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt.slice(0, 40) : "",
    holders: holders.map((c) => ({ holder: tidy(String(c.holder ?? ""), 80), until: String(c.until ?? "").slice(0, 40), session: tidy(String(c.session ?? ""), 120) })).filter((c) => c.holder && live(c.until, now)),
    refs: refs.map((r) => tidy(r, 200)),
    ...(parent && ok(parent) ? { parent } : {}),
    ...(refs.find((r) => r.startsWith("phase:")) ? { phase: refs.find((r) => r.startsWith("phase:"))!.slice(6) } : {}),
    files: refs.filter((r) => r.startsWith("file:")).map((r) => r.slice(5)),
    cards: refs.filter((r) => /^(card|note):/.test(r)).map((r) => r.replace(/^(card|note):/, "")),
    children: [],
  };
}

/**
 * A login as a name in GlassWitness: plain characters kept, every other one written %XX, a long one cut with a hash
 * of the whole, so two different logins never share a holder.
 */
export function loginName(login: string): string {
  const plain = [...(login || "someone")].map((c) => (/[\w.@+-]/.test(c) ? c : [...Buffer.from(c)].map((b) => `%${b.toString(16).padStart(2, "0")}`).join(""))).join("");
  if (plain.length <= 60) return plain;
  return `${plain.slice(0, 48)}~${crypto.createHash("sha256").update(login).digest("hex").slice(0, 10)}`;
}

export class GlassWitnessCli implements WorkProvider {
  readonly holder: string;
  readonly label = "GlassWitness on this computer";
  readonly #session: string;
  readonly #exec: Exec;

  constructor(exec: Exec = glasswitness, who = os.userInfo().username) {
    this.#exec = exec;
    const name = loginName(who);
    this.holder = `person:${name}`;
    // One stable session per person, so a claim made in one studio can be released from the next.
    this.#session = `studio:${name}`;
  }

  async list(refs: string[]): Promise<Ion[]> {
    const byId = new Map<string, Ion>();
    for (const ref of refs) {
      if (!REF.test(ref)) throw new Error(`not a ref: ${ref}`);
      const out = JSON.parse(await this.#exec(["ions", "list", "--json", "--ref", ref, "--limit", "500"])) as { ions?: Record<string, unknown>[] };
      for (const raw of out.ions ?? []) {
        const ion = parseIon(raw);
        if (ion && !byId.has(ion.id)) byId.set(ion.id, ion);
      }
    }
    return tree([...byId.values()]);
  }

  async claim(id: string, minutes = 120): Promise<void> {
    if (!isIonId(id)) throw new Error("not an Ion id");
    await this.#exec(["ions", "claim", "--id", id, "--holder", this.holder, "--session", this.#session, "--ttl", String(Math.round(minutes * 60)), "--json"]);
  }

  async release(id: string): Promise<void> {
    if (!isIonId(id)) throw new Error("not an Ion id");
    await this.#exec(["ions", "release", "--id", id, "--session", this.#session]);
  }

  async move(id: string, state: State, next?: string): Promise<void> {
    if (!isIonId(id) || !(STATES as readonly string[]).includes(state)) throw new Error("not an Ion id or state");
    await this.#exec(["ions", "move", "--id", id, "--state", state, ...(next ? ["--next", value(tidy(next, 800))] : []), "--json"]);
  }

  async open(title: string, refs: string[], state: State = "ready", next?: string): Promise<string> {
    const clean = value(tidy(title, 200).trim());
    if (!clean) throw new Error("a task needs a title");
    for (const r of refs) if (!REF.test(r)) throw new Error(`not a ref: ${r}`);
    const out = JSON.parse(await this.#exec(["ions", "open", "--title", clean, "--state", state, ...(next ? ["--next", value(tidy(next, 800))] : []), ...refs.flatMap((r) => ["--ref", r]), "--json"])) as { ion?: { id?: string } };
    if (!out.ion?.id) throw new Error("GlassWitness didn't return the new Ion");
    return out.ion.id;
  }
}
