import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { main } from "../src/cli.ts";
import { loadConfig } from "../src/config.ts";
import { doctor, OPTIONAL, type Run } from "../src/doctor.ts";
import { parsePeople, splitCommand, starterConfig, writeStarter } from "../src/init.ts";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "hub-init-"));

test("init writes a starter config the loader accepts: the game, its asset command, the people, no work section", () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, "My Game"));
  const file = writeStarter(path.join(dir, "hub.json"), { game: "My Game", command: splitCommand('node tools/export.ts "{repo}" --all'), people: parsePeople("a@x.test=dev, b@y.test=viewer") }, false);
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(raw.work, undefined, "the task list needs no setting");
  assert.deepEqual(raw.sources[0].command, ["node", "tools/export.ts", "{repo}", "--all"]);
  assert.equal(raw.sources[0].repo, "My Game", "a game below the config is kept relative");
  assert.equal(raw.sources[0].id, "my-game");
  const cfg = loadConfig(file);
  assert.equal(cfg.sources[0].repo, path.join(dir, "My Game"));
  assert.deepEqual({ ...cfg.people }, { "a@x.test": "dev", "b@y.test": "viewer" });
  assert.throws(() => writeStarter(file, { game: "My Game", command: ["x"] }), /already exists/);
  writeStarter(file, { game: "My Game", command: ["x"] }, true);
  assert.throws(() => writeStarter(path.join(dir, "other.json"), { game: "nope", command: ["x"] }), /doesn't exist/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("init refuses what the config parser refuses, and bad people", () => {
  assert.throws(() => parsePeople("a@x=boss"), /login=owner/);
  assert.throws(() => starterConfig({ game: "/g", command: [] }, "/tmp"), /command/);
});

test("the cli's init and doctor run end to end, and --version prints the version", async () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, "game", ".git"), { recursive: true });
  const file = path.join(dir, "hub.json");
  const logs: string[] = [];
  const log = console.log;
  console.log = (...a: unknown[]) => void logs.push(a.join(" "));
  try {
    assert.equal(await main(["init", "--game", path.join(dir, "game"), "--asset-command", "echo {repo}", "--config", file]), 0);
    assert.equal(await main(["--version"]), 0);
    assert.ok(/^\d+\.\d+\.\d+/.test(logs.at(-1)!), logs.at(-1));
  } finally {
    console.log = log;
  }
  assert.ok(fs.existsSync(file));
  fs.rmSync(dir, { recursive: true, force: true });
});

test("doctor checks the required tools and the config, lists each optional tool with what it unlocks, and never prints gh's output", async () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, "game", ".git"), { recursive: true });
  const file = writeStarter(path.join(dir, "hub.json"), { game: "game", command: ["echo", "{repo}"] });
  const seen: string[] = [];
  const have = new Set(["git", "gh", "rex"]);
  const run: Run = async (cmd, args) => {
    seen.push([cmd, ...args].join(" "));
    // gh's output would name the signed-in account and its token scopes. Rex, like the real one, has no --version flag:
    // only `rex version` answers.
    if (cmd === "rex" && args[0] !== "version") return { ok: false, out: "Error: unknown flag: --version" };
    return { ok: have.has(cmd), out: cmd === "gh" ? "Logged in as secret-person (token ghp_SECRET)" : `${cmd} 1.0` };
  };
  const r = await doctor({ run, config: file, service: async () => "bridge service: not installed", env: {} });
  const text = r.lines.join("\n");
  assert.ok(r.ok);
  assert.match(text, /ok\s+gh: signed in/);
  assert.ok(!/secret|ghp_/.test(text));
  assert.match(text, /ok\s+config: .*1 source, 0 people/);
  assert.match(text, /ok\s+rex: found: .*workspace/);
  assert.match(text, /--\s+glasswitness: not found: .*work board/);
  for (const t of OPTIONAL) assert.ok(text.includes(`${t.bin}:`), t.bin);
  assert.match(text, /bridge service: not installed/);
  assert.ok(seen.includes("gh auth status"));

  // A broken config, and a missing git, fail it.
  fs.writeFileSync(file, '{"port": 99999}');
  const bad = await doctor({ run: async () => ({ ok: false, out: "" }), config: file, env: {} });
  assert.ok(!bad.ok);
  assert.match(bad.lines.join("\n"), /!!\s+config: .*port must be/);
  assert.match(bad.lines.join("\n"), /!!\s+git: not found/);
  assert.match((await doctor({ run, config: path.join(dir, "none.json"), env: {} })).lines.join("\n"), /doesn't exist yet \(ggd init\)/);
  fs.rmSync(dir, { recursive: true, force: true });
});
