// The git-less commands (src/save.ts), with real git: two people's folders sharing through a bare repo, as a game
// without GitHub shares through the studio's.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { changes, ghBin, gitBin, history, save, sync } from "../src/save.ts";

// No one's own git settings: a name only where a test gives one.
const empty = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "gg-save-cfg-")), "gitconfig");
fs.writeFileSync(empty, "[init]\n\tdefaultBranch = main\n");
process.env.GIT_CONFIG_GLOBAL = empty;
process.env.GIT_CONFIG_NOSYSTEM = "1";

const git = (cwd: string, ...args: string[]) => {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};

/** A shared bare repo with one save, and two people's clones of it. */
function team() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gg-save-"));
  const start = path.join(dir, "start");
  fs.mkdirSync(start);
  git(start, "init", "--quiet");
  fs.writeFileSync(path.join(start, "level.txt"), "one\ntwo\nthree\n");
  git(start, "add", "level.txt");
  git(start, "-c", "user.name=host", "-c", "user.email=host@example.com", "commit", "--quiet", "-m", "start");
  const bare = path.join(dir, "game.git");
  git(dir, "clone", "--quiet", "--bare", start, bare);
  const ada = path.join(dir, "ada");
  const jun = path.join(dir, "jun");
  git(dir, "clone", "--quiet", bare, ada);
  git(dir, "clone", "--quiet", bare, jun);
  return { dir, bare, ada, jun };
}
const as = (login: string) => ({ login: async () => login });

test("save: everything changed as one save, named by the person's Tailscale login when git has no name", async () => {
  const t = team();
  assert.equal((await save(t.ada, undefined, as("ada@example.com"))).text, "Nothing new to save.");
  fs.writeFileSync(path.join(t.ada, "sprite.png"), "art");
  fs.writeFileSync(path.join(t.ada, "level.txt"), "one\nTWO\nthree\n");
  const r = await save(path.join(t.ada), "New sprite", as("ada@example.com"));
  assert.equal(r.text, "Saved: New sprite (2 files), as ada.");
  assert.equal(git(t.ada, "config", "user.email"), "ada@example.com", "the folder keeps the name, for the agent's commits too");
  assert.equal(git(t.ada, "log", "-1", "--format=%an <%ae> %s"), "ada <ada@example.com> New sprite");
  assert.equal(await changes(t.ada), "Nothing changed since your last save.\n1 save not shared yet (ggd sync shares them).");
  fs.writeFileSync(path.join(t.ada, "notes.md"), "x");
  fs.rmSync(path.join(t.ada, "sprite.png"));
  assert.equal((await changes(t.ada)).split("\n")[0], "New: notes.md");
  assert.match(await history(t.ada), /ada: New sprite\n.*host: start/);
  fs.rmSync(t.dir, { recursive: true, force: true });
});

test("sync: shares one person's saves and brings them into the other's folder", async () => {
  const t = team();
  fs.writeFileSync(path.join(t.ada, "boss.txt"), "boss\n");
  const a = await sync(t.ada, as("ada@example.com"));
  assert.equal(a.code, 0, a.text);
  assert.match(a.text, /Saved: Work in progress \(1 file\), as ada\.\nShared 1 save\./);
  const j = await sync(t.jun, as("jun@example.com"));
  assert.equal(j.code, 0, j.text);
  assert.match(j.text, /Brought in 1 save from the others\.\nEverything is shared\./);
  assert.equal(fs.readFileSync(path.join(t.jun, "boss.txt"), "utf8"), "boss\n");
  // Both change different lines at once: both kept, by a merge (no one's history rewritten).
  fs.writeFileSync(path.join(t.ada, "level.txt"), "ONE\ntwo\nthree\n");
  fs.writeFileSync(path.join(t.jun, "level.txt"), "one\ntwo\nTHREE\n");
  assert.equal((await sync(t.ada, as("ada@example.com"))).code, 0);
  const both = await sync(t.jun, as("jun@example.com"));
  assert.equal(both.code, 0, both.text);
  assert.equal(fs.readFileSync(path.join(t.jun, "level.txt"), "utf8"), "ONE\ntwo\nTHREE\n");
  assert.equal(git(t.bare, "rev-parse", "main"), git(t.jun, "rev-parse", "HEAD"));
  fs.rmSync(t.dir, { recursive: true, force: true });
});

