// Work connectors: the frame parser, the manifest, redaction, and the host that runs one process per job (timeout and
// kill, line cap, malformed output, credentials) against the file-backed fixture connector.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { parseConfig, type ConnectorSettings } from "../src/config.ts";
import { ConnectorError, ConnectorHost, ConnectorWork, type HostOptions } from "../src/project/connector.ts";
import { COMMANDS, configErrors, FrameReader, MAX_LINE, parseManifest, PROTOCOL, redact, redactEdges, redactValue, secretsOf } from "../src/project/connector_protocol.ts";
import { Unavailable } from "../src/project/provider.ts";
import { workProvider } from "../src/project/work.ts";

const FIXTURE = path.join(import.meta.dirname, "fixtures/file-connector");
const REFS = ["repo:game"];
const SECRET = "s3cr3t-token-value-0451";

interface Rig {
  dir: string;
  host: ConnectorHost;
  work: ConnectorWork;
  calls: () => string[];
  settings: ConnectorSettings;
}

/** A copy of the fixture in a temp folder (so a test can change its manifest), set up with `config`. */
function rig(config: Record<string, unknown> = {}, opts: HostOptions = {}, manifest?: (m: Record<string, any>) => void): Rig {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hub-connector-"));
  const dir = path.join(root, "c");
  fs.cpSync(FIXTURE, dir, { recursive: true });
  if (manifest) {
    const file = path.join(dir, "connector.json");
    const m = JSON.parse(fs.readFileSync(file, "utf8"));
    manifest(m);
    fs.writeFileSync(file, JSON.stringify(m));
  }
  const calls = path.join(root, "calls.log");
  const settings: ConnectorSettings = { dir, config: { file: path.join(root, "items.json"), calls, pids: path.join(root, "pids"), ...config }, credentials: { token: { env: "HUB_TEST_TOKEN" } }, pathDirs: [] };
  const host = new ConnectorHost(settings, { graceMs: 200, retryBaseMs: 10, ...opts });
  return { dir, host, work: new ConnectorWork(host, "ana"), calls: () => (fs.existsSync(calls) ? fs.readFileSync(calls, "utf8").trim().split("\n") : []), settings };
}

const withToken = async <T>(fn: () => Promise<T>): Promise<T> => {
  process.env.HUB_TEST_TOKEN = SECRET;
  try {
    return await fn();
  } finally {
    delete process.env.HUB_TEST_TOKEN;
  }
};
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

// ---------- the frame parser ----------

test("the reader splits lines across chunks and keeps multi-byte characters whole", () => {
  const r = new FrameReader();
  const line = `${JSON.stringify({ t: "log", msg: "héllo ☃" })}\n`;
  const bytes = Buffer.from(line);
  const cut = bytes.indexOf(0xe2) + 1; // inside the snowman
  const got = [...r.push(bytes.subarray(0, cut)), ...r.push(bytes.subarray(cut))];
  assert.deepEqual(got, [{ kind: "frame", frame: { t: "log", msg: "héllo ☃" } }]);
  assert.deepEqual(r.push('{"t":"result","a":1}\r\n{"t":"result"}'), [{ kind: "frame", frame: { t: "result", a: 1 } }]);
  assert.deepEqual(r.end(), [{ kind: "frame", frame: { t: "result" } }], "an unterminated last line still counts");
});

test("a line that isn't a frame is noise, never an exception", () => {
  const r = new FrameReader();
  const ev = r.push(
    [
      "plain text",
      '{"t":"nope"}',
      '{"t":"log"}', // no msg
      '{"t":"log","msg":"x","level":"shout"}',
      '{"t":"error"}', // no message
      '{"t":"error","message":"m","retryable":"yes"}',
      "[1,2]",
      "null",
      "42",
      '"str"',
      '{"t":"error","message":"fine","retryable":true,"code":"c"}',
      "",
    ].join("\n"),
  );
  assert.equal(ev.filter((e) => e.kind === "noise").length, 10);
  assert.deepEqual(ev.filter((e) => e.kind === "frame"), [{ kind: "frame", frame: { t: "error", message: "fine", retryable: true, code: "c" } }]);
});

