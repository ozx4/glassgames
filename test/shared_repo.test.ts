// The shared repo of a game without GitHub (src/shared_repo.ts, src/shared_hook.ts, the bridge's /shared/push and the
// studio's door), with real git: a co-dev's push reaches the host's bare repo through the bridge, forward only.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import { createBridge } from "../src/bridge.ts";
import type { Person } from "../src/identity.ts";
import { applyPush, isBranch, makeShared, oneAtATime, parseUpdates, sweepIncoming, syncServed, watchShared } from "../src/shared_repo.ts";
import { GIT_ENV, gitRefusal, gitRequest } from "../src/studio/session.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "gg-shared-"));
const git = (cwd: string, ...args: string[]) => {
  const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "init.defaultBranch=main", ...args], { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};
const commit = (dir: string, file: string, text: string) => {
  fs.writeFileSync(path.join(dir, file), text);
  git(dir, "add", file);
  git(dir, "commit", "--quiet", "-m", `${file}: ${text.trim()}`);
  return git(dir, "rev-parse", "HEAD");
};
/** A thin pack of `tip`, less `not`, as the hook sends it. */
const packOf = (dir: string, tip: string, ...not: string[]) =>
  Readable.from([spawnSync("git", ["pack-objects", "--stdout", "--revs", "--thin", "-q"], { cwd: dir, input: [tip, ...not.map((n) => `^${n}`)].join("\n") + "\n" }).stdout]);

/** A host's working folder with one commit, its shared repo beside it, and a co-dev's clone of that. */
async function world() {
  const dir = tmp();
  const work = path.join(dir, "GlassGames", "workspace-1a2b3c4d");
  fs.mkdirSync(work, { recursive: true });
  git(work, "init", "--quiet");
  const first = commit(work, "README.md", "one\n");
  const { bare, remote } = await makeShared(work, `${work}.git`);
  const codev = path.join(dir, "codev");
  git(dir, "clone", "--quiet", bare, codev);
  return { dir, work, bare, remote, codev, first };
}

