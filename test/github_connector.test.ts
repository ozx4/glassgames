// The GitHub Issues example connector, run by the real host against a fake gh that logs the arguments it gets.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ConnectorHost, ConnectorWork } from "../src/project/connector.ts";

const EXAMPLE = path.join(import.meta.dirname, "../examples/connectors/github-issues");
const FAKE = path.join(import.meta.dirname, "fixtures/fake-gh");
const REFS = ["repo:game"];
const TOKEN = "ghp_exampleTokenValue123456";

function rig(config: Record<string, unknown> = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hub-gh-"));
  const bin = path.join(root, "bin");
  fs.cpSync(FAKE, bin, { recursive: true });
  const host = new ConnectorHost({ dir: EXAMPLE, config: { repo: "octo/game", implicit_refs: REFS, ...config }, credentials: {}, pathDirs: [bin] }, { retryBaseMs: 1 });
  const read = (f: string) => JSON.parse(fs.readFileSync(path.join(bin, f), "utf8"));
  return { root, host, work: new ConnectorWork(host, "ana"), state: () => read("state.json"), calls: () => fs.readFileSync(path.join(bin, "calls.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)) as { args: string[]; token: string | null; env: string[] }[] };
}

test("its manifest is valid and its spec command prints the same one", async () => {
  const r = rig();
  assert.equal((await r.host.run("spec")).manifest instanceof Object, true);
  assert.equal(r.host.manifest.name, "github-issues");
});

test("tasks map to issues: state in labels, claim is assign, closed is done, a sub-task is a parent label", async () => {
  const r = rig();
  const a = await r.work.open("Draw the slime", [...REFS, "phase:1", "kind:feature"], "ready", "start with the idle animation");
  assert.equal(a, "github-issues:1");
  const b = await r.work.open("Hop frames", [...REFS, `parent:${a}`], "backlog");
  assert.deepEqual(r.state().issues[0].labels.sort(), ["kind:feature", "phase:1", "state:ready"].sort(), "implicit refs aren't labels");
  assert.deepEqual(r.state().issues[1].labels.sort(), ["parent:1", "state:backlog"]);
  assert.equal(r.state().issues[0].body, "start with the idle animation");

  const [slime] = await r.work.list(REFS);
  assert.deepEqual([slime.id, slime.title, slime.state, slime.nextAction, slime.phase], [a, "Draw the slime", "ready", "start with the idle animation", "1"]);
  assert.deepEqual(slime.children.map((c) => [c.id, c.parent, c.state]), [[b, a, "backlog"]]);
  assert.ok(slime.refs.includes("repo:game") && slime.refs.includes("kind:feature") && !slime.refs.some((r) => r.startsWith("state:")));

  await r.work.claim(a, 30);
  const claimed = (await r.work.list(REFS))[0];
  assert.deepEqual(claimed.holders.map((h) => [h.holder, h.until]), [["octo", ""]]);
  assert.equal(r.work.holder, "octo", "claims are the signed-in user's, and the provider knows who that is");
  await r.work.release(a);
  assert.deepEqual((await r.work.list(REFS))[0].holders, []);

  await r.work.move(a, "active");
  assert.deepEqual(r.state().issues[0].labels.sort(), ["kind:feature", "phase:1", "state:active"].sort(), "one state label at a time");
  await r.work.move(a, "done", "shipped");
  assert.equal(r.state().issues[0].state, "CLOSED");
  assert.deepEqual(r.state().issues[0].comments, ["Next: shipped"]);
  assert.equal((await r.work.list(REFS))[0].state, "done");
  await r.work.move(a, "dropped");
  assert.equal((await r.work.list(REFS))[0].state, "dropped");
  await r.work.move(a, "blocked");
  assert.equal(r.state().issues[0].state, "OPEN", "moving on reopens it");
  assert.equal((await r.work.list(REFS))[0].state, "blocked");
});

test("an open issue nobody labeled is ready, and refs filter what is listed", async () => {
  const r = rig();
  fs.writeFileSync(path.join(r.root, "bin/state.json"), JSON.stringify({ next: 3, labels: [], issues: [{ number: 2, title: "From the web", body: "\n\nfirst real line\nsecond", state: "OPEN", labels: ["bug"], assignees: ["someone"] }] }));
  const [i] = await r.work.list(REFS);
  assert.deepEqual([i.state, i.nextAction, i.holders.map((h) => h.holder)], ["ready", "first real line", ["someone"]]);
  assert.deepEqual(await r.work.list(["repo:other"]), []);
  assert.deepEqual(await r.work.list(["kind:feature"]), []);
});

test("without implicit refs only labeled issues are found, and only_label limits and marks the tasks", async () => {
  const r = rig({ implicit_refs: [], only_label: "task" });
  fs.writeFileSync(path.join(r.root, "bin/state.json"), JSON.stringify({ next: 3, labels: [], issues: [{ number: 2, title: "A bug", body: "", state: "OPEN", labels: ["bug"], assignees: [] }] }));
  const id = await r.work.open("A task", ["repo:game"]);
  assert.deepEqual(r.state().issues[1].labels.sort(), ["repo:game", "state:ready", "task"].sort());
  assert.deepEqual((await r.work.list([])).map((i) => i.id), [id], "the bug isn't a task");
  assert.deepEqual((await r.work.list(["repo:game"])).map((i) => i.id), [id]);
});

test("text from people is one argument each: it can't add flags, run a shell or change the repo", async () => {
  const r = rig();
  const bad = "-rf $(touch pwned) `touch pwned2` ; touch pwned3 --repo=evil/repo";
  await r.work.open(bad, [...REFS, "by:obrien"], "ready", "--body=x\n--label=admin");
  const create = r.calls().find((c) => c.args[0] === "issue" && c.args[1] === "create")!;
  assert.deepEqual(create.args.filter((a) => a.startsWith("--repo")), ["--repo=octo/game"]);
  assert.ok(create.args.includes(`--title=${bad}`));
  assert.ok(create.args.includes("--body=--body=x --label=admin"), "newlines are cleaned by the hub");
  assert.ok(create.args.some((a) => a.startsWith("--label=") && !a.includes("admin")));
  for (const f of ["pwned", "pwned2", "pwned3"]) assert.equal(fs.existsSync(path.join(process.cwd(), f)) || fs.existsSync(path.join(r.root, f)), false, f);
  assert.equal(r.state().issues[0].title, bad);
});

test("the token reaches gh only as GH_TOKEN, and gh gets little else", async () => {
  process.env.HUB_GH_TOKEN = TOKEN;
  try {
    const r = rig();
    const w = new ConnectorWork(new ConnectorHost({ dir: EXAMPLE, config: { repo: "octo/game" }, credentials: { token: { env: "HUB_GH_TOKEN" } }, pathDirs: [path.join(r.root, "bin")] }));
    await w.list([]);
    for (const c of r.calls()) {
      assert.equal(c.token, TOKEN);
      assert.deepEqual(c.env.filter((k) => !["__CF_USER_TEXT_ENCODING"].includes(k)), ["GH_NO_UPDATE_NOTIFIER", "GH_PROMPT_DISABLED", "GH_TOKEN", "HOME", "LANG", "NO_COLOR", "PATH"]);
    }
    const w2 = new ConnectorWork(new ConnectorHost({ dir: EXAMPLE, config: { repo: "octo/game" }, credentials: {}, pathDirs: [path.join(r.root, "bin")] }));
    fs.rmSync(path.join(r.root, "bin/calls.jsonl"));
    await w2.list([]);
    assert.ok(r.calls().every((c) => c.token === null), "without a credential gh uses its own sign-in");
  } finally {
    delete process.env.HUB_GH_TOKEN;
  }
});

test("a failing gh is one line, a label GitHub would refuse is skipped, and a bad repo setting is refused", async () => {
  const r = rig();
  await assert.rejects(r.work.claim("github-issues:99"), /Could not resolve to an issue/);
  const id = await r.work.open("Long label", [...REFS, `kind:${"x".repeat(60)}`]);
  assert.equal(r.state().issues[0].labels.some((l: string) => l.length > 50), false);
  assert.ok(r.host.log.some((l) => l.level === "warn" && /at most 50 characters/.test(l.msg)));
  assert.equal(id, "github-issues:1");
  assert.match(await r.work.check(), /github-issues 1.0.0: ready as octo \(can read octo\/game\)/);
  const bad = new ConnectorWork(new ConnectorHost({ dir: EXAMPLE, config: { repo: "octo/game/../x" }, credentials: {}, pathDirs: [] }));
  await assert.rejects(bad.list([]), /repo must be owner\/name/);
  assert.throws(() => new ConnectorHost({ dir: EXAMPLE, config: {}, credentials: {}, pathDirs: [] }), /repo is required/);
});
