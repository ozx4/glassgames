// Asset sources: a game repo and the command that turns its art code into an asset manifest (sprites, animations,
// scenes as palette indices; see README). The hub runs the command once per state of the repo and keeps the answer.
// The command is code from a repo collaborators push to: it runs through src/run.ts (bare environment, deadline,
// output cap), and what it prints is checked by src/manifest.ts before anyone unpacks it.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import type { HubConfig, SourceConfig } from "./config.ts";
import { validateManifest } from "./manifest.ts";
import { RunError, forceRemove, runCapped } from "./run.ts";
import { HUB_ROOT, selfArgv } from "./self.ts";

export { MANIFEST_FORMAT } from "./manifest.ts";

export interface Built {
  /** The commit the manifest was built from, with "+changes" when the working copy had uncommitted edits. */
  commit: string;
  builtAt: string;
  gz: Buffer;
}

export interface SourceDeps {
  /** Run a command and return its stdout. */
  run: (cmd: string[], cwd: string) => Promise<string>;
  /** The cache key for a repo's current state, and the commit to show. */
  state: (repo: string) => Promise<{ key: string; commit: string }>;
  now: () => number;
}

/**
 * The command a source runs, with `ggd scan ...` meaning this running ggd's own scanner: from source that is `node cli.ts
 * scan ...`, packaged it is the executable, and in the shared studio's container it is /app/src/cli.ts. Stored as "ggd"
 * so hub.json holds no path that goes stale when ggd moves or updates, and the container needs no host path.
 */
export function resolveCommand(cmd: string[]): string[] {
  return cmd[0] === "ggd" && cmd[1] === "scan" ? selfArgv(cmd.slice(1)) : cmd;
}

const BUILD_LIMITS = { timeoutMs: 180_000, maxBytes: 64 << 20 };
const GIT_LIMITS = { timeoutMs: 20_000, maxBytes: 1 << 20 };
/** How long a repo's state is trusted before git is asked again, so viewers can't make the hub run git per request. */
const STATE_FOR_MS = 3_000;
/** How long a failed build is remembered before the same state is tried again (a rebuild tries at once). */
const FAILED_FOR_MS = 30_000;
/** Manifests kept on disk per source. */
const KEEP_ON_DISK = 20;
/** A ref someone may ask for: a branch, tag or commit, never an option. */
const REF = /^[\w][\w./~^@{}-]{0,99}$/;

/** Untracked files' names, sizes and modification times (their contents aren't in `git diff`), hashed. */
function untrackedFingerprint(repo: string, listing: string): string {
  const h = crypto.createHash("sha256");
  const names = listing.split("\0").filter(Boolean).slice(0, 5000);
  for (const name of names) {
    try {
      const st = fs.statSync(path.join(repo, name));
      h.update(`${name}\0${st.size}\0${st.mtimeMs}\n`);
    } catch {
      h.update(`${name}\0gone\n`);
    }
  }
  return h.digest("hex");
}

export const defaultDeps: SourceDeps = {
  run: (cmd, cwd) => runCapped(cmd, cwd, BUILD_LIMITS),
  state: async (repo) => {
    const git = (args: string[], limits: typeof GIT_LIMITS & { mode?: "hash" }) => runCapped(["git", "--no-optional-locks", "-C", repo, ...args], repo, limits);
    const head = (await git(["rev-parse", "HEAD"], GIT_LIMITS)).trim();
    const changes = await git(["status", "--porcelain"], GIT_LIMITS);
    if (!changes.trim()) return { key: head, commit: head };
    // The diff can be large; it is hashed as it streams, never kept.
    const diff = await git(["diff", "HEAD"], { timeoutMs: 30_000, maxBytes: 256 << 20, mode: "hash" });
    const untracked = untrackedFingerprint(repo, await git(["ls-files", "--others", "--exclude-standard", "-z"], { timeoutMs: 20_000, maxBytes: 8 << 20 }));
    const h = crypto.createHash("sha256").update(changes).update(diff).update(untracked).digest("hex").slice(0, 12);
    return { key: `${head}-${h}`, commit: `${head}+changes` };
  },
  now: Date.now,
};

/** Bump when what a manifest means changes: older files on disk are then never served. */
const FORMAT_VERSION = "v3";

