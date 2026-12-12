// The shared repo of a game kept without GitHub: a bare git repo beside the host's working folder
// (~/GlassGames/NAME.git, hub.json's project.shared). Co-devs fetch from it and push to it through the shared studio's
// SSH door, and the host's own folder pushes to it directly.
//
// The studio never writes the host's files. A fetch is served from a read-only copy the bridge keeps in the mirror
// folder (syncServed). A push lands in a scratch repo in the container, whose pre-receive hook (src/shared_hook.ts)
// sends the new commits here as a pack with the branch updates it asks for; the bridge applies them (applyPush): the
// objects in, then every branch moved forward only, from exactly the commit the pusher saw, all at once or not at all.
// No branch is deleted, none is moved backward, and nothing but branches is touched.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";

export interface Update {
  ref: string;
  old: string;
  new: string;
}

const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
export const isZero = (sha: string): boolean => /^0+$/.test(sha);
/** A branch, named plainly: refs/heads/NAME with letters, digits, dots, dashes, underscores and slashes. */
export const isBranch = (ref: string): boolean =>
  /^refs\/heads\/[\w][\w./-]{0,120}$/.test(ref) && !/\.\.|\/\/|\/\.|\.lock$|\/$|\.$|@\{/.test(ref);
/** At most this many branches in one push, so the list fits a request header. */
export const MAX_UPDATES = 20;
/** At most this much in one push's pack (a game's art is big; this is a guard, not a quota). */
export const MAX_PACK_BYTES = 4 * 1024 ** 3;

/** The branch updates a push asks for, checked: branches only, full object names, no deletes, no branch twice. */
export function parseUpdates(raw: unknown): Update[] {
  if (!Array.isArray(raw) || raw.length === 0) throw new Error("no branch to update");
  if (raw.length > MAX_UPDATES) throw new Error(`at most ${MAX_UPDATES} branches in one push`);
  const seen = new Set<string>();
  return raw.map((x) => {
    const u = x as Record<string, unknown>;
    const ref = String(u.ref ?? "");
    const old = String(u.old ?? "");
    const nw = String(u.new ?? "");
    if (!isBranch(ref)) throw new Error(`${ref.slice(0, 80) || "(nothing)"}: only branches are shared (refs/heads/NAME)`);
    if (seen.has(ref)) throw new Error(`${ref} twice`);
    seen.add(ref);
    if (!SHA.test(old) || !SHA.test(nw)) throw new Error(`${ref}: not a commit name`);
    if (isZero(nw)) throw new Error(`${ref}: branches aren't deleted from the shared repo`);
    return { ref, old, new: nw };
  });
}

/** git with no hooks, monitors or helpers of the repo's own, no system config and no prompts. */
const SAFE = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=", "-c", "protocol.ext.allow=never"];

/** Runs git, feeding it `input` (cut off past `maxIn` bytes); resolves to its output, rejects with its first error line. */
export function git(args: string[], o: { input?: Readable; maxIn?: number; timeoutMs?: number; env?: Record<string, string> } = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const p = spawn("git", [...SAFE, ...args], {
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", ...o.env },
      stdio: [o.input ? "pipe" : "ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    let failed: Error | undefined;
    const fail = (e: Error) => {
      failed ??= e;
      p.kill("SIGKILL");
    };
    const timer = setTimeout(() => fail(new Error("git took too long")), o.timeoutMs ?? 600_000);
    p.stdout!.on("data", (b: Buffer) => void (out.length < 1 << 20 && (out += b.toString("utf8"))));
    p.stderr!.on("data", (b: Buffer) => void (err.length < 1 << 16 && (err += b.toString("utf8"))));
    if (o.input && p.stdin) {
      let n = 0;
      o.input.on("data", (b: Buffer) => {
        n += b.length;
        if (o.maxIn !== undefined && n > o.maxIn) {
          fail(new Error("too big"));
          o.input!.destroy();
        }
      });
      o.input.on("error", (e) => fail(e));
      p.stdin.on("error", () => {});
      o.input.pipe(p.stdin);
    }
    p.on("error", (e) => fail(e));
    p.on("close", (code) => {
      clearTimeout(timer);
      if (failed) reject(failed);
      else if (code !== 0) reject(new Error((err.trim().split("\n").pop() ?? "").replace(/^(fatal|error): /, "").slice(0, 200) || `git ${args.find((a) => !a.startsWith("-")) ?? ""} failed`));
      else resolve(out);
    });
  });
}

const short = (ref: string) => ref.replace(/^refs\/heads\//, "");

/**
 * Applies a push to the bare repo. The pack's objects go in first (unreferenced until the branches move, so a push
 * refused after that changes nothing anyone sees); then each branch must move forward from the commit the pusher had
 * (`old`), and all of them move in one transaction: a branch someone else moved in the meantime fails the whole push.
 */
export async function applyPush(bare: string, updates: Update[], pack: Readable): Promise<string[]> {
  if (!updates.length) throw new Error("no branch to update");
  // The pack goes into a quarantine first, as git's own receive-pack does: a push refused (or cut off) leaves nothing
  // in the repo. Only an accepted one's pack moves in, just before its branches point into it.
  const objects = path.join(bare, "objects");
  const incoming = fs.mkdtempSync(path.join(objects, "incoming-"));
  fs.mkdirSync(path.join(incoming, "pack"));
  // (git splits this list at colons, so a path with one is given quoted, as git reads it.)
  const env = { GIT_OBJECT_DIRECTORY: incoming, GIT_ALTERNATE_OBJECT_DIRECTORIES: /[:"\\]/.test(objects) ? JSON.stringify(objects) : objects };
  try {
    await git(["-C", bare, "index-pack", "--stdin", "--fix-thin", "--strict"], { input: pack, maxIn: MAX_PACK_BYTES, env });
    for (const u of updates) {
      const kind = (await git(["-C", bare, "cat-file", "-t", u.new], { env }).catch(() => "")).trim();
      if (kind !== "commit") throw new Error(`${short(u.ref)}: the push didn't carry that commit`);
      if (isZero(u.old)) continue;
      const forward = await git(["-C", bare, "merge-base", "--is-ancestor", u.old, u.new], { env }).then(() => true, () => false);
      if (!forward) throw new Error(`${short(u.ref)} would lose shared changes: sync first (ggd sync), then share again`);
    }
    // In: each pack before its index (git uses a pack only through its index).
    const files = fs.readdirSync(path.join(incoming, "pack"));
    for (const f of [...files.filter((f) => f.endsWith(".pack")), ...files.filter((f) => !f.endsWith(".pack") && !f.startsWith("tmp_"))]) {
      fs.renameSync(path.join(incoming, "pack", f), path.join(objects, "pack", f));
    }
  } finally {
    fs.rmSync(incoming, { recursive: true, force: true });
  }
  const script = updates.map((u) => (isZero(u.old) ? `create ${u.ref} ${u.new}` : `update ${u.ref} ${u.new} ${u.old}`)).join("\n") + "\n";
  await git(["-C", bare, "update-ref", "--stdin"], { input: Readable.from([script]) }).catch(async (e: Error) => {
    // A branch someone moved since the pusher looked, or one already there: that's a race to sync. Anything else is
    // said as git says it.
    for (const u of updates) {
      const now = (await git(["-C", bare, "rev-parse", "-q", "--verify", u.ref]).catch(() => "")).trim();
      if ((isZero(u.old) && now) || (!isZero(u.old) && now !== u.old)) throw new Error("someone shared changes first: sync (ggd sync), then share again");
    }
    throw new Error(`the shared repo refused it: ${e.message}`);
  });
  return updates.map((u) => short(u.ref));
}

/** Quarantines a stopped bridge left behind (it was killed mid-push): an hour old, so none is still in use. */
export function sweepIncoming(bare: string, now = Date.now()): string[] {
  const objects = path.join(bare, "objects");
  const gone: string[] = [];
  for (const n of fs.existsSync(objects) ? fs.readdirSync(objects) : []) {
    if (!n.startsWith("incoming-")) continue;
    const p = path.join(objects, n);
    const st = fs.lstatSync(p);
    if (st.isDirectory() && now - st.mtimeMs > 3_600_000) (fs.rmSync(p, { recursive: true, force: true }), gone.push(n));
  }
  return gone;
}

/**
 * The read-only copy the studio serves fetches from: a bare mirror of the shared repo in the mirror folder (the
 * container mounts that folder read-only). Copied, not linked, and its HEAD follows the shared repo's.
 */
export async function syncServed(bare: string, dir: string): Promise<void> {
  if (!fs.existsSync(path.join(dir, "HEAD"))) {
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    await git(["clone", "--quiet", "--mirror", "--no-hardlinks", "--", bare, dir]);
  } else {
    const have = (await git(["-C", dir, "config", "--get", "remote.origin.url"]).catch(() => "")).trim();
    if (have !== bare) await git(["-C", dir, "remote", "set-url", "origin", bare]);
    await git(["-C", dir, "fetch", "--quiet", "--prune", "origin"]);
  }
  const head = (await git(["-C", bare, "symbolic-ref", "HEAD"]).catch(() => "")).trim();
  if (isBranch(head)) await git(["-C", dir, "symbolic-ref", "HEAD", head]);
}

/**
 * Calls `onChange` (once per burst, `quietMs` after the last change) when a branch of the shared repo moves: a co-dev's
 * push the bridge applied, or the host's own `ggd sync`, which pushes straight into the bare repo. Without it the host's
 * saves reached co-devs only at the bridge's next minute, and their sync said everything was shared meanwhile (found
 * live on 2026-12-12). Watches refs/ (loose branches) and the repo's own folder (packed-refs, HEAD). Where watching
 * fails, nothing is watched and the minute's sync still runs. Returns what stops it.
 */
export function watchShared(bare: string, onChange: () => void, quietMs = 300, log: (line: string) => void = () => undefined): () => void {
  let timer: NodeJS.Timeout | undefined;
  const poke = (): void => {
    clearTimeout(timer);
    timer = setTimeout(onChange, quietMs);
  };
  const watchers: fs.FSWatcher[] = [];
  for (const [dir, recursive] of [[path.join(bare, "refs"), true], [bare, false]] as const) {
    try {
      const w = fs.watch(dir, { recursive, persistent: false }, (_e, file) => {
        // In the repo's own folder only the ref files count: objects and locks come and go on every fetch and gc.
        if (!recursive && file !== "packed-refs" && file !== "HEAD") return;
        poke();
      });
      w.on("error", () => w.close());
      watchers.push(w);
    } catch (e) {
      // No watching here (a filesystem without it, or no inotify watches left): the minute's sync is left.
      log(`shared: not watching ${dir} (${(e as Error).message}); the studio's copy refreshes each minute`);
    }
  }
  return () => {
    clearTimeout(timer);
    for (const w of watchers) w.close();
  };
}

/**
 * One run of `fn` at a time. A call while it runs asks for one more run after it (however many calls ask), and
 * resolves when that run ends, so a caller always sees a run that started after it asked. A run's rejection goes to
 * its callers, who must handle it; `fn` must never await the function this returns (that run would wait on itself).
 */
export function oneAtATime(fn: () => Promise<void>): () => Promise<void> {
  let current: Promise<void> | undefined;
  let next: Promise<void> | undefined;
  const run = (): Promise<void> => {
    if (!current) {
      current = fn().finally(() => (current = undefined));
      return current;
    }
    next ??= current.then(
      () => ((next = undefined), run()),
      () => ((next = undefined), run()),
    );
    return next;
  };
  return run;
}

/**
 * The shared repo for a local game: a bare clone of the host's working folder at `bare`, refusing deletes and
 * backward moves even for the host's own pushes, and the working folder's remote pointing at it (`origin`, or
 * `studio` when the folder has an origin already). `glassgames.remote` in the folder's git config names that remote
 * for ggd sync. Made once; a run again finds it and leaves it as it is.
 */
export async function makeShared(work: string, wanted: string, run = git): Promise<{ bare: string; remote: string }> {
  // Already made for this folder: its remote says where.
  let set = (await run(["-C", work, "config", "--get", "glassgames.remote"]).catch(() => "")).trim();
  // A first run cut short (the repo made, the setting not yet written): a remote already pointing at it is that one.
  if (!set && fs.existsSync(path.join(wanted, "HEAD"))) {
    for (const r of (await run(["-C", work, "remote"]).catch(() => "")).split("\n").map((x) => x.trim()).filter(Boolean)) {
      if ((await run(["-C", work, "config", "--get", `remote.${r}.url`]).catch(() => "")).trim() === wanted) {
        await run(["-C", work, "config", "glassgames.remote", r]);
        set = r;
        break;
      }
    }
  }
  const setUrl = set ? (await run(["-C", work, "config", "--get", `remote.${set}.url`]).catch(() => "")).trim() : "";
  let bare = setUrl && path.isAbsolute(setUrl) ? setUrl : wanted;
  // Another folder's shared repo has the name (My Game and My-Game): this one gets the next free name.
  for (let n = 2; !setUrl && fs.existsSync(path.join(bare, "HEAD")) && n < 100; n++) bare = wanted.replace(/\.git$/, `-${n}.git`);
  if (!fs.existsSync(path.join(bare, "HEAD"))) {
    fs.mkdirSync(path.dirname(bare), { recursive: true });
    await run(["clone", "--quiet", "--bare", "--no-hardlinks", "--", work, bare]);
    await run(["-C", bare, "config", "receive.denyNonFastForwards", "true"]);
    await run(["-C", bare, "config", "receive.denyDeletes", "true"]);
  }
  const remotes = (await run(["-C", work, "remote"]).catch(() => "")).split("\n").map((r) => r.trim()).filter(Boolean);
  let remote = (await run(["-C", work, "config", "--get", "glassgames.remote"]).catch(() => "")).trim();
  if (!remote) {
    remote = remotes.includes("origin") ? "studio" : "origin";
    if (!remotes.includes(remote)) await run(["-C", work, "remote", "add", remote, bare]);
    await run(["-C", work, "config", "glassgames.remote", remote]);
  }
  await run(["-C", work, "fetch", "--quiet", remote]).catch(() => "");
  const branch = (await run(["-C", work, "symbolic-ref", "--short", "HEAD"]).catch(() => "")).trim();
  if (branch) await run(["-C", work, "branch", "--quiet", `--set-upstream-to=${remote}/${branch}`]).catch(() => "");
  return { bare, remote };
}
