// The build context of the studio's Docker image: exactly the files the Dockerfile needs. From a source checkout the
// context is the checkout itself; a packaged ggd has no checkout, so the build embeds these files as one asset
// ("context.json") and extracts them to a cache folder before `docker build`.
//
// The cache is $XDG_CACHE_HOME/glassgames/context/<hash>, else ~/.cache/..., on macOS too: that is where this program
// already puts its config (~/.config/glassgames), so one convention holds on both systems, and Docker Desktop shares
// the home folder with its VM by default.
//
// contextHash() is the same in both modes (a sha256 over sorted path, mode and bytes of the same files). The image
// carries it as a label, so a running studio can be told apart from one built from older code.
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const CONTEXT_ASSET = "context.json";
export const CONTEXT_LABEL = "dev.glassgames.context";

export interface ContextFile {
  /** Relative, with forward slashes. */
  path: string;
  /** 0o755 or 0o644: only the executable bit matters to the image. */
  mode: number;
  data: Buffer;
}

/** The sources of the Dockerfile's COPY lines (the last word is the destination; --flags are skipped). */
export function copySources(dockerfile: string): string[] {
  const out: string[] = [];
  for (const line of dockerfile.replace(/\\\r?\n/g, " ").split(/\r?\n/)) {
    const m = /^\s*COPY\s+(.*)$/i.exec(line);
    if (!m) continue;
    const words = m[1].trim().split(/\s+/).filter((w) => !w.startsWith("--"));
    out.push(...words.slice(0, -1).map((w) => w.replace(/^\.\//, "").replace(/\/+$/, "")));
  }
  return out;
}

function walk(root: string, rel: string, into: string[]): void {
  const full = path.join(root, rel);
  const st = fs.statSync(full);
  if (st.isDirectory()) for (const e of fs.readdirSync(full).sort()) walk(root, `${rel}/${e}`, into);
  else if (st.isFile()) into.push(rel);
}

/** The context's file names: the Dockerfile and what its COPY lines name, from git's tracked files (else the folders as they are). */
export function contextPaths(root: string, o: { requireGit?: boolean } = {}): string[] {
  const sources = copySources(fs.readFileSync(path.join(root, "Dockerfile"), "utf8"));
  let listed: string[] | undefined;
  try {
    const out = execFileSync("git", ["-C", root, "ls-files", "-z", "--", ...sources], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    listed = out.split("\0").filter(Boolean);
    if (listed.length === 0) listed = undefined;
  } catch {
    // not a git checkout
  }
  if (!listed) {
    if (o.requireGit) throw new Error(`the build context comes from git's tracked files: run the build in a git checkout (${root} has none, or tracks none of the Dockerfile's COPY sources)`);
    listed = [];
    for (const s of sources) walk(root, s, listed);
  }
  return [...new Set(["Dockerfile", ...listed])].sort();
}

/** The context's files, read from a source tree. */
export function contextFiles(root: string, o: { requireGit?: boolean } = {}): ContextFile[] {
  return contextPaths(root, o).map((p) => {
    const full = path.join(root, p);
    return { path: p, mode: fs.statSync(full).mode & 0o111 ? 0o755 : 0o644, data: fs.readFileSync(full) };
  });
}

/** The same sha256 for the same files, in whatever order they are given. */
export function contextHash(files: ContextFile[]): string {
  const h = crypto.createHash("sha256");
  for (const f of [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    h.update(`${f.path}\0${f.mode.toString(8)}\0${f.data.length}\0`).update(f.data);
  }
  return h.digest("hex");
}

export const encodeContext = (files: ContextFile[]): string =>
  JSON.stringify({ files: files.map((f) => ({ path: f.path, mode: f.mode, data: f.data.toString("base64") })) });

export function decodeContext(json: string): ContextFile[] {
  const j = JSON.parse(json) as { files?: { path: unknown; mode: unknown; data: unknown }[] };
  if (!Array.isArray(j.files)) throw new Error("the embedded build context is malformed");
  return j.files.map((f) => {
    if (typeof f.path !== "string" || typeof f.mode !== "number" || typeof f.data !== "string") throw new Error("the embedded build context is malformed");
    return { path: f.path, mode: f.mode, data: Buffer.from(f.data, "base64") };
  });
}

export function cacheDir(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string {
  const base = env.XDG_CACHE_HOME && path.isAbsolute(env.XDG_CACHE_HOME) ? env.XDG_CACHE_HOME : path.join(home, ".cache");
  return path.join(base, "glassgames", "context");
}

const sha = (b: Buffer): string => crypto.createHash("sha256").update(b).digest("hex");

/**
 * The folder holds exactly the context: the expected entries and no others, only regular files (each with the bytes
 * the context has) and plain directories, no symlinks. It goes into an image that holds the studio's secrets.
 */
function complete(dir: string, files: ContextFile[]): boolean {
  const wantFiles = new Map(files.map((f) => [path.normalize(f.path), sha(f.data)]));
  const wantDirs = new Set<string>();
  for (const f of wantFiles.keys()) for (let d = path.dirname(f); d !== "." && d !== path.sep; d = path.dirname(d)) wantDirs.add(d);
  let seen = 0;
  const check = (rel: string): boolean => {
    const full = path.join(dir, rel);
    const st = fs.lstatSync(full);
    if (rel === "") return st.isDirectory();
    if (st.isDirectory()) return wantDirs.has(rel);
    if (!st.isFile() || !wantFiles.has(rel)) return false;
    seen++;
    return sha(fs.readFileSync(full)) === wantFiles.get(rel);
  };
  const walk = (rel: string): boolean => {
    if (!check(rel)) return false;
    if (!fs.lstatSync(path.join(dir, rel)).isDirectory()) return true;
    return fs.readdirSync(path.join(dir, rel)).every((e) => walk(path.join(rel, e)));
  };
  try {
    return walk("") && seen === wantFiles.size;
  } catch {
    return false;
  }
}

/** A real directory of ours, not a link someone put in its place. */
function ours(p: string): void {
  const st = fs.lstatSync(p);
  if (!st.isDirectory() || (process.getuid && st.uid !== process.getuid())) throw new Error(`${p} must be a plain folder owned by you (it is a link or someone else's): remove it`);
}

/**
 * Write the files to <cache>/<hash> (0700): into a temp folder, then renamed, so a folder under its hash is always
 * whole. Skipped when that folder is already there and whole. Returns the folder.
 */
export function extractContext(files: ContextFile[], env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string {
  const root = cacheDir(env, home);
  const dest = path.join(root, contextHash(files));
  // glassgames/ and context/: each is made 0700 or, if there, must be a plain folder of ours (checked before anything is written in it).
  fs.mkdirSync(path.dirname(path.dirname(root)), { recursive: true });
  for (const p of [path.dirname(root), root]) {
    if (!fs.lstatSync(p, { throwIfNoEntry: false })) fs.mkdirSync(p, { mode: 0o700 });
    ours(p);
  }
  if (fs.existsSync(dest) || fs.lstatSync(dest, { throwIfNoEntry: false })) {
    const st = fs.lstatSync(dest);
    if (st.isDirectory() && st.uid === process.getuid?.() && complete(dest, files)) return dest;
    fs.rmSync(dest, { recursive: true, force: true });
  }
  const tmp = fs.mkdtempSync(path.join(root, ".tmp-"));
  try {
    fs.chmodSync(tmp, 0o700);
    for (const f of files) {
      const rel = path.normalize(f.path);
      if (path.isAbsolute(rel) || rel.startsWith("..")) throw new Error(`the embedded build context names a path outside itself: ${f.path}`);
      const full = path.join(tmp, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true, mode: 0o700 });
      fs.writeFileSync(full, f.data, { mode: f.mode });
      fs.chmodSync(full, f.mode); // the umask must not take the executable bit
    }
    try {
      fs.renameSync(tmp, dest);
    } catch (e) {
      // Another run got there first: its folder is whole, so use it.
      if (!complete(dest, files)) throw e;
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  return dest;
}