test("updates: branches only, full names, no deletes, none twice, a bounded list", () => {
  const sha = "a".repeat(40);
  assert.deepEqual(parseUpdates([{ ref: "refs/heads/main", old: "0".repeat(40), new: sha }]), [{ ref: "refs/heads/main", old: "0".repeat(40), new: sha }]);
  for (const ref of ["refs/tags/v1", "refs/heads/../x", "refs/heads/a..b", "refs/heads/x.lock", "refs/heads/", "refs/heads/.hidden", "refs/heads/a//b", "HEAD", "refs/heads/a@{1}", "refs/notes/x"]) assert.ok(!isBranch(ref), ref);
  assert.throws(() => parseUpdates([{ ref: "refs/heads/main", old: sha, new: "0".repeat(40) }]), /aren't deleted/);
  assert.throws(() => parseUpdates([{ ref: "refs/heads/main", old: "x", new: sha }]), /not a commit name/);
  assert.throws(() => parseUpdates([{ ref: "refs/heads/m", old: sha, new: sha }, { ref: "refs/heads/m", old: sha, new: sha }]), /twice/);
  assert.throws(() => parseUpdates(Array.from({ length: 21 }, (_, i) => ({ ref: `refs/heads/b${i}`, old: sha, new: sha }))), /at most 20/);
  assert.throws(() => parseUpdates([]), /no branch/);
});

test("the shared repo: made once beside the folder, refusing deletes and backward moves, the folder's origin", async () => {
  const w = await world();
  assert.equal(w.remote, "origin");
  assert.equal(git(w.bare, "config", "receive.denyNonFastForwards"), "true");
  assert.equal(git(w.bare, "config", "receive.denyDeletes"), "true");
  assert.equal(git(w.work, "config", "glassgames.remote"), "origin");
  assert.equal(git(w.work, "rev-parse", "--abbrev-ref", "@{upstream}"), "origin/main");
  assert.deepEqual(await makeShared(w.work, w.bare), { bare: w.bare, remote: "origin" }, "a second run changes nothing");
  // A folder that has an origin of its own keeps it: the shared repo is "studio" there.
  const other = path.join(w.dir, "mine");
  fs.mkdirSync(other);
  git(other, "init", "--quiet");
  commit(other, "a.txt", "a\n");
  git(other, "remote", "add", "origin", "https://example.com/elsewhere.git");
  assert.equal((await makeShared(other, `${other}.git`)).remote, "studio");
  fs.rmSync(w.dir, { recursive: true, force: true });
});

test("a push is applied forward only, from the commit the pusher saw, all branches or none", async () => {
  const w = await world();
  const second = commit(w.codev, "a.txt", "two\n");
  assert.deepEqual(await applyPush(w.bare, [{ ref: "refs/heads/main", old: w.first, new: second }], packOf(w.codev, second, w.first)), ["main"]);
  assert.equal(git(w.bare, "rev-parse", "main"), second);
  // A new branch at a commit the host has already: an empty pack is fine.
  assert.deepEqual(await applyPush(w.bare, [{ ref: "refs/heads/art", old: "0".repeat(40), new: second }], packOf(w.codev, second, second)), ["art"]);
  // Backward (the push would drop a shared commit): refused, and main stays.
  git(w.codev, "reset", "--quiet", "--hard", w.first);
  const side = commit(w.codev, "b.txt", "side\n");
  await assert.rejects(applyPush(w.bare, [{ ref: "refs/heads/main", old: second, new: side }], packOf(w.codev, side, w.first)), /would lose shared changes/);
  assert.equal(git(w.bare, "rev-parse", "main"), second);
  // From a commit that isn't where the branch is now (someone shared first): refused as a whole.
  git(w.codev, "reset", "--quiet", "--hard", second);
  const third = commit(w.codev, "c.txt", "three\n");
  await assert.rejects(
    applyPush(w.bare, [{ ref: "refs/heads/art", old: second, new: third }, { ref: "refs/heads/main", old: w.first, new: third }], packOf(w.codev, third, w.first)),
    /someone shared changes first/,
  );
  assert.equal(git(w.bare, "rev-parse", "art"), second, "neither branch moved");
  // A pack that doesn't carry the commit it names.
  await assert.rejects(applyPush(w.bare, [{ ref: "refs/heads/main", old: second, new: "b".repeat(40) }], packOf(w.codev, second, second)), /didn't carry that commit/);
  fs.rmSync(w.dir, { recursive: true, force: true });
});

test("the served copy: a read-only mirror that follows the shared repo, branches and HEAD", async () => {
  const w = await world();
  const served = path.join(w.dir, "mirror", "workspace-1a2b3c4d.git");
  await syncServed(w.bare, served);
  assert.equal(git(served, "rev-parse", "main"), w.first);
  const next = commit(w.work, "x.txt", "x\n");
  git(w.work, "push", "--quiet", "origin", "main");
  await syncServed(w.bare, served);
  assert.equal(git(served, "rev-parse", "main"), next);
  assert.equal(git(served, "symbolic-ref", "HEAD"), "refs/heads/main");
  fs.rmSync(w.dir, { recursive: true, force: true });
});

test("end to end: a co-dev's git push goes through the studio's hook and the bridge into the host's shared repo", { timeout: 60_000 }, async () => {
  const w = await world();
  // The studio's side: the served copy, a scratch repo made from it (as the door makes one), the hook folder.
  const served = path.join(w.dir, "mirror", "workspace-1a2b3c4d.git");
  await syncServed(w.bare, served);
  const scratch = path.join(w.dir, "scratch.git");
  git(w.dir, "clone", "--quiet", "--bare", "--shared", served, scratch);
  const hooks = path.join(w.dir, "hooks");
  fs.mkdirSync(hooks);
  fs.writeFileSync(path.join(hooks, "pre-receive"), `#!/bin/sh\nexec "${process.execPath}" "${path.join(ROOT, "src", "shared_hook.ts")}"\n`, { mode: 0o755 });
  // The host's side: the bridge, with the shared repo, a token, and who may push.
  const token = "t".repeat(40);
  let after = 0;
  const server = createBridge({ refs: ["repo:w"], token, work: () => ({}) as never, shared: { bare: w.bare, mayPush: (p) => p === "dev@example.com", after: async () => void after++ } });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  const tokenFile = path.join(w.dir, "token");
  fs.writeFileSync(tokenFile, token, { mode: 0o600 });
  const hub = path.join(w.dir, "hub.json");
  fs.writeFileSync(hub, JSON.stringify({ sources: [], shared: { bridge: `http://127.0.0.1:${port}`, tokenFile, repo: "workspace-1a2b3c4d" } }));
  // (The door passes these to git receive-pack itself; a local push would drop -c settings, so here they're the scratch repo's own.)
  git(scratch, "config", "core.hooksPath", hooks);
  git(scratch, "config", "receive.denyDeletes", "true");
  git(scratch, "config", "receive.denyNonFastForwards", "true");
  // Not spawnSync: the bridge answering the hook runs in this process, so the push must not block it.
  const push = (person: string) =>
    new Promise<{ status: number | null; stderr: string }>((resolve) => {
      const p = spawn("git", ["push", scratch, "HEAD:refs/heads/main"], { cwd: w.codev, env: { ...process.env, GLASSGAMES_CONFIG: hub, STUDIO_PERSON: person } });
      let stderr = "";
      p.stderr.on("data", (b: Buffer) => void (stderr += b.toString("utf8")));
      p.on("close", (status) => resolve({ status, stderr }));
    });
  try {
    const mine = commit(w.codev, "level.txt", "level one\n");
    const ok = await push("dev@example.com");
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stderr, /Shared with the studio: main/);
    assert.equal(git(w.bare, "rev-parse", "main"), mine, "the host's shared repo has it");
    assert.equal(after, 1, "the studio's copies are refreshed at once");
    // A viewer's push: the bridge refuses it, so git refuses it, and the host's repo stays.
    const theirs = commit(w.codev, "level.txt", "level two\n");
    const viewer = await push("viewer@example.com");
    assert.notEqual(viewer.status, 0);
    assert.match(viewer.stderr, /a viewer can fetch the game but not share changes/);
    assert.equal(git(w.bare, "rev-parse", "main"), mine);
    assert.notEqual(git(w.bare, "rev-parse", "main"), theirs);
  } finally {
    server.close();
    fs.rmSync(w.dir, { recursive: true, force: true });
  }
});

test("the door: exactly git's fetch and push of a plain NAME.git, under dash and the system sh", () => {
  const script = fs.readFileSync(path.join(ROOT, "bin", "studio-shell"), "utf8").replace(/\/usr\/local\/bin\/node \/app\/src\/studio\/session\.ts/, "/usr/bin/env");
  const dir = tmp();
  const shell = path.join(dir, "studio-shell");
  fs.writeFileSync(shell, script, { mode: 0o755 });
  const shells = ["/bin/sh", ...["/usr/bin/dash", "/bin/dash", "/opt/homebrew/bin/dash"].filter((s) => fs.existsSync(s))];
  const seen = (sh: string, cmd: string) => {
    const out = spawnSync(sh, [shell, "-c", cmd], { encoding: "utf8" }).stdout;
    const v = (k: string) => /^(.*)$/m.exec(out.split("\n").find((l) => l.startsWith(`${k}=`))?.slice(k.length + 1) ?? "")![1];
    return { git: v("STUDIO_GIT"), repo: v("STUDIO_REPO"), view: v("STUDIO_VIEW") };
  };
  for (const sh of shells) {
    assert.deepEqual(seen(sh, "git-upload-pack 'workspace-1a2b3c4d.git'"), { git: "upload", repo: "workspace-1a2b3c4d.git", view: "" }, sh);
    assert.deepEqual(seen(sh, "git-receive-pack '/workspace-1a2b3c4d.git'"), { git: "receive", repo: "workspace-1a2b3c4d.git", view: "" }, sh);
    for (const bad of ["git-upload-pack '../etc.git'", "git-upload-pack '.hidden.git'", "git-upload-pack 'a b.git'", "git-upload-pack 'x.git'; rm -rf /", "git-upload-pack 'notgit'", "git-receive-pack '/x/y.git'"]) {
      const s = seen(sh, bad);
      assert.ok(s.repo === "" && (s.git === "refused" || s.git === ""), `${sh}: ${bad} -> ${JSON.stringify(s)}`);
    }
    assert.deepEqual(seen(sh, "pane tasks"), { git: "", repo: "", view: "tasks" }, sh);
    assert.deepEqual(seen(sh, "git-upload-archive 'x.git'"), { git: "", repo: "", view: "" }, `${sh}: anything else opens the studio`);
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

test("the session: only the studio's own shared repo, and pushes only for a dev or the owner", () => {
  const dev: Person = { login: "d@example.com", name: "D", role: "dev" } as Person;
  const viewer: Person = { login: "v@example.com", name: "V", role: "viewer" } as Person;
  assert.equal(gitRequest({}), undefined);
  assert.deepEqual(gitRequest({ STUDIO_GIT: "upload", STUDIO_REPO: "w.git" }), { kind: "upload", repo: "w.git" });
  assert.deepEqual(gitRequest({ STUDIO_GIT: "upload", STUDIO_REPO: "../w.git" }), { kind: "refused", repo: "" });
  assert.deepEqual(gitRequest({ STUDIO_GIT: "shell", STUDIO_REPO: "w.git" }), { kind: "refused", repo: "" });
  assert.equal(gitRefusal({ kind: "upload", repo: "w.git" }, viewer, "w"), undefined, "a viewer fetches");
  assert.match(gitRefusal({ kind: "receive", repo: "w.git" }, viewer, "w")!, /viewer can fetch/);
  assert.equal(gitRefusal({ kind: "receive", repo: "w.git" }, dev, "w"), undefined);
  assert.match(gitRefusal({ kind: "upload", repo: "other.git" }, dev, "w")!, /shares one repo: w\.git/);
  assert.match(gitRefusal({ kind: "upload", repo: "w.git" }, dev, undefined)!, /shares no repo/);
});

test("the door's git reads no global or home config: HOME isn't /tmp, where a build could plant a .gitconfig", () => {
  const env = GIT_ENV({ login: "d@example.com", name: "D", role: "dev" } as Person);
  assert.ok(!env.HOME.startsWith("/tmp") && !fs.existsSync(env.HOME), env.HOME);
  assert.equal(env.GIT_CONFIG_GLOBAL, "/dev/null");
  assert.equal(env.GIT_CONFIG_NOSYSTEM, "1");
  assert.ok(!env.XDG_CONFIG_HOME.startsWith("/tmp"));
});

test("a refused push leaves nothing in the shared repo (its pack waits in a quarantine that is removed)", async () => {
  const w = await world();
  const second = commit(w.codev, "a.txt", "two\n");
  await applyPush(w.bare, [{ ref: "refs/heads/main", old: w.first, new: second }], packOf(w.codev, second, w.first));
  const packs = () => fs.readdirSync(path.join(w.bare, "objects", "pack")).sort();
  const before = packs();
  git(w.codev, "reset", "--quiet", "--hard", w.first);
  const big = commit(w.codev, "art.bin", "x".repeat(200_000));
  await assert.rejects(applyPush(w.bare, [{ ref: "refs/heads/main", old: second, new: big }], packOf(w.codev, big, w.first)), /would lose shared changes/);
  assert.deepEqual(packs(), before, "no pack left behind");
  assert.deepEqual(fs.readdirSync(path.join(w.bare, "objects")).filter((f) => f.startsWith("incoming-")), []);
  fs.rmSync(w.dir, { recursive: true, force: true });
});

test("two folders with the same name get two shared repos; a folder already shared keeps its own", async () => {
  const w = await world();
  const twin = path.join(w.dir, "elsewhere", "workspace-1a2b3c4d");
  fs.mkdirSync(twin, { recursive: true });
  git(twin, "init", "--quiet");
  commit(twin, "other.txt", "other\n");
  const made = await makeShared(twin, w.bare);
  assert.equal(made.bare, w.bare.replace(/\.git$/, "-2.git"));
  assert.deepEqual(await makeShared(twin, w.bare), made, "run again: the same one");
  assert.deepEqual(await makeShared(w.work, w.bare), { bare: w.bare, remote: "origin" });
  fs.rmSync(w.dir, { recursive: true, force: true });
});

test("a first run cut short is picked up, not doubled; a stopped bridge's quarantine is swept", async () => {
  const w = await world();
  git(w.work, "config", "--unset", "glassgames.remote");
  assert.deepEqual(await makeShared(w.work, w.bare), { bare: w.bare, remote: "origin" }, "the remote already pointing at it");
  const stale = path.join(w.bare, "objects", "incoming-x");
  fs.mkdirSync(path.join(stale, "pack"), { recursive: true });
  const fresh = path.join(w.bare, "objects", "incoming-y");
  fs.mkdirSync(fresh);
  const old = new Date(Date.now() - 2 * 3_600_000);
  fs.utimesSync(stale, old, old);
  assert.deepEqual(sweepIncoming(w.bare), ["incoming-x"]);
  assert.ok(fs.existsSync(fresh), "a quarantine in use stays");
  fs.rmSync(w.dir, { recursive: true, force: true });
});

test("the host's own push into the shared repo refreshes the studio's copy at once, not at the bridge's next minute", async () => {
  // Found live on 2026-12-12: the host saved and synced, and a co-dev's sync right after said everything was shared,
  // without the host's save, until the minute's refresh.
  const w = await world();
  const served = path.join(w.dir, "mirror", "workspace-1a2b3c4d.git");
  await syncServed(w.bare, served);
  const sync = oneAtATime(() => syncServed(w.bare, served));
  let changes = 0;
  const stop = watchShared(w.bare, () => (changes++, void sync().catch(() => undefined)), 50);
  try {
    const tip = commit(w.work, "README.md", "two\n");
    // What the host's ggd sync does: push straight into the bare repo, past the studio.
    git(w.work, "push", "--quiet", w.remote, "HEAD:main");
    const until = Date.now() + 8000;
    while (git(served, "rev-parse", "refs/heads/main") !== tip) {
      if (Date.now() > until) assert.fail("the studio's copy never got the host's save");
      await new Promise((r) => setTimeout(r, 50));
    }
    // The repo's own folder is watched too: packing the refs (git gc does it) is seen through packed-refs, and the
    // refresh it causes finds the same tip.
    const before = changes;
    git(w.bare, "pack-refs", "--all");
    const until2 = Date.now() + 8000;
    while (changes === before) {
      if (Date.now() > until2) assert.fail("packing the refs went unseen");
      await new Promise((r) => setTimeout(r, 50));
    }
    await sync();
    assert.equal(git(served, "rev-parse", "refs/heads/main"), tip);
  } finally {
    stop();
    fs.rmSync(w.dir, { recursive: true, force: true });
  }
});

test("one sync at a time: calls during a run share one more run, which starts after they asked; a failed run doesn't stop it", async () => {
  let runs = 0;
  let running = 0;
  let most = 0;
  const gates: (() => void)[] = [];
  const run = oneAtATime(async () => {
    runs++;
    most = Math.max(most, ++running);
    await new Promise<void>((r) => gates.push(r));
    running--;
  });
  const a = run();
  const b = run();
  const c = run();
  assert.equal(runs, 1);
  gates.shift()!();
  await a;
  await new Promise((r) => setImmediate(r));
  assert.equal(runs, 2, "b and c share one run after a");
  gates.shift()!();
  await Promise.all([b, c]);
  assert.equal(runs, 2);
  assert.equal(most, 1);

  let failOnce = true;
  let after = 0;
  const flaky = oneAtATime(async () => {
    await new Promise((r) => setImmediate(r));
    if (failOnce) {
      failOnce = false;
      throw new Error("fetch failed");
    }
    after++;
  });
  const first = flaky();
  const second = flaky();
  await assert.rejects(first, /fetch failed/);
  await second;
  assert.equal(after, 1);
});
