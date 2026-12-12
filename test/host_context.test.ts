import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { cacheDir, contextFiles, contextHash, contextPaths, copySources, decodeContext, encodeContext, extractContext, type ContextFile } from "../src/host_context.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const tmp = (): string => fs.mkdtempSync(path.join(os.tmpdir(), "ggd-ctx-"));
const files = (): ContextFile[] => [
  { path: "Dockerfile", mode: 0o644, data: Buffer.from("FROM x\n") },
  { path: "bin/studio-shell", mode: 0o755, data: Buffer.from("#!/bin/sh\n") },
  { path: "src/a.ts", mode: 0o644, data: Buffer.from([0, 255, 1]) },
];

test("every COPY source in the Dockerfile is covered by the embedded context's file list, and the executables stay executable", () => {
  const sources = copySources(fs.readFileSync(path.join(ROOT, "Dockerfile"), "utf8"));
  assert.ok(sources.length >= 5, `parsed ${sources.join(", ")}`);
  const list = contextPaths(ROOT);
  assert.ok(list.includes("Dockerfile"));
  for (const s of sources) assert.ok(list.some((p) => p === s || p.startsWith(`${s}/`)), `${s} is not in the context`);
  // A source folder is covered whole: every tracked file in it.
  const modes = new Map(contextFiles(ROOT).map((f) => [f.path, f.mode]));
  assert.equal(modes.get("bin/studio-shell"), 0o755);
  // The entrypoint's bit is whatever the checkout has (the Dockerfile chmods it itself); a context never changes a mode.
  assert.equal(modes.get("docker/entrypoint.sh"), fs.statSync(path.join(ROOT, "docker/entrypoint.sh")).mode & 0o111 ? 0o755 : 0o644);
  assert.equal(modes.get("package.json"), 0o644);
  // Nothing the Dockerfile doesn't name (tests, docs, node_modules) is shipped.
  assert.ok(list.every((p) => p === "Dockerfile" || sources.some((s) => p === s || p.startsWith(`${s}/`))));
});

test("copySources reads flags, several sources and continued lines", () => {
  assert.deepEqual(copySources("FROM x\nCOPY --chown=a:b a ./b/ /dst/\nCOPY x \\\n  y /z\nRUN echo COPY no\n"), ["a", "b", "x", "y"]);
});

test("the image makes all of /app readable to the studio user after the last COPY into it, whatever the context's folder modes", () => {
  // Found live on 2026-12-12: a packaged ggd extracts its context with 0700 folders, COPY kept them, and the door
  // (node /app/src/studio/session.ts, run as studio) failed with "Cannot find module".
  const lines = fs.readFileSync(path.join(ROOT, "Dockerfile"), "utf8").split("\n");
  const lastCopy = lines.findLastIndex((l) => /^COPY(\s+--\S+)*\s+\S+\s+(\.\/|\/app)/.test(l));
  const chmod = lines.findIndex((l, i) => i > lastCopy && /chmod -R a\+rX,go-w \/app(\s|$)/.test(l));
  assert.ok(lastCopy > 0 && chmod > lastCopy, "a RUN chmod -R a+rX,go-w /app follows the last COPY into /app");
});

test("the context hash is stable, ignores order, and changes with a path, a mode or a byte", () => {
  const f = files();
  const h = contextHash(f);
  assert.match(h, /^[0-9a-f]{64}$/);
  assert.equal(contextHash(files()), h);
  assert.equal(contextHash([...f].reverse()), h);
  assert.notEqual(contextHash(files().map((x) => (x.path === "src/a.ts" ? { ...x, data: Buffer.from([0, 255, 2]) } : x))), h);
  assert.notEqual(contextHash(files().map((x) => (x.path === "bin/studio-shell" ? { ...x, mode: 0o644 } : x))), h);
  assert.notEqual(contextHash(files().map((x) => (x.path === "src/a.ts" ? { ...x, path: "src/b.ts" } : x))), h);
  // What the build embeds hashes like the source tree it came from.
  assert.equal(contextHash(decodeContext(encodeContext(contextFiles(ROOT)))), contextHash(contextFiles(ROOT)));
});

