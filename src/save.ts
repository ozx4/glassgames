// The git-less commands, for a game kept without GitHub (or with it): plain words over an ordinary git repo, so a
// person needs no git and their coding agent still works with git as it always does.
//
//   ggd save [MESSAGE] [--dir PATH]    keep what you changed (everything in the folder but what .gitignore leaves out)
//   ggd sync [--dir PATH]              save, bring in everyone else's saves, share yours (with the studio, or GitHub)
//   ggd changes [--dir PATH]           what you changed since your last save, and what isn't shared yet
//   ggd history [N] [--dir PATH]       the last N saves (20), whose and when
//
// sync merges (it never rewrites anyone's history): when two people changed the same lines it stops, names the files,
// and leaves them for the person or their agent to settle; `ggd sync` again finishes it. The remote it shares with is
// the folder's `glassgames.remote` (set by ggd setup: the studio's shared repo, or origin), else origin.
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { toolPath, toolsRoot } from "./tools.ts";

export interface Git {
  (args: string[], cwd: string): Promise<{ ok: boolean; out: string; err: string }>;
}

/**
 * git: the copy that came with GlassGames when there is one (the Windows installer carries MinGit beside ggd.exe,
 * in git\cmd\git.exe), else GGD_GIT, else the git on the PATH.
 */
export function gitBin(env: NodeJS.ProcessEnv = process.env, exe = process.execPath, exists = fs.existsSync): string {
  if (env.GGD_GIT) return env.GGD_GIT;
  const beside = path.join(path.dirname(exe), "git", "cmd", process.platform === "win32" ? "git.exe" : "git");
  return exists(beside) ? beside : "git";
}

/**
 * gh: GH_BIN, else the copy that came with GlassGames when there is one (the Windows installer carries it beside ggd.exe, in
 * gh\\bin\\gh.exe), else the pinned copy GlassGames fetched into its own tools folder (src/tools.ts), else the gh on the PATH.
 * (A gh the person already has is used when setup finds it first: src/deps.ts `find`.)
 */
export function ghBin(env: NodeJS.ProcessEnv = process.env, exe = process.execPath, exists = fs.existsSync): string {
  if (env.GH_BIN) return env.GH_BIN;
  const beside = path.join(path.dirname(exe), "gh", "bin", process.platform === "win32" ? "gh.exe" : "gh");
  if (exists(beside)) return beside;
  try {
    const managed = toolPath("gh", { root: toolsRoot(env), exists });
    if (managed) return managed;
  } catch {
    // no pinned build for this computer: the PATH's
  }
  return "gh";
}

/** ssh for the studio: its host key learned the first time (Tailscale SSH: no keys of the person's own), then checked. */
const SSH = "ssh -o StrictHostKeyChecking=accept-new";

export const realGit: Git = (args, cwd) =>
  new Promise((resolve) =>
    execFile(gitBin(), ["-c", `core.sshCommand=${process.env.GIT_SSH_COMMAND ?? SSH}`, ...args], { cwd, encoding: "utf8", timeout: 1_800_000, maxBuffer: 32 << 20, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }, (err, out, e) =>
      resolve({ ok: !err, out: out ?? "", err: (e || (err?.message ?? "")).trim() }),
    ),
  );

const first = (s: string) => s.split("\n").map((l) => l.trim()).find(Boolean) ?? "";

/** What a save that brings in the others' saves is called (git would say "Merge remote-tracking branch 'origin/main'"). */
const BROUGHT_IN = "Brought in the others' saves";

/** The game folder this runs in: the git repo around `dir`. */
export async function folderOf(git: Git, dir: string): Promise<string> {
  const r = await git(["rev-parse", "--show-toplevel"], dir);
  if (!r.ok) throw new Error(`${dir} isn't a game folder (no git repo here): run it in your game's folder, or pass --dir PATH`);
  return r.out.trim();
}

async function remoteOf(git: Git, dir: string): Promise<string | undefined> {
  const set = (await git(["config", "--get", "glassgames.remote"], dir)).out.trim();
  const remotes = (await git(["remote"], dir)).out.split("\n").map((r) => r.trim());
  if (set && remotes.includes(set)) return set;
  return remotes.includes("origin") ? "origin" : undefined;
}

