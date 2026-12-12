// The shared studio's runner: requests are checked before anything runs, and the studio's programs go through it.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { checkRequest, createRunner } from "../src/runner.ts";
import { loginName } from "../src/project/provider.ts";

test("a request runs only in an allowed folder, with every argument a plain string, its caps clamped", () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "hub-allow-")));
  fs.mkdirSync(path.join(root, "src"));
  const ok = checkRequest({ cmd: ["git", "status"], cwd: path.join(root, "src"), timeoutMs: 10 ** 9, maxBytes: 10 ** 12 }, [root]);
  assert.equal(ok.timeoutMs, 600_000);
  assert.equal(ok.maxBytes, 64 << 20, "text answers are held in memory: 64 MiB at most");
  assert.throws(() => checkRequest({ cmd: ["sh"], cwd: "/etc" }, [root]), /bad request/);
  assert.throws(() => checkRequest({ cmd: ["sh"], cwd: path.join(root, "..") }, [root]), /bad request/);
  fs.symlinkSync("/etc", path.join(root, "out"));
  assert.throws(() => checkRequest({ cmd: ["sh"], cwd: path.join(root, "out") }, [root]), /bad request/, "a link out of the root is followed and refused");
  assert.throws(() => checkRequest({ cmd: [], cwd: root }, [root]), /bad request/);
  assert.throws(() => checkRequest({ cmd: ["a\0b"], cwd: root }, [root]), /bad request/);
  assert.throws(() => checkRequest({ cmd: "sh -c x", cwd: root }, [root]), /bad request/);
  fs.rmSync(root, { recursive: true, force: true });
});

test("the studio's programs go through the runner's socket when it's set, and its answers come back", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-runner-"));
  const sock = path.join(dir, "r.sock");
  // A runner as this user (no switch), to check the protocol end to end.
  const uid = process.getuid!();
  const gid = process.getgid!();
  const server = createRunner({ as: { uid, gid }, allow: [fs.realpathSync(dir)] });
  await new Promise<void>((r) => server.listen(sock, r));
  try {
    // Asynchronously: the runner answers from this same process.
    const out = await new Promise<string>((resolve, reject) => execFile(process.execPath, ["-e", `import("${path.resolve(import.meta.dirname, "../src/run.ts")}").then(m => m.runCapped(["/bin/echo","hi"], ${JSON.stringify(dir)}, {timeoutMs: 5000, maxBytes: 1000})).then(o => process.stdout.write(o), e => process.stdout.write("ERR " + e.message + " " + e.detail))`], { env: { ...process.env, HUB_RUNNER: sock }, encoding: "utf8", timeout: 20_000 }, (err, stdout) => (err ? reject(err) : resolve(stdout))));
    // setpriv exists only on Linux: on a Mac the runner says the command couldn't start, through the socket.
    assert.ok(out === "hi\n" || /could not start/.test(out), out);
    const refused = await new Promise<string>((resolve) => {
      const c = net.connect(sock, () => c.end(`${JSON.stringify({ cmd: ["/bin/echo"], cwd: "/etc" })}\n`));
      let b = "";
      c.on("data", (d) => (b += d));
      c.on("close", () => resolve(b));
    });
    assert.match(refused, /not under an allowed folder/);
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("different logins are different holders in GlassWitness", () => {
  assert.notEqual(loginName("a+b@x"), loginName("ab@x"));
  assert.notEqual(loginName("a b"), loginName("a-b"));
  assert.notEqual(loginName(`${"x".repeat(80)}1`), loginName(`${"x".repeat(80)}2`));
  assert.ok(loginName("x".repeat(500)).length <= 60);
  assert.equal(loginName("jordan@github"), "jordan@github");
});

test("the container fails closed without its firewall, and the mirror is mounted read-only", () => {
  const entry = fs.readFileSync(path.join(import.meta.dirname, "../docker/entrypoint.sh"), "utf8");
  assert.match(entry, /not starting without the firewall[^\n]*\n\s*exit 1/);
  assert.match(entry, /--uid-owner "\$STUDIO" -j ACCEPT/);
  assert.match(entry, /ip6tables/);
  assert.match(entry, /install -o studio -g studio -m 400 \/root\/secrets\/bridge-token/);
  assert.ok(!/\/data\/(src|runner|tailscale)/.test(entry), "root makes nothing under the studio user's /data");
  assert.match(entry, /awk '\/\^nameserver\//, "names only from the container's own resolvers");
  const compose = fs.readFileSync(path.join(import.meta.dirname, "../docker-compose.yml"), "utf8");
  assert.match(compose, /\$\{HUB_MIRROR:-\.\.\/hub-mirror\}:\/mirror:ro/);
  assert.match(compose, /:\/root\/secrets\/bridge-token:ro/);
  assert.ok(!/^secrets:/m.test(compose), "no Docker secrets: they'd sit in /run/secrets with the Mac file's permissions");
});

test("a checkout that isn't the builder's own folder (a link to elsewhere, say) is refused before anything runs", async () => {
  const { syncCheckout } = await import("../src/runner.ts");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-sync-"));
  fs.symlinkSync("/etc", path.join(dir, "example-game"));
  await assert.rejects(syncCheckout("/mirror/example-game", path.join(dir, "example-game"), { uid: process.getuid!(), gid: process.getgid!() }), /isn't the builder's own folder/);
  fs.mkdirSync(path.join(dir, "other"));
  await assert.rejects(syncCheckout("/mirror/x", path.join(dir, "other"), { uid: 12345, gid: 12345 }), /isn't the builder's own folder/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("the runner holds at most 64 MiB of an answer, and the drop takes every privilege", async () => {
  const { checkRequest } = await import("../src/runner.ts");
  const { dropTo } = await import("../src/run.ts");
  const root = fs.realpathSync(os.tmpdir());
  assert.equal(checkRequest({ cmd: ["x"], cwd: root, maxBytes: 1 << 30 }, [root]).maxBytes, 64 << 20);
  assert.equal(checkRequest({ cmd: ["x"], cwd: root, maxBytes: 1 << 30, mode: "hash" }, [root]).maxBytes, 512 << 20);
  for (const f of ["--no-new-privs", "--bounding-set=-all", "--inh-caps=-all", "--clear-groups"]) assert.ok(dropTo({ uid: 1, gid: 1 }).includes(f), f);
});

test("a command that leaves a daemon holding its output finishes, and the hub survives its late output", async () => {
  const { runCapped } = await import("../src/run.ts");
  let uncaught: unknown;
  const on = (e: unknown) => (uncaught = e);
  process.on("uncaughtException", on);
  try {
    const t0 = Date.now();
    const hash = await runCapped(["/bin/sh", "-c", "(sleep 4 >/dev/null 2>&1 & sleep 4) & echo hi"], os.tmpdir(), { timeoutMs: 20_000, maxBytes: 1000, mode: "hash" });
    assert.match(hash, /^[0-9a-f]{64}$/);
    assert.ok(Date.now() - t0 < 4000, "finished once the command itself exited");
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(uncaught, undefined);
  } finally {
    process.off("uncaughtException", on);
  }
});