test("a line past the cap is reported once, the rest of it dropped, and reading goes on after it", () => {
  const r = new FrameReader(100);
  assert.deepEqual(r.push("x".repeat(60)), []);
  assert.equal(r.push("y".repeat(60)).length, 1, "reported when it passes the cap, before its end arrives");
  assert.deepEqual(r.push("z".repeat(500)), [], "and not again");
  assert.deepEqual(r.push(`more\n{"t":"result"}\n`), [{ kind: "frame", frame: { t: "result" } }]);
  const whole = new FrameReader(100).push(`${"x".repeat(150)}\n{"t":"result"}\n`);
  assert.deepEqual(whole.map((e) => e.kind), ["oversize", "frame"]);
  assert.equal(MAX_LINE, 1 << 20);
});

// ---------- the manifest ----------

const good = () => ({ protocol: 1, name: "my-tracker", version: "1.2.3", entry: ["node", "main.mjs"], commands: { list: {}, claim: { timeout_s: 10 } } });

test("a manifest is checked all at once", () => {
  const m = parseManifest(JSON.stringify({ ...good(), credentials: [{ name: "token", required: true }], config_schema: { type: "object", required: ["repo"], properties: { repo: { type: "string" } } } }));
  assert.equal(m.name, "my-tracker");
  const bad = (patch: Record<string, unknown>, re: RegExp) => assert.throws(() => parseManifest(JSON.stringify({ ...good(), ...patch })), re);
  assert.throws(() => parseManifest("{"), /not JSON/);
  assert.throws(() => parseManifest("[]"), /must be a JSON object/);
  bad({ protocol: 2 }, /protocol must be 1/);
  bad({ name: "Task" }, /name must be/);
  bad({ name: "task" }, /name must be/);
  bad({ name: "ion" }, /name must be/);
  bad({ version: "1" }, /semver/);
  bad({ entry: [] }, /entry/);
  bad({ entry: ["/bin/sh", "-c", "x"] }, /entry\[0\]/);
  bad({ entry: ["../x.sh"] }, /entry\[0\]/);
  bad({ entry: ["a/../../x"] }, /\.\./);
  bad({ commands: {} }, /commands.list is required/);
  bad({ commands: { list: {}, spec: {} } }, /not one a connector declares/);
  bad({ commands: { list: {}, delete: {} } }, /not one a connector declares/);
  bad({ commands: { list: { timeout_s: 9999 } } }, /timeout_s/);
  bad({ credentials: [{ name: "Bad Name" }] }, /credential needs a distinct name/);
  bad({ credentials: [{ name: "a" }, { name: "a" }] }, /distinct/);
  bad({ config_schema: { type: "array" } }, /config_schema/);
  bad({ title: "a\u001b[31m" }, /title/);
  bad({ name: "x", version: "no", entry: [] }, /version.*entry|entry.*version|name must/);
});

