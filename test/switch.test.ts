import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { CHILD_ENV, requestSwitch, rewriteGameArgs, runSupervised, stripSupervision, superviseStudio, SWITCH_ENV, SWITCH_EXIT, takeSupervision, type Child } from "../src/studio/switch.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** A fake process for the signals, so a unit test can send one. */
const signals = () => {
  const e = new EventEmitter();
  return { on: e.on.bind(e), off: e.off.bind(e), send: (s: string) => e.emit(s) } as never as NonNullable<Parameters<typeof superviseStudio>[1]["process"]> & { send: (s: string) => void };
};
/** A child that finishes at once with a code (and whatever the test did with its environment first). */
const finished = (code: number, before?: () => void): Child => ((before?.(), { kill: () => undefined, done: Promise.resolve(code) }));

test("a switch replaces the old game's --game, --open and --mode, and keeps the rest", () => {
  assert.deepEqual(rewriteGameArgs(["--config", "/h.json", "--game", "a", "--mode", "claims", "--open", "x/y", "--no-watch"], "b"), ["--config", "/h.json", "--no-watch", "--game", "b"]);
  assert.deepEqual(rewriteGameArgs(["--game=a"], "b"), ["--game", "b"]);
});

test("switching five times runs one studio at a time under one supervisor, and each one has exited before the next starts", async () => {
  const games = ["b", "c", "a", "b", "c"];
  const seen: string[][] = [];
  let live = 0;
  let deepest = 0;
  let n = 0;
  const code = await superviseStudio(["--game", "a"], {
    process: signals(),
    run: (args, env) => {
      live++;
      deepest = Math.max(deepest, live);
      seen.push(args);
      return {
        kill: () => undefined,
        done: (async () => {
          await sleep(1);
          assert.equal(env[CHILD_ENV], "1");
          const asked = games[n++];
          let out = 0;
          if (asked) {
            assert.equal(requestSwitch(asked, { file: env[SWITCH_ENV] }), true);
            out = SWITCH_EXIT;
          }
          live--;
          return out;
        })(),
      };
    },
  });
  assert.equal(code, 0);
  assert.equal(seen.length, 6, "one studio for each game shown");
  assert.equal(deepest, 1, "never two at once");
  assert.deepEqual(seen.map((a) => a.at(-1)), ["a", "b", "c", "a", "b", "c"]);
});

test("a studio that ends for another reason ends the supervisor with its code; an unsupervised studio can't ask to switch", async () => {
  const p = signals();
  assert.equal(await superviseStudio([], { process: p, run: () => finished(3) }), 3);
  assert.equal(await superviseStudio([], { process: p, run: () => finished(SWITCH_EXIT) }), SWITCH_EXIT, "asked to switch but named no game");
  assert.equal(await superviseStudio([], { process: p, run: (_a, env) => finished(SWITCH_EXIT, () => fs.writeFileSync(env[SWITCH_ENV], "Bad Id\n")) }), 1, "a bad game id is refused");
  assert.equal(requestSwitch("b", undefined), false);
});

test("a signal that lands as a switch is asked for is not followed by a new studio; one that lands after the relaunch kills it", async () => {
  // Hangup arrives while the child (which asked for a switch) is exiting 75: nothing starts after it.
  const p = signals();
  let started = 0;
  const code = await superviseStudio(["--game", "a"], {
    process: p,
    run: (_a, env) => (started++, { kill: () => undefined, done: sleep(5).then(() => (fs.writeFileSync(env[SWITCH_ENV], "b\n"), p.send("SIGHUP"), SWITCH_EXIT)) }),
  });
  assert.equal(started, 1);
  assert.equal(code, 128 + 1);
  // A terminate that arrives right after a relaunch: the new child is told, and nothing follows it.
  const q = signals();
  const killed: string[] = [];
  let runs = 0;
  const done2 = superviseStudio(["--game", "a"], {
    process: q,
    run: (_a, env) => {
      runs++;
      if (runs === 1) return { kill: () => undefined, done: sleep(1).then(() => (fs.writeFileSync(env[SWITCH_ENV], "b\n"), SWITCH_EXIT)) };
      let end: (n: number) => void = () => undefined;
      const done = new Promise<number>((r) => (end = r));
      queueMicrotask(() => q.send("SIGTERM"));
      return { kill: (s) => (killed.push(s), end(0)), done };
    },
  });
  assert.equal(await done2, 128 + 15);
  assert.equal(runs, 2);
  assert.deepEqual(killed, ["SIGTERM"], "the child started after the signal was told at once");
});

test("a child that won't leave after a signal is killed outright", async () => {
  const p = signals();
  const killed: string[] = [];
  let end: (n: number) => void = () => undefined;
  const run = superviseStudio([], { process: p, graceMs: 20, run: () => ({ kill: (s) => (killed.push(s), s === "SIGKILL" && end(137)), done: new Promise<number>((r) => (end = r)) }) });
  await sleep(5);
  p.send("SIGINT");
  assert.equal(await run, 128 + 2);
  assert.deepEqual(killed, ["SIGINT", "SIGKILL"]);
});

// ---------- real processes ----------