test("sync: the same line changed by two people stops with the file named; settled, sync finishes it", async () => {
  const t = team();
  fs.writeFileSync(path.join(t.ada, "level.txt"), "one\nADA\nthree\n");
  assert.equal((await sync(t.ada, as("ada@example.com"))).code, 0);
  fs.writeFileSync(path.join(t.jun, "level.txt"), "one\nJUN\nthree\n");
  const clash = await sync(t.jun, as("jun@example.com"));
  assert.equal(clash.code, 1);
  assert.match(clash.text, /changed the same parts of: level\.txt/);
  assert.match(fs.readFileSync(path.join(t.jun, "level.txt"), "utf8"), /^<{7} /m, "the file is marked for the person or their agent");
  const notYet = await sync(t.jun, as("jun@example.com"));
  assert.equal(notYet.code, 1);
  assert.match(notYet.text, /Still conflicted: level\.txt/);
  fs.writeFileSync(path.join(t.jun, "level.txt"), "one\nADA and JUN\nthree\n");
  const done = await sync(t.jun, as("jun@example.com"));
  assert.equal(done.code, 0, done.text);
  assert.match(done.text, /Finished bringing in the others' changes\.[\s\S]*Shared 2 saves\./);
  assert.equal(git(t.bare, "show", "main:level.txt"), "one\nADA and JUN\nthree");
  fs.rmSync(t.dir, { recursive: true, force: true });
});

test("save with no git name and no Tailscale login: the account on this computer at localhost, never the computer's name", async () => {
  // Found live on 2026-12-12: the saves a team shared carried the computer's name (user@Computer-Name).
  const t = team();
  fs.writeFileSync(path.join(t.ada, "notes.md"), "x");
  const r = await save(t.ada, "Notes", { login: async () => undefined });
  const me = os.userInfo().username;
  assert.equal(r.text, `Saved: Notes (1 file), as ${me}.`);
  assert.equal(git(t.ada, "log", "-1", "--format=%an <%ae>"), `${me} <${me}@localhost>`);
  assert.ok(!git(t.ada, "log", "-1", "--format=%an %ae %cn %ce").includes(os.hostname().split(".")[0]) || os.hostname().split(".")[0] === me);
  // A sync that only brings others' saves in (nothing of its own to save) merges under the same name.
  git(t.jun, "-c", "user.name=jun", "-c", "user.email=jun@example.com", "commit", "--quiet", "--allow-empty", "-m", "jun's save");
  git(t.jun, "push", "--quiet", "origin", "HEAD:main");
  const fresh = path.join(t.dir, "fresh");
  git(t.dir, "clone", "--quiet", t.bare, fresh);
  git(fresh, "-c", "user.name=x", "-c", "user.email=x@example.com", "commit", "--quiet", "--allow-empty", "-m", "local only");
  git(t.jun, "-c", "user.name=jun", "-c", "user.email=jun@example.com", "commit", "--quiet", "--allow-empty", "-m", "jun again");
  git(t.jun, "push", "--quiet", "origin", "HEAD:main");
  assert.equal((await sync(fresh, { login: async () => undefined })).code, 0);
  assert.equal(git(fresh, "log", "-1", "--format=%s|%an <%ae>"), `Brought in the others' saves|${me} <${me}@localhost>`);
  fs.rmSync(t.dir, { recursive: true, force: true });
});

test("sync's merges say what happened in ggd's words, settled or not, and history says older ones the same way", async () => {
  const t = team();
  // Different lines: a clean merge.
  fs.writeFileSync(path.join(t.ada, "level.txt"), "ONE\ntwo\nthree\n");
  assert.equal((await sync(t.ada, as("ada@example.com"))).code, 0);
  fs.writeFileSync(path.join(t.jun, "level.txt"), "one\ntwo\nTHREE\n");
  assert.equal((await sync(t.jun, as("jun@example.com"))).code, 0);
  assert.equal(git(t.jun, "log", "-1", "--format=%s"), "Brought in the others' saves");
  // The same line: settled by the person, then finished by sync.
  assert.equal((await sync(t.ada, as("ada@example.com"))).code, 0);
  fs.writeFileSync(path.join(t.ada, "level.txt"), "ONE\nADA\nTHREE\n");
  assert.equal((await sync(t.ada, as("ada@example.com"))).code, 0);
  fs.writeFileSync(path.join(t.jun, "level.txt"), "ONE\nJUN\nTHREE\n");
  assert.equal((await sync(t.jun, as("jun@example.com"))).code, 1);
  assert.equal((await sync(t.jun, { ...as("jun@example.com"), mine: ["level.txt"] })).code, 0);
  assert.equal(git(t.jun, "log", "-1", "--format=%B").trim(), "Brought in the others' saves", "no git wording, no conflict list");
  // A merge git named itself (an older ggd, or a plain git pull) reads the same in ggd history.
  git(t.jun, "-c", "user.name=jun", "-c", "user.email=jun@example.com", "commit", "--quiet", "--allow-empty", "-m", "Merge remote-tracking branch 'origin/main'");
  const h = await history(t.jun);
  assert.doesNotMatch(h, /Merge remote-tracking/);
  assert.match(h.split("\n")[0], /jun: Brought in the others' saves$/);
  fs.rmSync(t.dir, { recursive: true, force: true });
});

test("sync: a folder that shares with nothing keeps its saves; not a game folder says so", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gg-save-alone-"));
  git(dir, "init", "--quiet");
  fs.writeFileSync(path.join(dir, "a.txt"), "a");
  const r = await sync(dir, as("solo@example.com"));
  assert.equal(r.code, 0);
  assert.match(r.text, /shares with nothing/);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "gg-save-none-"));
  await assert.rejects(save(outside, "x", as("x@example.com")), /isn't a game folder/);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });
});