test("config is checked against the manifest's schema", () => {
  const schema = { type: "object" as const, required: ["repo"], properties: { repo: { type: "string" as const, maxLength: 20 }, n: { type: "integer" as const }, mode: { type: "string" as const, enum: ["a", "b"] } } };
  assert.deepEqual(configErrors(schema, { repo: "o/n", n: 3, mode: "a" }), []);
  assert.deepEqual(configErrors(schema, {}), ["repo is required"]);
  assert.match(configErrors(schema, { repo: 5 }).join(), /repo must be string/);
  assert.match(configErrors(schema, { repo: "r", n: 1.5 }).join(), /n must be integer/);
  assert.match(configErrors(schema, { repo: "r", mode: "c" }).join(), /one of a, b/);
  assert.match(configErrors(schema, { repo: "r", extra: 1 }).join(), /extra isn't a setting/);
  assert.match(configErrors(schema, { repo: "r".repeat(21) }).join(), /too long/);
  assert.match(configErrors(schema, { repo: "r", constructor: 1 }).join(), /constructor isn't a setting/);
  assert.match(configErrors(undefined, { a: 1 }).join(), /takes no config/);
});

// ---------- redaction ----------

test("credentials are redacted from strings, nested values and member names; short ones aren't treated as secrets", () => {
  const secrets = secretsOf({ token: SECRET, short: "abc", dup: SECRET, other: "another-secret-9" });
  assert.deepEqual(secrets, [SECRET, "another-secret-9"]);
  assert.equal(redact(`a ${SECRET} b ${SECRET}`, secrets), "a [redacted] b [redacted]");
  assert.deepEqual(redactValue({ [`k-${SECRET}`]: [`x${SECRET}`, { deep: `another-secret-9!` }], n: 1, t: true, z: null }, secrets), { "k-[redacted]": ["x[redacted]", { deep: "[redacted]!" }], n: 1, t: true, z: null });
  // Text cut from a longer stream can begin or end part-way through one.
  assert.equal(redactEdges(`${SECRET.slice(-8)} and more`, secrets), "[redacted] and more");
  assert.equal(redactEdges(`and then ${SECRET.slice(0, 9)}`, secrets), "and then [redacted]");
  assert.equal(redactEdges("nothing here", secrets), "nothing here");
});

// ---------- the host and the provider ----------

test("a connector's items come back with its name on their ids, and writes go to it with its own ids", async () => {
  const r = rig();
  const a = await r.work.open("Slime", [...REFS, "phase:1"], "ready", "start with idle");
  assert.match(a, /^file-items:i1$/);
  const b = await r.work.open("Hop", [...REFS, `parent:${a}`], "backlog");
  const tree = await r.work.list(REFS);
  assert.equal(tree.length, 1);
  assert.deepEqual([tree[0].id, tree[0].title, tree[0].state, tree[0].nextAction, tree[0].phase], [a, "Slime", "ready", "start with idle", "1"]);
  assert.deepEqual(tree[0].children.map((c) => [c.id, c.parent]), [[b, a]]);
  await r.work.claim(a, 30);
  assert.equal(r.work.holder, "tester", "the connector says who its claims are");
  const [held] = await r.work.list(REFS);
  assert.deepEqual(held.holders.map((h) => h.holder), ["tester"]);
  assert.match(held.holders[0].until, /^\d{4}-/);
  await r.work.move(a, "active", "now hop");
  await r.work.release(a);
  const [after] = await r.work.list(REFS);
  assert.deepEqual([after.state, after.nextAction, after.holders], ["active", "now hop", []]);
  assert.deepEqual(await r.work.list(["repo:other"]), []);
  assert.match(await r.work.check(), /file-items 1.0.0: ready as tester \(fine\)/);
  assert.equal((await r.host.run("spec")).manifest !== undefined, true);
});

test("ids that aren't this connector's never reach it", async () => {
  const r = rig();
  const a = await r.work.open("One", REFS);
  const before = r.calls().length;
  for (const id of ["task:" + "0".repeat(26), "ion:" + "A".repeat(26), "other:i1", "i1", "../x", "file-items:../x", "file-items:I1", `${a}\n`, "file-items:" + "a".repeat(80)]) {
    await assert.rejects(r.work.claim(id), /not an item of file-items/, id);
    await assert.rejects(r.work.move(id, "done"), /not an item of file-items/, id);
  }
  await assert.rejects(r.work.open("Child of a stranger", [...REFS, "parent:task:" + "0".repeat(26)]), /not an item of file-items/);
  assert.equal(r.calls().length, before, "no job was started for any of them");
  await assert.rejects(r.work.list(["--all"]), /not a ref/);
  await assert.rejects(r.work.move(a, "gone" as never), /not a state/);
  await assert.rejects(r.work.open("  ", REFS), /needs a title/);
});

test("a connector that returns bad ids, parents or items is refused whole, and what it sent is never echoed", async () => {
  for (const [misbehave, re] of [
    ["bad-id", /item \d+ with a bad id/],
    ["bad-parent", /item \d+ with a bad parent/],
    ["duplicate", /an id twice/],
    ["no-title", /item \d+ without a title/],
    ["too-many", /at most 500 items/],
  ] as const) {
    const r = rig({ misbehave });
    await r.work.open("fine", REFS).catch(() => undefined);
    await assert.rejects(r.work.list(REFS), (e: Error) => e instanceof ConnectorError && re.test(e.message) && !e.message.includes("etc/passwd"), misbehave);
  }
  const r = rig({ misbehave: "bad-open-id" });
  await assert.rejects(r.work.open("x", REFS), /didn't return a good id/);
});

test("a result that isn't a list of objects is refused", async () => {
  const r = rig();
  const w = new ConnectorWork({ ...r.host, manifest: r.host.manifest, has: () => true, run: async () => ({ items: "nope" }) } as unknown as ConnectorHost);
  await assert.rejects(w.list(REFS), /at most 500 items/);
  const w2 = new ConnectorWork({ manifest: r.host.manifest, has: () => true, run: async () => ({ items: [null, "x", 3] }) } as unknown as ConnectorHost);
  await assert.rejects(w2.list(REFS), /item 1 with a bad id/);
});

test("text and refs from a connector are cleaned, and it can't name a parent through a ref", async () => {
  const r = rig();
  fs.writeFileSync(r.settings.config.file as string, JSON.stringify({ next: 1, items: [{ id: "a1", title: "Bad\u001b[2J title‮", state: "nonsense", next: "x\u0007y", refs: ["repo:game", "parent:task:" + "0".repeat(26), "not a ref", "kind:feature"], holders: [{ holder: "someone\u001b]0;pwn\u0007", until: "tomorrow" }] }] }));
  const [i] = await r.work.list(REFS);
  assert.equal(i.title, "Bad [2J title ");
  assert.equal(i.state, "backlog");
  assert.equal(i.nextAction, "x y");
  assert.deepEqual(i.refs, ["repo:game", "kind:feature"]);
  assert.equal(i.parent, undefined);
  assert.equal(i.holders[0].holder, "someone ]0;pwn ");
  assert.equal(i.holders[0].until, "", "an end it can't read means no end");
});

test("the job gets almost nothing of the hub's environment, runs in the connector's folder, and sees the end of its input", async () => {
  process.env.HUB_SECRET_FOR_TEST = "should-not-pass";
  try {
    const r = rig();
    const res = await withToken(() => r.host.run("check"));
    // (macOS adds __CF_USER_TEXT_ENCODING to every process it starts; the hub doesn't pass it.)
    assert.deepEqual((res.env as string[]).filter((k) => k !== "__CF_USER_TEXT_ENCODING"), ["HOME", "LANG", "PATH", "TMPDIR"]);
    assert.equal(res.cwd, fs.realpathSync(r.dir));
    assert.deepEqual(res.argv, [], "the arguments are only the manifest's, after the hub's node");
    assert.equal(res.hasToken, true, "the credential is in the start frame");
    assert.ok(!JSON.stringify(res).includes(SECRET) && !JSON.stringify(res).includes("should-not-pass"));
    assert.ok(!JSON.stringify(res.env).includes("TOKEN"));
  } finally {
    delete process.env.HUB_SECRET_FOR_TEST;
  }
});

test("a credential never comes back: not in logs, results, member names, errors or what a failed job wrote to stderr", async () => {
  await withToken(async () => {
    const r = rig({ misbehave: "leak" });
    const [item] = await r.work.list(REFS);
    assert.equal(item.title, "title [redacted]");
    assert.equal(item.nextAction, "n [redacted]");
    assert.ok(r.host.log.some((l) => l.msg === "the token is [redacted]"));
    assert.ok(!JSON.stringify([item, r.host.log]).includes(SECRET));
    const e = rig({ misbehave: "error" });
    await assert.rejects(e.work.list(REFS), (err: ConnectorError) => err.message === "slow down [redacted]" && err.code === "rate_limited" && err.retryable === true);
    // A job that dies after writing the credential to stderr.
    const x = rig({ misbehave: "leak" }, {}, (m) => (m.entry = ["node", "-e", `process.stdin.resume();console.error("boom ${SECRET}");process.exit(3)`]));
    await assert.rejects(x.work.list(REFS), (err: Error) => /exited with code 3: boom \[redacted\]/.test(err.message) && !err.message.includes(SECRET));
  });
});

test("a credential must be set when required, plain, long enough, and a file one readable by its owner only", async () => {
  const r = rig({}, {}, (m) => (m.credentials = [{ name: "token", required: true }]));
  await assert.rejects(r.host.run("check"), /credential token isn't set/);
  process.env.HUB_TEST_TOKEN = "abc";
  try {
    await assert.rejects(r.host.run("check"), /credential token must be 6 to 4096 plain characters/);
    process.env.HUB_TEST_TOKEN = "line\nbreak-in-secret";
    await assert.rejects(r.host.run("check"), /plain characters/);
  } finally {
    delete process.env.HUB_TEST_TOKEN;
  }
  const file = path.join(path.dirname(r.dir), "secret");
  fs.writeFileSync(file, `${SECRET}\n`, { mode: 0o644 });
  r.settings.credentials.token = { file };
  await assert.rejects(r.host.run("check"), /readable by its owner only/);
  fs.chmodSync(file, 0o600);
  assert.equal((await r.host.run("check")).hasToken, true);
  fs.rmSync(file);
  await assert.rejects(r.host.run("check"), /credential token isn't set/);
});

test("a job past its time limit is stopped, SIGTERM first, and what it started goes with it", async () => {
  const r = rig({ misbehave: "grandchild" }, { retryBaseMs: 1 }, (m) => Object.values<any>(m.commands).forEach((c) => (c.timeout_s = 1)));
  const t0 = Date.now();
  await assert.rejects(r.host.run("claim", { id: "x", minutes: 5 }), (e: ConnectorError) => /ran past its 1 s limit/.test(e.message) && e.retryable);
  assert.ok(Date.now() - t0 < 4000, "stopped about when it should be");
  const pid = Number(fs.readFileSync(r.settings.config.pids as string, "utf8"));
  assert.ok(pid > 0);
  await new Promise((res) => setTimeout(res, 300));
  assert.equal(alive(pid), false, "the process it left running is gone");
  assert.equal(r.calls().length, 1, "a write that timed out isn't run again");
});

test("a job that ignores SIGTERM is killed after the grace period", async () => {
  const r = rig({ misbehave: "stubborn" }, { graceMs: 300 }, (m) => Object.values<any>(m.commands).forEach((c) => (c.timeout_s = 1)));
  const t0 = Date.now();
  await assert.rejects(r.host.run("move", { id: "x", state: "done" }), /ran past its 1 s limit/);
  const took = Date.now() - t0;
  assert.ok(took >= 1250 && took < 4000, `killed after the grace period, not before or never (${took} ms)`);
});

test("a read that timed out is tried again a limited number of times", async () => {
  const r = rig({ misbehave: "hang" }, { retryBaseMs: 1, graceMs: 100 }, (m) => Object.values<any>(m.commands).forEach((c) => (c.timeout_s = 1)));
  await assert.rejects(r.host.run("list", { refs: [] }), /ran past/);
  assert.equal(r.calls().length, 3, "the first try and two more");
});

test("a line over 1 MiB ends the job at once, and the job is not retried", async () => {
  const r = rig({ misbehave: "oversize" });
  const t0 = Date.now();
  await assert.rejects(r.host.run("list", { refs: [] }), (e: ConnectorError) => /wrote a line past 1024 KiB/.test(e.message) && !e.retryable);
  assert.ok(Date.now() - t0 < 5000);
  assert.equal(r.calls().length, 1);
});

test("malformed output: noise is logged and ignored, but no result means failure", async () => {
  const noise = rig({ misbehave: "garbage" }, { retryBaseMs: 1 });
  await assert.rejects(noise.host.run("list", { refs: [] }), (e: ConnectorError) => /ended without a result/.test(e.message) && e.retryable);
  assert.equal(noise.calls().length, 3, "a read is tried again");
  assert.ok(noise.host.log.some((l) => l.level === "noise" && l.msg === "this is not json"));
  const write = rig({ misbehave: "no-result" });
  await assert.rejects(write.host.run("claim", { id: "x", minutes: 5 }), /ended without a result/);
  assert.equal(write.calls().length, 1, "a write is never run twice");
});

test("two final frames, a result with a failing exit code, and an exit code alone are failures", async () => {
  await assert.rejects(rig({ misbehave: "two-results" }).host.run("claim", { id: "x", minutes: 5 }), /more than one final frame/);
  await assert.rejects(rig({ misbehave: "exit-1" }).host.run("claim", { id: "x", minutes: 5 }), (e: ConnectorError) => /exited with code 1/.test(e.message) && !e.retryable);
  const code75 = rig({}, { retryBaseMs: 1 }, (m) => (m.entry = ["node", "-e", "process.stdin.resume();process.exit(75)"]));
  await assert.rejects(code75.host.run("check"), (e: ConnectorError) => e.retryable);
});

test("a connector that doesn't declare a command isn't asked for it", async () => {
  const r = rig({}, {}, (m) => {
    delete m.commands.claim;
  });
  await assert.rejects(r.work.claim("file-items:i1"), /doesn't do "claim"/);
  assert.equal(r.calls().length, 0);
});

test("setup mistakes are one line, never an exception: a missing folder, a bad manifest, a bad config, an entry outside the folder", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hub-connector-bad-"));
  const settings = (dir: string, config: Record<string, unknown> = {}, credentials: ConnectorSettings["credentials"] = {}): ConnectorSettings => ({ dir, config, credentials, pathDirs: [] });
  assert.throws(() => new ConnectorHost(settings(path.join(root, "nope"))), (e: Error) => e instanceof Unavailable && /isn't there/.test(e.message));
  fs.mkdirSync(path.join(root, "empty"));
  assert.throws(() => new ConnectorHost(settings(path.join(root, "empty"))), (e: Error) => e instanceof Unavailable && /no usable connector.json/.test(e.message));
  const good = rig();
  assert.throws(() => new ConnectorHost(settings(good.dir, {})), /file is required/);
  assert.throws(() => new ConnectorHost(settings(good.dir, { file: "f", bogus: 1 })), /bogus isn't a setting/);
  assert.throws(() => new ConnectorHost(settings(good.dir, { file: "f" }, { nope: { env: "X" } })), /doesn't take a credential by that name/);
  // An entry that is a link out of the folder, or a file that isn't there.
  fs.symlinkSync("/bin/sh", path.join(good.dir, "out.sh"));
  const m = JSON.parse(fs.readFileSync(path.join(good.dir, "connector.json"), "utf8"));
  fs.writeFileSync(path.join(good.dir, "connector.json"), JSON.stringify({ ...m, entry: ["out.sh"] }));
  assert.throws(() => new ConnectorHost(settings(good.dir, { file: "f" })), /leaves its folder/);
  fs.writeFileSync(path.join(good.dir, "connector.json"), JSON.stringify({ ...m, entry: ["missing.sh"] }));
  assert.throws(() => new ConnectorHost(settings(good.dir, { file: "f" })), /isn't a file/);
  // The work factory turns each of these into a provider that says so on every call.
  const cfg = parseConfig({ dataDir: root, work: { kind: "connector", connector: { dir: path.join(root, "nope") } } }, root);
  const work = workProvider(cfg, "ana");
  return Promise.all([assert.rejects(work.list([]), Unavailable), assert.rejects(work.open("x", []), Unavailable), assert.rejects(work.claim("x"), Unavailable)]).then(() => undefined);
});

test("the factory builds a connector provider from hub.json, and the hub runs the connector in its own folder", async () => {
  const r = rig();
  const cfg = parseConfig({ dataDir: "/x", work: { kind: "connector", refs: REFS, connector: { dir: r.dir, config: r.settings.config, credentials: { token: { env: "HUB_TEST_TOKEN" } } } } }, "/x");
  const work = workProvider(cfg, "ana");
  assert.ok(work instanceof ConnectorWork);
  assert.equal(work.label, "connector file-items");
  const id = await work.open("Via the factory", REFS);
  assert.deepEqual((await work.list(REFS)).map((i) => i.id), [id]);
});

// ---------- the published schemas stay in step with the code ----------

test("the JSON Schemas in docs/spec/schemas match the commands, the manifest fields and the frames the code knows", () => {
  const dir = path.join(import.meta.dirname, "../docs/spec/schemas");
  const schema = (n: string) => JSON.parse(fs.readFileSync(path.join(dir, `${n}.schema.json`), "utf8"));
  const names = ["manifest", "item", "start", "log", "result", "error"];
  for (const n of names) assert.equal(schema(n).$id, `${n}.schema.json`, n);
  assert.deepEqual(schema("start").properties.command.enum, [...COMMANDS]);
  assert.equal(schema("start").properties.protocol.const, PROTOCOL);
  assert.equal(schema("manifest").properties.protocol.const, PROTOCOL);
  for (const f of ["log", "result", "error"]) assert.equal(schema(f).properties.t.const, f);
  assert.deepEqual(Object.keys(schema("manifest").properties.commands.properties), COMMANDS.filter((c) => c !== "spec"));
  // The real manifests only use what the manifest schema allows, and give what it requires.
  const m = schema("manifest");
  for (const file of [path.join(FIXTURE, "connector.json"), path.join(import.meta.dirname, "../examples/connectors/github-issues/connector.json")]) {
    const man = JSON.parse(fs.readFileSync(file, "utf8"));
    parseManifest(JSON.stringify(man));
    for (const k of m.required) assert.ok(k in man, `${file} has ${k}`);
    for (const k of Object.keys(man)) assert.ok(k in m.properties, `${k} is in the schema`);
    for (const k of Object.keys(man.commands)) assert.ok(k in m.properties.commands.properties);
  }
  // Every frame the reader accepts is one of the schemas' three.
  assert.deepEqual(["log", "result", "error"].map((t) => schema(t).properties.t.const), ["log", "result", "error"]);
});

test("a result nested past any stack stops that job, never the hub", async () => {
  const r = rig({ misbehave: "deep" });
  await withToken(async () => {
    await assert.rejects(r.host.run("list", { refs: [] }), (e: ConnectorError) => /nested deeper|can't handle/.test(e.message) && !e.retryable);
  });
  assert.equal(r.calls().length, 1, "not retried");
});

test("a connector that exits but leaves something holding its output still finishes its job", async () => {
  const r = rig({ misbehave: "escaped" }, {}, (m) => Object.values<any>(m.commands).forEach((c) => (c.timeout_s = 2)));
  const t0 = Date.now();
  try {
    assert.deepEqual(await r.work.list(REFS), []);
    assert.ok(Date.now() - t0 < 1900, "finished soon after the connector exited, not at the time limit");
  } finally {
    const pid = Number(fs.readFileSync(r.settings.config.pids as string, "utf8"));
    if (pid > 0 && alive(pid)) process.kill(pid, "SIGKILL");
  }
});