test("extraction writes the files with their modes into a 0700 folder under the hash, and is idempotent", () => {
  const home = tmp();
  const env = { XDG_CACHE_HOME: path.join(home, "cache") };
  const f = files();
  const dir = extractContext(f, env, home);
  assert.equal(dir, path.join(cacheDir(env, home), contextHash(f)));
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.join(dir, "bin/studio-shell")).mode & 0o777, 0o755);
  assert.equal(fs.statSync(path.join(dir, "Dockerfile")).mode & 0o777, 0o644);
  assert.deepEqual(fs.readFileSync(path.join(dir, "src/a.ts")), Buffer.from([0, 255, 1]));
  // Again: nothing is written, and nothing stray is left beside it.
  const before = fs.statSync(path.join(dir, "src/a.ts")).ino;
  assert.equal(extractContext(f, env, home), dir);
  assert.equal(fs.statSync(path.join(dir, "src/a.ts")).ino, before);
  assert.deepEqual(fs.readdirSync(cacheDir(env, home)), [contextHash(f)]);
  // A folder that lost a file is made again whole; other code gets its own folder.
  fs.rmSync(path.join(dir, "src/a.ts"));
  assert.equal(extractContext(f, env, home), dir);
  assert.ok(fs.existsSync(path.join(dir, "src/a.ts")));
  assert.notEqual(extractContext(f.slice(0, 2), env, home), dir);
});

test("the cache is under XDG_CACHE_HOME when absolute, else ~/.cache; a path leaving the folder is refused", () => {
  assert.equal(cacheDir({ XDG_CACHE_HOME: "/c" }, "/h"), "/c/glassgames/context");
  assert.equal(cacheDir({ XDG_CACHE_HOME: "rel" }, "/h"), "/h/.cache/glassgames/context");
  assert.equal(cacheDir({}, "/h"), "/h/.cache/glassgames/context");
  const home = tmp();
  assert.throws(() => extractContext([{ path: "../evil", mode: 0o644, data: Buffer.from("x") }], {}, home), /outside/);
  assert.ok(!fs.existsSync(path.join(home, ".cache", "glassgames", "evil")));
});

test("a folder under the hash that isn't exactly the context is made again: an extra file, a changed same-size file, a symlink", () => {
  const home = tmp();
  const env = { XDG_CACHE_HOME: path.join(home, "cache") };
  const f = files();
  const dir = extractContext(f, env, home);
  const same = (): void => {
    assert.equal(extractContext(f, env, home), dir);
    assert.deepEqual(fs.readdirSync(path.join(dir, "src")), ["a.ts"]);
    assert.deepEqual(fs.readdirSync(dir).sort(), ["Dockerfile", "bin", "src"]);
    assert.deepEqual(fs.readFileSync(path.join(dir, "src/a.ts")), Buffer.from([0, 255, 1]));
    assert.ok(fs.lstatSync(path.join(dir, "src/a.ts")).isFile());
  };
  fs.writeFileSync(path.join(dir, "src/planted.ts"), "x");
  same();
  fs.mkdirSync(path.join(dir, "src/empty"));
  same();
  fs.writeFileSync(path.join(dir, "src/a.ts"), Buffer.from([0, 255, 9]));
  same();
  fs.rmSync(path.join(dir, "src/a.ts"));
  fs.symlinkSync("/etc/hosts", path.join(dir, "src/a.ts"));
  same();
  fs.writeFileSync(path.join(dir, "top"), "x");
  same();
});

test("a parent folder that is a symlink is refused", () => {
  const home = tmp();
  const elsewhere = tmp();
  fs.mkdirSync(path.join(home, "cache"));
  fs.symlinkSync(elsewhere, path.join(home, "cache", "glassgames"));
  assert.throws(() => extractContext(files(), { XDG_CACHE_HOME: path.join(home, "cache") }, home), /plain folder/);
  assert.deepEqual(fs.readdirSync(elsewhere), []);
  const h2 = tmp();
  fs.mkdirSync(path.join(h2, "cache", "glassgames"), { recursive: true });
  fs.symlinkSync(elsewhere, path.join(h2, "cache", "glassgames", "context"));
  assert.throws(() => extractContext(files(), { XDG_CACHE_HOME: path.join(h2, "cache") }, h2), /plain folder/);
});

test("the build refuses to make a context outside a git checkout", () => {
  const d = tmp();
  fs.writeFileSync(path.join(d, "Dockerfile"), "FROM x\nCOPY a /a\n");
  fs.writeFileSync(path.join(d, "a"), "x");
  assert.throws(() => contextFiles(d, { requireGit: true }), /git/);
  assert.deepEqual(contextFiles(d).map((x) => x.path), ["Dockerfile", "a"]);
});