/**
 * The name saves are made under: the person's git name when set; else their Tailscale login (what the studio knows
 * them by), else their account on this computer, at localhost: never the computer's own name, which every save the
 * team shares would show (found live on 2026-12-12). Set in the folder once, so their agent's commits carry it too.
 */
async function ensureName(git: Git, dir: string, login: () => Promise<string | undefined>): Promise<string | undefined> {
  const name = (await git(["config", "user.name"], dir)).out.trim();
  const email = (await git(["config", "user.email"], dir)).out.trim();
  if (name && email) return undefined;
  const who = (await login()) ?? os.userInfo().username;
  const short = who.split("@")[0];
  if (!name) await git(["config", "user.name", short], dir);
  if (!email) await git(["config", "user.email", who.includes("@") ? who : `${who}@localhost`], dir);
  return short;
}

/** This computer's Tailscale login, when it is signed in as a person. */
export async function tailscaleLogin(): Promise<string | undefined> {
  return new Promise((resolve) =>
    execFile(process.env.TAILSCALE_BIN ?? "tailscale", ["status", "--json"], { timeout: 10_000, encoding: "utf8" }, (err, out) => {
      try {
        const j = JSON.parse(out) as { Self?: { UserID?: number; Tags?: string[] }; User?: Record<string, { LoginName?: string }> };
        resolve(!err && j.Self && !j.Self.Tags?.length ? j.User?.[String(j.Self.UserID)]?.LoginName : undefined);
      } catch {
        resolve(undefined);
      }
    }),
  );
}

export interface Opts {
  git?: Git;
  login?: () => Promise<string | undefined>;
  now?: () => Date;
  /** sync, settling a conflict: keep this person's version of these files, or the others'. */
  mine?: string[];
  theirs?: string[];
}

/** Files that look like secrets: never saved by ggd save (a person adds them to .gitignore, or saves them with git). */
export const SECRET = /(^|\/)(\.env(\.[\w.-]+)?|[^/]+\.(pem|key|p12|pfx|keystore|jks)|id_(rsa|dsa|ecdsa|ed25519)|\.npmrc|\.netrc|credentials(\.json)?)$/i;

/** Keeps everything changed in the folder as one save. */
export async function save(dir: string, message: string | undefined, o: Opts = {}): Promise<{ text: string; saved: boolean }> {
  const git = o.git ?? realGit;
  const root = await folderOf(git, dir);
  await git(["add", "--all"], root);
  // Anything that looks like a secret stays out, and the person is told.
  const secrets = (await git(["diff", "--cached", "--name-only", "-z", "--diff-filter=A"], root)).out.split("\0").filter((f) => f && SECRET.test(f));
  if (secrets.length) await git(["--literal-pathspecs", "reset", "--quiet", "--", ...secrets], root);
  const leftOut = secrets.length ? ` Left out ${secrets.join(", ")}: ${secrets.length === 1 ? "it looks" : "they look"} like a secret (add ${secrets.length === 1 ? "it" : "them"} to .gitignore to stop this note).` : "";
  if ((await git(["diff", "--cached", "--quiet"], root)).ok) return { text: `Nothing new to save.${leftOut}`, saved: false };
  const named = await ensureName(git, root, o.login ?? tailscaleLogin);
  const files = (await git(["diff", "--cached", "--name-only"], root)).out.split("\n").filter(Boolean).length;
  const when = (o.now?.() ?? new Date()).toISOString().slice(0, 16).replace("T", " ");
  const msg = (message ?? "").trim() || `Saved ${when}`;
  const r = await git(["-c", "commit.gpgsign=false", "commit", "--quiet", "-m", msg], root);
  if (!r.ok) throw new Error(`couldn't save: ${first(r.err)}`);
  return { text: `Saved: ${msg} (${files} file${files === 1 ? "" : "s"})${named ? `, as ${named}` : ""}.${leftOut}`, saved: true };
}

