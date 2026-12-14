import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { CHILD_ENV, requestSwitch, rewriteGameArgs, superviseStudio, SWITCH_ENV, SWITCH_EXIT } from "../src/studio/switch.ts";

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
    run: async (args, env) => {
      live++;
      deepest = Math.max(deepest, live);
      seen.push(args);
      await new Promise((r) => setImmediate(r));
      assert.equal(env[CHILD_ENV], "1");
      const asked = games[n++];
      // The studio asks for the next game, then exits.
      let out = 0;
      if (asked) {
        assert.equal(requestSwitch(asked, env), true);
        out = SWITCH_EXIT;
      }
      live--;
      return out;
    },
  });
  assert.equal(code, 0);
  assert.equal(seen.length, 6, "one studio for each game shown");
  assert.equal(deepest, 1, "never two at once");
  assert.deepEqual(seen.map((a) => a.at(-1)), ["a", "b", "c", "a", "b", "c"]);
});

test("a studio that ends for another reason ends the supervisor with its code; an unsupervised studio can't ask to switch", async () => {
  assert.equal(await superviseStudio([], { run: async () => 3 }), 3);
  assert.equal(await superviseStudio([], { run: async () => SWITCH_EXIT }), SWITCH_EXIT, "asked to switch but named no game");
  assert.equal(await superviseStudio([], { run: async (_a, env) => (fs.writeFileSync(env[SWITCH_ENV], "Bad Id\n"), SWITCH_EXIT) }), 1, "a bad game id is refused");
  assert.equal(requestSwitch("b", {}), false);
});

test("real processes: five switches leave one child at a time, all started by the one supervisor", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gg-switch-"));
  const log = path.join(dir, "log");
  const script = path.join(dir, "child.js");
  fs.writeFileSync(script, `
    const fs = require("node:fs");
    const args = process.argv.slice(2);
    const game = args[args.indexOf("--game") + 1];
    const order = ["a", "b", "c", "a", "b", "c"];
    fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ pid: process.pid, ppid: process.ppid, game }) + "\\n");
    const next = order[order.indexOf(game, order.indexOf(game) + 0) + 1];
    const seen = fs.readFileSync(${JSON.stringify(log)}, "utf8").trim().split("\\n").length;
    if (seen < 6) { fs.writeFileSync(process.env.GG_SWITCH_FILE, ["b", "c", "a", "b", "c"][seen - 1] + "\\n"); process.exit(75); }
    process.exit(0);
  `);
  const code = await superviseStudio(["--game", "a"], {
    run: (args, env) =>
      new Promise<number>((resolve) => {
        const c = spawn(process.execPath, [script, ...args], { env: { ...process.env, ...env } });
        c.on("exit", (x) => resolve(x ?? 1));
      }),
  });
  assert.equal(code, 0);
  const rows = fs.readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { pid: number; ppid: number; game: string });
  assert.equal(rows.length, 6);
  assert.ok(rows.every((r) => r.ppid === process.pid), "every studio is a child of the one supervisor: the chain never gets deeper");
  assert.equal(new Set(rows.map((r) => r.pid)).size, 6, "each switch is a new process, so the old one's watchers and timers are gone with it");
  assert.deepEqual(rows.map((r) => r.game), ["a", "b", "c", "a", "b", "c"]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("the studio asks its supervisor, and no longer starts a studio of its own from an exit handler", () => {
  const app = fs.readFileSync(new URL("../src/studio/app.ts", import.meta.url), "utf8");
  assert.match(app, /requestSwitch\(hit\.id\)/);
  assert.match(app, /process\.exit\(SWITCH_EXIT\)/);
  assert.doesNotMatch(app, /spawnSync/);
  const cli = fs.readFileSync(new URL("../src/cli.ts", import.meta.url), "utf8");
  assert.match(cli, /superviseStudio/);
});