test("git: the copy GlassGames carries comes first, then GGD_GIT, then the PATH's", () => {
  assert.equal(gitBin({ GGD_GIT: "/opt/git" }, "/x/ggd", () => true), "/opt/git");
  assert.equal(gitBin({}, "/x/ggd", (p) => p === path.join("/x", "git", "cmd", process.platform === "win32" ? "git.exe" : "git")), path.join("/x", "git", "cmd", process.platform === "win32" ? "git.exe" : "git"));
  assert.equal(gitBin({}, "/x/ggd", () => false), "git");
});

test("gh: GH_BIN first, then the copy GlassGames carries (the Windows installer's gh\\bin), then the PATH's", () => {
  const exe = process.platform === "win32" ? "gh.exe" : "gh";
  assert.equal(ghBin({ GH_BIN: "/opt/gh" }, "/x/ggd", () => true), "/opt/gh");
  assert.equal(ghBin({}, "/x/ggd", (p) => p === path.join("/x", "gh", "bin", exe)), path.join("/x", "gh", "bin", exe));
  assert.equal(ghBin({}, "/x/ggd", () => false), "gh");
});

test("save leaves out what looks like a secret, and says so", async () => {
  const t = team();
  fs.writeFileSync(path.join(t.ada, ".env"), "TOKEN=x");
  fs.writeFileSync(path.join(t.ada, "deploy.pem"), "key");
  fs.writeFileSync(path.join(t.ada, "clé.key"), "key");
  fs.writeFileSync(path.join(t.ada, "boss.txt"), "boss");
  const r = await save(t.ada, "Boss", as("ada@example.com"));
  assert.match(r.text, /^Saved: Boss \(1 file\), as ada\. Left out \.env, clé\.key, deploy\.pem: they look like a secret/);
  assert.equal(git(t.ada, "ls-files"), "boss.txt\nlevel.txt");
  fs.rmSync(t.dir, { recursive: true, force: true });
});

test("sync: art changed on both sides (nothing to merge line by line) waits for a side; --theirs keeps theirs", async () => {
  const t = team();
  const art = (who: string) => Buffer.concat([Buffer.from([0, 1, 2, 3]), Buffer.from(who)]);
  fs.writeFileSync(path.join(t.ada, "hero.png"), art("base"));
  assert.equal((await sync(t.ada, as("ada@example.com"))).code, 0);
  assert.equal((await sync(t.jun, as("jun@example.com"))).code, 0);
  fs.writeFileSync(path.join(t.ada, "hero.png"), art("ada"));
  assert.equal((await sync(t.ada, as("ada@example.com"))).code, 0);
  fs.writeFileSync(path.join(t.jun, "hero.png"), art("jun"));
  const clash = await sync(t.jun, as("jun@example.com"));
  assert.equal(clash.code, 1);
  assert.match(clash.text, /hero\.png/);
  const waits = await sync(t.jun, as("jun@example.com"));
  assert.equal(waits.code, 1, "not settled silently");
  assert.match(waits.text, /nothing to merge line by line: hero\.png\. Keep yours with ggd sync --mine FILE/);
  // Names only, never patterns: "*" isn't a conflicted file, and neither is level.txt.
  for (const bad of ["*", "level.txt", ":/"]) {
    const r = await sync(t.jun, { ...as("jun@example.com"), theirs: [bad] });
    assert.equal(r.code, 1);
    assert.match(r.text, /isn't one of the conflicted files: hero\.png/);
  }
  const done = await sync(t.jun, { ...as("jun@example.com"), theirs: ["hero.png"] });
  assert.equal(done.code, 0, done.text);
  assert.deepEqual(fs.readFileSync(path.join(t.jun, "hero.png")), art("ada"));
  assert.equal(git(t.bare, "rev-parse", "main"), git(t.jun, "rev-parse", "HEAD"));
  fs.rmSync(t.dir, { recursive: true, force: true });
});

test("sync: a file one side deleted and the other changed waits too; --mine keeps this person's change", async () => {
  const t = team();
  fs.rmSync(path.join(t.ada, "level.txt"));
  assert.equal((await sync(t.ada, as("ada@example.com"))).code, 0);
  fs.writeFileSync(path.join(t.jun, "level.txt"), "one\ntwo\nthree\nfour\n");
  assert.equal((await sync(t.jun, as("jun@example.com"))).code, 1);
  const waits = await sync(t.jun, as("jun@example.com"));
  assert.equal(waits.code, 1);
  const done = await sync(t.jun, { ...as("jun@example.com"), mine: ["level.txt"] });
  assert.equal(done.code, 0, done.text);
  assert.equal(git(t.bare, "show", "main:level.txt"), "one\ntwo\nthree\nfour");
  fs.rmSync(t.dir, { recursive: true, force: true });
});