/** Saves, brings in everyone else's saves, and shares this folder's. */
export async function sync(dir: string, o: Opts = {}): Promise<{ text: string; code: number }> {
  const git = o.git ?? realGit;
  const root = await folderOf(git, dir);
  const lines: string[] = [];
  const conflicted = async () => (await git(["diff", "--name-only", "-z", "--diff-filter=U"], root)).out.split("\0").filter(Boolean);
  // A merge left open last time: finish it once every conflict is settled.
  if ((await git(["rev-parse", "-q", "--verify", "MERGE_HEAD"], root)).ok) {
    // Keep one side of a file, as asked: this person's (--mine) or the others' (--theirs), even where one side deleted it.
    // Names are taken literally (never as patterns: "*" or a folder would sweep up files that aren't in conflict), and
    // each must be one of the conflicted files.
    const open = await conflicted();
    for (const [side, stage, files] of [["--ours", "2", o.mine ?? []], ["--theirs", "3", o.theirs ?? []]] as const) {
      for (const f of files) {
        if (!open.includes(f)) return { text: `${f} isn't one of the conflicted files: ${open.join(", ") || "none"}.`, code: 1 };
        const stages = (await git(["--literal-pathspecs", "ls-files", "-u", "--", f], root)).out;
        const done = new RegExp(`^\\S+ \\S+ ${stage}\\t`, "m").test(stages)
          ? (await git(["--literal-pathspecs", "checkout", side, "--", f], root)).ok && (await git(["--literal-pathspecs", "add", "--", f], root)).ok
          : (await git(["--literal-pathspecs", "rm", "--quiet", "--", f], root)).ok;
        if (!done) return { text: `Couldn't keep ${side === "--ours" ? "your" : "their"} ${f}.`, code: 1 };
      }
    }
    // Settled means: a text file with git's conflict marks taken out. Art and other binary files, and a file one side
    // deleted, have no marks to take out: their side is chosen with --mine or --theirs.
    const unsettled: string[] = [];
    const pick: string[] = [];
    for (const f of await conflicted()) {
      // One side deleted it (git holds no "ours" or no "theirs" for it): a side must be chosen.
      const stages = (await git(["--literal-pathspecs", "ls-files", "-u", "--", f], root)).out;
      if (!/^\S+ \S+ 2\t/m.test(stages) || !/^\S+ \S+ 3\t/m.test(stages)) {
        pick.push(f);
        continue;
      }
      let text: string | undefined;
      try {
        const b = fs.readFileSync(path.join(root, f));
        text = b.subarray(0, 8000).includes(0) ? undefined : b.toString("utf8");
      } catch {
        text = undefined;
      }
      if (text === undefined) pick.push(f);
      else if (/^(<{7}|>{7}) /m.test(text)) unsettled.push(f);
    }
    if (unsettled.length || pick.length) {
      const say = [
        ...(unsettled.length ? [`Still conflicted: ${unsettled.join(", ")}. Take out the marked parts (or ask your agent), then ggd sync again.`] : []),
        ...(pick.length ? [`Changed on both sides, with nothing to merge line by line: ${pick.join(", ")}. Keep yours with ggd sync --mine FILE, or theirs with ggd sync --theirs FILE.`] : []),
      ];
      return { text: say.join("\n"), code: 1 };
    }
    await git(["add", "--all"], root);
    const r = await git(["-c", "commit.gpgsign=false", "commit", "--quiet", "-m", BROUGHT_IN], root);
    if (!r.ok) return { text: `Couldn't finish bringing changes in: ${first(r.err)}`, code: 1 };
    lines.push("Finished bringing in the others' changes.");
  }
  const saved = await save(root, "Work in progress", o);
  if (saved.saved) lines.push(saved.text);
  const remote = await remoteOf(git, root);
  if (!remote) return { text: [...lines, "This folder shares with nothing (no studio, no GitHub): your saves stay here."].join("\n"), code: 0 };
  const branch = (await git(["symbolic-ref", "--short", "HEAD"], root)).out.trim();
  if (!branch) return { text: [...lines, "This folder isn't on a branch: ask your agent to put it back on main."].join("\n"), code: 1 };
  for (let attempt = 0; attempt < 3; attempt++) {
    const f = await git(["fetch", "--quiet", remote], root);
    if (!f.ok) return { text: [...lines, `Couldn't reach ${remote}: ${first(f.err)}`].join("\n"), code: 1 };
    const theirs = `${remote}/${branch}`;
    if ((await git(["rev-parse", "-q", "--verify", theirs], root)).ok) {
      const incoming = Number((await git(["rev-list", "--count", `HEAD..${theirs}`], root)).out.trim() || 0);
      if (incoming) {
        // The merge is a save too: under the same name, never git's own guess (which carries the computer's name).
        await ensureName(git, root, o.login ?? tailscaleLogin);
        const m = await git(["-c", "commit.gpgsign=false", "merge", "--no-edit", "-m", BROUGHT_IN, "--quiet", theirs], root);
        if (!m.ok) {
          const files = await conflicted();
          if (files.length)
            return {
              text: [...lines, `You and someone else changed the same parts of: ${files.join(", ")}.`, "Settle them (or ask your agent: text files are marked), then ggd sync again. For art and other binary files, keep a side: ggd sync --mine FILE, or --theirs FILE."].join("\n"),
              code: 1,
            };
          return { text: [...lines, `Couldn't bring in the others' changes: ${first(m.err)}`].join("\n"), code: 1 };
        }
        lines.push(`Brought in ${incoming} save${incoming === 1 ? "" : "s"} from the others.`);
      }
    }
    const ahead = (await git(["rev-parse", "-q", "--verify", theirs], root)).ok ? Number((await git(["rev-list", "--count", `${theirs}..HEAD`], root)).out.trim() || 0) : 1;
    if (!ahead) return { text: [...lines, "Everything is shared."].join("\n"), code: 0 };
    const p = await git(["push", "--quiet", remote, `HEAD:refs/heads/${branch}`], root);
    if (p.ok) return { text: [...lines, `Shared ${ahead} save${ahead === 1 ? "" : "s"}.`].join("\n"), code: 0 };
    // Someone shared in between: bring theirs in and try again.
    if (!/fetch first|non-fast-forward|rejected|shared changes first|would lose/.test(p.err)) return { text: [...lines, `Couldn't share: ${first(p.err.replace(/^remote: /gm, ""))}`].join("\n"), code: 1 };
  }
  return { text: [...lines, "Others keep sharing at the same moment: try ggd sync again."].join("\n"), code: 1 };
}