/** The hub-side scripts a command runs, with every file they import from the hub (followed through relative imports). */
function hubScripts(command: string[]): string[] {
  const seen = new Set<string>([path.join(HUB_ROOT, "src", "manifest.ts")]);
  const todo = command.map((a) => path.resolve(HUB_ROOT, a)).filter((f) => /\.(ts|mts|js|mjs)$/.test(f) && f.startsWith(HUB_ROOT + path.sep));
  while (todo.length && seen.size < 200) {
    const file = todo.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    let text = "";
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    for (const m of text.matchAll(/(?:from|import)\s*\(?\s*["'](\.{1,2}\/[^"']+)["']/g)) {
      const dep = path.resolve(path.dirname(file), m[1]);
      if (dep.startsWith(HUB_ROOT + path.sep) && !seen.has(dep)) todo.push(dep);
    }
  }
  return [...seen].sort();
}

const recipes = new Map<string, { stamp: string; files: string[]; recipe: string }>();

/**
 * A fingerprint of what turns a repo into a manifest: the command, the paths, the hub's manifest checks, and the
 * hub-side scripts the command runs with everything they import. Worked out again only when one of those files changes.
 */
function recipeOf(src: SourceConfig): string {
  const base = JSON.stringify([FORMAT_VERSION, src.command, src.paths ?? null, process.version]);
  const stampOf = (files: string[]) =>
    files
      .map((f) => {
        try {
          const st = fs.statSync(f);
          return `${f}:${st.size}:${st.mtimeMs}`;
        } catch {
          return `${f}:missing`;
        }
      })
      .join("|");
  const hit = recipes.get(src.id);
  if (hit && hit.stamp === `${base}|${stampOf(hit.files)}`) return hit.recipe;
  const files = hubScripts(src.command);
  const h = crypto.createHash("sha256").update(base);
  for (const f of files) {
    try {
      h.update(f).update(fs.readFileSync(f));
    } catch {
      h.update(`${f} missing`);
    }
  }
  const recipe = h.digest("hex").slice(0, 10);
  recipes.set(src.id, { stamp: `${base}|${stampOf(files)}`, files, recipe });
  return recipe;
}

export class Sources {
  readonly #cfg: Pick<HubConfig, "sources" | "dataDir">;
  readonly #deps: SourceDeps;
  readonly #cache = new Map<string, { key: string; built: Built }>();
  readonly #pending = new Map<string, Promise<Built>>();
  readonly #states = new Map<string, { at?: number; value: Promise<{ key: string; commit: string }> }>();
  readonly #failed = new Map<string, { until: number; error: RunError }>();

  constructor(cfg: Pick<HubConfig, "sources" | "dataDir">, deps: Partial<SourceDeps> = {}) {
    this.#cfg = cfg;
    this.#deps = { ...defaultDeps, ...deps };
  }

  list(): { id: string; name: string }[] {
    return this.#cfg.sources.map((s) => ({ id: s.id, name: s.name }));
  }

  find(id: string): SourceConfig | undefined {
    return this.#cfg.sources.find((s) => s.id === id);
  }

  #state(src: SourceConfig, fresh: boolean): Promise<{ key: string; commit: string }> {
    const hit = this.#states.get(src.id);
    // One check at a time per source, and a settled answer is trusted for a few seconds after it arrived.
    if (hit && (hit.at === undefined || (!fresh && this.#deps.now() - hit.at < STATE_FOR_MS))) return hit.value;
    const entry: { at?: number; value: Promise<{ key: string; commit: string }> } = { value: this.#deps.state(src.repo) };
    this.#states.set(src.id, entry);
    entry.value.then(
      () => (entry.at = this.#deps.now()),
      () => this.#states.get(src.id) === entry && this.#states.delete(src.id),
    );
    return entry.value;
  }

  /**
   * The manifest for a source's current state, built if this state hasn't been built yet. `fresh` asks git again
   * instead of trusting the last few seconds' answer; `force` also builds again a state already built (a rebuild).
   * Anyone may cause the build of the current state: there is one state at a time, and only people who change the
   * repo make new ones.
   */
  async manifest(id: string, opts: { force?: boolean; fresh?: boolean } = {}): Promise<Built> {
    const force = opts.force ?? false;
    const src = this.find(id);
    if (!src) throw new RunError(`no source ${id}`, `no source ${id}`);
    const { key, commit } = await this.#state(src, force || (opts.fresh ?? false));
    if (!force) {
      const hit = this.#hitWorking(id, key);
      if (hit) return hit;
      const failed = this.#failed.get(`w:${id}@${key}`);
      if (failed && failed.until > this.#deps.now()) throw failed.error;
    }
    const inflight = this.#pending.get(`w:${id}@${key}`);
    if (inflight) return inflight;
    return this.#queueWork(src, key, commit, force);
  }

  /** A working-copy build of this state, from memory or disk. */
  #hitWorking(id: string, key: string): Built | undefined {
    const hit = this.#cache.get(id);
    if (hit?.key === key) return hit.built;
    const disk = this.#readDisk(id, `w-${key}`);
    if (disk) this.#cache.set(id, { key, built: disk });
    return disk;
  }

  /**
   * One working-copy build runs per source, and at most one waits behind it. The waiting one builds whatever the
   * state is when its turn comes, so a stream of saves costs two builds, not one per save.
   */
  #queueWork(src: SourceConfig, key: string, commit: string, force: boolean): Promise<Built> {
    let w = this.#work.get(src.id);
    if (!w) this.#work.set(src.id, (w = {}));
    const lane = w;
    if (!lane.running && !lane.next) return this.#startWork(src, lane, key, commit);
    // A rebuild asked for while one waits makes the waiting one a rebuild too.
    if (force) lane.force = true;
    if (lane.next) return lane.next;
    const before = lane.running!;
    const next = (async (): Promise<Built> => {
      await before.catch(() => undefined);
      let now: { key: string; commit: string };
      try {
        now = await this.#state(src, true);
      } catch (e) {
        lane.force = false;
        throw e;
      } finally {
        lane.next = undefined;
      }
      const forced = lane.force === true;
      lane.force = false;
      if (!forced) {
        const hit = this.#hitWorking(src.id, now.key);
        if (hit) return hit;
        const failed = this.#failed.get(`w:${src.id}@${now.key}`);
        if (failed && failed.until > this.#deps.now()) throw failed.error;
      }
      return this.#pending.get(`w:${src.id}@${now.key}`) ?? this.#startWork(src, lane, now.key, now.commit);
    })();
    lane.next = next;
    return next;
  }

  #startWork(src: SourceConfig, lane: { running?: Promise<Built> }, key: string, commit: string): Promise<Built> {
    const job = this.#build(src, key, commit);
    lane.running = job;
    this.#pending.set(`w:${src.id}@${key}`, job);
    job
      .finally(() => {
        if (lane.running === job) lane.running = undefined;
        this.#pending.delete(`w:${src.id}@${key}`);
      })
      .catch(() => undefined);
    return job;
  }

  async #build(src: SourceConfig, key: string, commit: string): Promise<Built> {
    try {
      const built = await this.#run(src, commit);
      // If the repo changed while the command ran, this answer may not match the key it was asked under: hand it back,
      // but keep nothing.
      const after = await this.#deps.state(src.repo).catch(() => undefined);
      if (after?.key !== key) return built;
      this.#cache.set(src.id, { key, built });
      this.#failed.delete(`w:${src.id}@${key}`);
      this.#writeDisk(src.id, `w-${key}`, built);
      return built;
    } catch (e) {
      const error = e instanceof RunError ? e : new RunError("the build failed", (e as Error).message);
      const t = this.#deps.now();
      for (const [k, v] of this.#failed) if (v.until <= t) this.#failed.delete(k);
      this.#failed.set(`w:${src.id}@${key}`, { until: t + FAILED_FOR_MS, error });
      throw error;
    }
  }

  readonly #atCache = new Map<string, Built>();
  readonly #work = new Map<string, { running?: Promise<Built>; next?: Promise<Built>; force?: boolean }>();
  #atQueue: Promise<unknown> = Promise.resolve();
  #atWaiting = 0;

  /** The full commit a ref names in a source's repo. */
  async resolve(id: string, ref: string): Promise<string> {
    const src = this.find(id);
    if (!src) throw new RunError(`no source ${id}`, `no source ${id}`);
    if (!REF.test(ref)) throw new RunError(`"${ref.slice(0, 40)}" isn't a branch, tag or commit`, `bad ref ${JSON.stringify(ref.slice(0, 100))}`);
    const out = await runCapped(["git", "--no-optional-locks", "-C", src.repo, "rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`], src.repo, GIT_LIMITS).catch(() => {
      throw new RunError(`no commit "${ref.slice(0, 40)}" in ${src.name}`, `rev-parse ${ref} failed in ${src.repo}`);
    });
    const sha = out.trim();
    if (!/^[0-9a-f]{40}$/.test(sha)) throw new RunError(`no commit "${ref.slice(0, 40)}" in ${src.name}`, `rev-parse gave ${sha.slice(0, 80)}`);
    return sha;
  }

  /**
   * The manifest as a commit drew it: that commit's files are exported into a scratch folder (the working copy is
   * never touched) and the source's command runs there. One such build runs at a time. With `build: false` (a viewer)
   * only what is already built is served: a commit not built yet is refused here, where the build would start, so
   * nothing evicted between a check and the read can slip through.
   */
  async manifestAt(id: string, ref: string, opts: { build?: boolean } = {}): Promise<Built> {
    const src = this.find(id);
    if (!src) throw new RunError(`no source ${id}`, `no source ${id}`);
    const sha = await this.resolve(id, ref);
    // (A clean working copy's build isn't used for its commit: it ran in the repo, where ignored files and paths
    // outside the source's can change what the command prints.)
    const hit = this.#atCache.get(`${id}@${sha}`) ?? this.#readDisk(id, `a-${sha}`);
    if (hit) return this.#keepAt(id, sha, hit);
    const failed = this.#failed.get(`a:${id}@${sha}`);
    if (failed && failed.until > this.#deps.now()) throw failed.error;
    const inflight = this.#pending.get(`a:${id}@${sha}`);
    if (inflight) return inflight;
    // Only a caller that says so may build (people's own tools, devs on the hub). Anyone may cause the build of the
    // current HEAD: like the working copy, there is one at a time and only people who change the repo make new ones.
    if (opts.build !== true && (await this.resolve(id, "HEAD")) !== sha) throw new RunError(`${ref.slice(0, 40)} isn't built yet: ask a dev to open it first`, `a viewer asked for unbuilt ${ref.slice(0, 40)} (${sha.slice(0, 12)})`, 403);
    // The answer (or a failure) may have arrived while HEAD was looked up.
    const late = this.#atCache.get(`${id}@${sha}`) ?? this.#pending.get(`a:${id}@${sha}`);
    if (late) return late;
    const lateFail = this.#failed.get(`a:${id}@${sha}`);
    if (lateFail && lateFail.until > this.#deps.now()) throw lateFail.error;
    // Builds at commits queue one at a time; past a few waiting, ask again later rather than pile up.
    if (this.#atWaiting >= 3) throw new RunError("the hub is busy building other commits; try again in a minute", `source ${id}: ${this.#atWaiting} builds at commits already waiting`, 503);
    this.#atWaiting++;
    const job = (this.#atQueue = this.#atQueue.catch(() => undefined).then(() => this.#buildAt(src, sha))) as Promise<Built>;
    this.#pending.set(`a:${id}@${sha}`, job);
    job
      .finally(() => {
        this.#pending.delete(`a:${id}@${sha}`);
        this.#atWaiting--;
      })
      .catch(() => undefined);
    return job;
  }

  #keepAt(id: string, sha: string, built: Built): Built {
    this.#atCache.set(`${id}@${sha}`, built);
    while (this.#atCache.size > 16) this.#atCache.delete(this.#atCache.keys().next().value as string);
    return built;
  }

  async #buildAt(src: SourceConfig, sha: string): Promise<Built> {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hub-at-"));
    try {
      const tree = path.join(tmp, "tree");
      fs.mkdirSync(tree);
      // In the shared studio's container the runner builds as another user: it must be able to write here, and what
      // it writes can be cleaned up afterwards (it works with umask 000).
      if (process.env.HUB_RUNNER) for (const d of [tmp, tree]) fs.chmodSync(d, 0o777);
      // The files' total size is known from git before a byte is written: a pushed giant can't fill the disk.
      const listing = await runCapped(["git", "--no-optional-locks", "-C", src.repo, "ls-tree", "-r", "-l", "-z", sha, "--", ...(src.paths ?? ["."])], src.repo, { timeoutMs: 30_000, maxBytes: 32 << 20 });
      let size = 0;
      let count = 0;
      for (const entry of listing.split("\0")) {
        const m = /^\d+ blob [0-9a-f]+ +(\d+)\t/.exec(entry);
        if (!m) continue;
        count++;
        // Each file costs a tar header and padding, and a block on disk once unpacked.
        size += Number(m[1]) + 4096;
      }
      if (size > 512 << 20 || count > 100_000) throw new RunError("that commit's files are too big to build here; give the source fewer paths", `source ${src.id}: ${sha} has ${count} files, about ${size} bytes`);
      await runCapped(["git", "--no-optional-locks", "-C", src.repo, "archive", "--format=tar", "-o", path.join(tmp, "src.tar"), sha, "--", ...(src.paths ?? ["."])], src.repo, { timeoutMs: 60_000, maxBytes: 1 << 20 });
      await runCapped(["tar", "-xf", path.join(tmp, "src.tar"), "-C", tree], tmp, { timeoutMs: 60_000, maxBytes: 1 << 20 });
      const built = await this.#run({ ...src, repo: tree }, sha);
      this.#failed.delete(`a:${src.id}@${sha}`);
      this.#writeDisk(src.id, `a-${sha}`, built);
      return this.#keepAt(src.id, sha, built);
    } catch (e) {
      const error = e instanceof RunError ? e : new RunError("the build failed", (e as Error).message);
      this.#failed.set(`a:${src.id}@${sha}`, { until: this.#deps.now() + FAILED_FOR_MS, error });
      throw error;
    } finally {
      // In the container the runner's user made what's in here: it clears its own files first.
      if (process.env.HUB_RUNNER) await runCapped(["/bin/rm", "-rf", "--", path.join(tmp, "tree"), path.join(tmp, "src.tar")], tmp, { timeoutMs: 60_000, maxBytes: 1 << 16 }).catch(() => undefined);
      forceRemove(tmp);
    }
  }

  /** Run a source's command and check what it prints. */
  async #run(src: SourceConfig, commit: string): Promise<Built> {
    const cmd = resolveCommand(src.command.map((c) => c.replaceAll("{repo}", src.repo)));
    const out = await this.#deps.run(cmd, HUB_ROOT);
    let parsed: unknown;
    try {
      parsed = JSON.parse(out);
    } catch {
      throw new RunError("the source printed something that isn't JSON", `source ${src.id}: output is not JSON`);
    }
    try {
      validateManifest(parsed);
    } catch (e) {
      throw new RunError("the source's manifest failed its checks", `source ${src.id}: ${(e as Error).message}`);
    }
    return { commit, builtAt: new Date(this.#deps.now()).toISOString(), gz: zlib.gzipSync(out) };
  }

  /** Each source keeps its own folder, and the file names carry the format's version: files from before a change in
   * how manifests are checked are never served. */
  #dir(id: string): string {
    return path.join(this.#cfg.dataDir, "manifests", id);
  }

  #file(id: string, key: string): string {
    const src = this.find(id);
    const recipe = src ? recipeOf(src) : "none";
    return path.join(this.#dir(id), `${key.replace(/[^a-z0-9-]/gi, "")}.${recipe}.json.gz`);
  }

  #readDisk(id: string, key: string): Built | undefined {
    try {
      const file = this.#file(id, key);
      const meta = JSON.parse(fs.readFileSync(`${file}.meta`, "utf8")) as { commit: string; builtAt: string };
      return { commit: meta.commit, builtAt: meta.builtAt, gz: fs.readFileSync(file) };
    } catch {
      return undefined;
    }
  }

  #writeDisk(id: string, key: string, built: Built): void {
    try {
      const file = this.#file(id, key);
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      // Each file appears whole or not at all, the data before the meta that says it's there.
      const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
      fs.writeFileSync(tmp, built.gz, { mode: 0o600 });
      fs.renameSync(tmp, file);
      fs.writeFileSync(`${tmp}.meta`, JSON.stringify({ commit: built.commit, builtAt: built.builtAt }), { mode: 0o600 });
      fs.renameSync(`${tmp}.meta`, `${file}.meta`);
      this.#prune(id);
    } catch {
      // The disk copy only saves a rebuild after a restart.
    }
  }

  /** Keep the newest few manifests per source. */
  #prune(id: string): void {
    const dir = this.#dir(id);
    const mine = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith(".json.gz") && !f.includes(".tmp"))
      .map((f) => ({ f, t: fs.statSync(path.join(dir, f)).mtimeMs }))
      .sort((a, b) => b.t - a.t);
    for (const { f } of mine.slice(KEEP_ON_DISK)) {
      fs.rmSync(path.join(dir, f), { force: true });
      fs.rmSync(path.join(dir, `${f}.meta`), { force: true });
    }
    // Half-written files a crash left behind.
    const old = this.#deps.now() - 10 * 60_000;
    for (const f of fs.readdirSync(dir)) {
      if (!/\.tmp(\.meta)?$/.test(f)) continue;
      try {
        if (fs.statSync(path.join(dir, f)).mtimeMs < old) fs.rmSync(path.join(dir, f), { force: true });
      } catch {
        // Gone already.
      }
    }
  }
}