/** A supervisor in its own process, over a child script; returns what to signal and what happened. */
function rig(childBody: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gg-switch-"));
  const log = path.join(dir, "log");
  const child = path.join(dir, "child.js");
  const sup = path.join(dir, "sup.ts");
  fs.writeFileSync(child, `const fs = require("node:fs"); const args = process.argv.slice(2); const game = args[args.indexOf("--game") + 1];
    fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ pid: process.pid, ppid: process.ppid, game }) + "\\n");
    const started = () => fs.readFileSync(${JSON.stringify(log)}, "utf8").trim().split("\\n").length;
    ${childBody}`);
  fs.writeFileSync(sup, `import { spawn } from "node:child_process";
    import { runSupervised } from ${JSON.stringify(path.resolve("src/studio/switch.ts"))};
    const code = await runSupervised(["--game", "a"], { packaged: false, execPath: process.execPath, appPath: ${JSON.stringify(child)}, graceMs: 2000 });
    process.exit(code);`);
  const rows = () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as { pid: number; ppid: number; game: string }) : []);
  const start = () => {
    const p = spawn(process.execPath, [sup], { stdio: "ignore" });
    const exited = new Promise<{ code: number | null; signal: string | null }>((r) => p.on("exit", (code, signal) => r({ code, signal })));
    return { p, exited };
  };
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  return { dir, rows, start, alive, done: () => fs.rmSync(dir, { recursive: true, force: true }) };
}
const until = async (f: () => boolean, ms = 8000) => { const t = Date.now(); while (!f() && Date.now() - t < ms) await sleep(20); assert.ok(f(), "timed out"); };

test("real processes: five switches leave one child at a time, all started by the one supervisor", async () => {
  const r = rig(`const next = ["b", "c", "a", "b", "c"][started() - 1];
    if (next) { fs.writeFileSync(process.env.GG_SWITCH_FILE, next + "\\n"); process.exit(75); } process.exit(0);`);
  const { p, exited } = r.start();
  const end = await exited;
  assert.equal(end.code, 0);
  const rows = r.rows();
  assert.equal(rows.length, 6);
  assert.ok(rows.every((x) => x.ppid === p.pid), "every studio is a child of the one supervisor: the chain never gets deeper");
  assert.equal(new Set(rows.map((x) => x.pid)).size, 6, "each switch is a new process, so the old one's watchers and timers are gone with it");
  assert.deepEqual(rows.map((x) => x.game), ["a", "b", "c", "a", "b", "c"]);
  r.done();
});

for (const sig of ["SIGHUP", "SIGINT", "SIGTERM"] as const) {
  test(`real processes: ${sig} to the supervisor ends it and its studio, and nothing is started again`, async () => {
    // Like the studio: leaves on a hangup, an interrupt or a terminate.
    const r = rig(`for (const s of ["SIGHUP", "SIGINT", "SIGTERM"]) process.on(s, () => process.exit(0)); setInterval(() => {}, 1000);`);
    const { p, exited } = r.start();
    await until(() => r.rows().length === 1);
    process.kill(p.pid!, sig);
    const end = await exited;
    assert.equal(end.code, 128 + ({ SIGHUP: 1, SIGINT: 2, SIGTERM: 15 })[sig], "the supervisor went, by its own exit");
    assert.equal(r.rows().length, 1, "no studio was started after the signal");
    await until(() => !r.alive(r.rows()[0].pid), 3000);
    r.done();
  });
}

test("real processes: a hangup that lands as the studio asks for a switch (exit 75) starts nothing new", async () => {
  // The studio ignores the forwarded hangup and asks for a switch a moment after it.
  const r = rig(`process.on("SIGHUP", () => {}); setTimeout(() => { fs.writeFileSync(process.env.GG_SWITCH_FILE, "b\\n"); process.exit(75); }, 400);`);
  const { p, exited } = r.start();
  await until(() => r.rows().length === 1);
  await sleep(100);
  process.kill(p.pid!, "SIGHUP");
  const end = await exited;
  assert.equal(end.code, 129);
  await sleep(300);
  assert.equal(r.rows().length, 1, "the switch was not followed");
  r.done();
});

test("a studio can't be started by something else that inherited the supervision: it is taken out of the environment, and out of what panes and agents are given", () => {
  const env: NodeJS.ProcessEnv = { [SWITCH_ENV]: "/tmp/x/switch", [CHILD_ENV]: "1", PATH: "/bin" };
  assert.deepEqual(stripSupervision(env), { PATH: "/bin" });
  assert.equal(env[SWITCH_ENV], "/tmp/x/switch", "stripping makes a copy");
  assert.deepEqual(takeSupervision(env), { file: "/tmp/x/switch" });
  assert.deepEqual(env, { PATH: "/bin" }, "taken: nothing the studio starts inherits it");
  assert.equal(takeSupervision(env), undefined);
  assert.equal(takeSupervision({ [SWITCH_ENV]: "/f" }), undefined, "a file without the supervisor's mark isn't supervision");
});

test("the supervisor starts the studio from source or the packaged ggd, with the supervision in its environment", async () => {
  const calls: { exe: string; args: string[]; env: NodeJS.ProcessEnv }[] = [];
  const fake = ((exe: string, args: string[], o: { env: NodeJS.ProcessEnv }) => {
    calls.push({ exe, args, env: o.env });
    const e = new EventEmitter() as ChildProcess;
    (e as { kill: unknown }).kill = () => true;
    setImmediate(() => e.emit("exit", 0, null));
    return e;
  }) as never;
  assert.equal(await runSupervised(["--config", "/h.json", "--game", "a"], { packaged: false, execPath: "/node", appPath: "/app.ts", spawnFn: fake, process: signals() }), 0);
  assert.equal(await runSupervised(["--game", "a"], { packaged: true, execPath: "/ggd", appPath: "/app.ts", spawnFn: fake, process: signals() }), 0);
  assert.deepEqual([calls[0].exe, calls[0].args], ["/node", ["/app.ts", "--config", "/h.json", "--game", "a"]]);
  assert.deepEqual([calls[1].exe, calls[1].args], ["/ggd", ["studio", "--game", "a"]]);
  assert.equal(calls[0].env[CHILD_ENV], "1");
  assert.ok(calls[0].env[SWITCH_ENV]);
});