/** What changed since the last save, and what isn't shared yet (from what this folder last heard; no network). */
export async function changes(dir: string, o: Opts = {}): Promise<string> {
  const git = o.git ?? realGit;
  const root = await folderOf(git, dir);
  const groups: Record<string, string[]> = { changed: [], new: [], removed: [] };
  for (const l of (await git(["status", "--porcelain=v1", "--untracked-files=all"], root)).out.split("\n").filter(Boolean)) {
    const code = l.slice(0, 2);
    const file = l.slice(3).replace(/^.* -> /, "");
    (code.includes("?") || code.includes("A") ? groups.new : code.includes("D") ? groups.removed : groups.changed).push(file);
  }
  const out: string[] = [];
  for (const [k, v] of Object.entries(groups)) if (v.length) out.push(`${k[0].toUpperCase()}${k.slice(1)}: ${v.slice(0, 20).join(", ")}${v.length > 20 ? ` and ${v.length - 20} more` : ""}`);
  if (!out.length) out.push("Nothing changed since your last save.");
  const up = (await git(["rev-parse", "-q", "--verify", "@{upstream}"], root)).ok;
  if (up) {
    const ahead = Number((await git(["rev-list", "--count", "@{upstream}..HEAD"], root)).out.trim() || 0);
    if (ahead) out.push(`${ahead} save${ahead === 1 ? "" : "s"} not shared yet (ggd sync shares them).`);
  }
  return out.join("\n");
}

/** The last saves: when, whose, what. */
export async function history(dir: string, n = 20, o: Opts = {}): Promise<string> {
  const git = o.git ?? realGit;
  const root = await folderOf(git, dir);
  const r = await git(["log", `-n${Math.max(1, Math.min(200, n))}`, "--format=%ar\t%an\t%s"], root);
  if (!r.ok) return "No saves yet.";
  // Older ggd syncs (and plain git pulls) left git's own wording: said the way ggd says it now.
  const rows = r.out.split("\n").filter(Boolean).map((l) => l.split("\t")).map(([when, who, what]) => [when, who, /^Merge remote-tracking branch '[^']*'$/.test(what ?? "") ? BROUGHT_IN : what]);
  if (!rows.length) return "No saves yet.";
  const w = Math.max(...rows.map((x) => x[0].length));
  return rows.map(([when, who, what]) => `${when.padEnd(w)}  ${who}: ${what}`).join("\n");
}
