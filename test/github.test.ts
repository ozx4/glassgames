// The studio's GitHub tab: bugs and pull requests through the person's own gh, never a token of the hub's.
import assert from "node:assert/strict";
import { test } from "node:test";
import { parseConfig } from "../src/config.ts";
import { checksOf, GitHubCli } from "../src/project/github.ts";

const fake = (answers: Record<string, unknown>) => {
  const calls: string[][] = [];
  const exec = async (args: string[]) => {
    calls.push(args);
    const key = `${args[0]} ${args[1]}`;
    if (!(key in answers)) throw new Error(`unexpected gh ${key}`);
    const a = answers[key];
    return typeof a === "string" ? a : JSON.stringify(a);
  };
  return { calls, exec };
};

test("bugs come first, then pull requests with their checks; people's text can't carry escapes or foreign links", async () => {
  const { exec } = fake({
    "issue list": [
      { number: 3, title: "Typo in the README", state: "OPEN", author: { login: "jordan" }, labels: [], updatedAt: "2026-12-10T02:00:00Z", url: "https://github.com/example-org/example-game/issues/3", comments: [] },
      { number: 4, title: "Trooper \x1b]52;c;eA==\x07falls\u202e through the floor", state: "OPEN", author: { login: "riley" }, labels: [{ name: "bug" }], updatedAt: "2026-12-09T00:00:00Z", url: "https://evil.example/x", comments: [{}, {}] },
    ],
    "pr list": [
      { number: 5, title: "Iso sprites", state: "OPEN", author: { login: "alex" }, labels: [], updatedAt: "2026-12-10T03:00:00Z", url: "https://github.com/example-org/example-game/pull/5", comments: [], isDraft: false, headRefName: "iso-sprites", statusCheckRollup: [{ conclusion: "SUCCESS" }], reviewDecision: "REVIEW_REQUIRED" },
    ],
  });
  const list = await new GitHubCli("example-org/example-game", exec).list();
  assert.deepEqual(list.map((t) => `${t.kind}:${t.number}`), ["issue:4", "issue:3", "pr:5"]);
  assert.ok(!/[\x1b\x07\u202e]/.test(list[0].title), list[0].title);
  assert.equal(list[0].url, "", "a link off the repo isn't kept");
  assert.equal(list[0].comments, 2);
  assert.deepEqual([list[2].checks, list[2].branch, list[2].review], ["pass", "iso-sprites", "REVIEW_REQUIRED"]);
});

test("checks roll up: any failure fails, all done passes, else running, none when there are none", () => {
  assert.equal(checksOf([{ conclusion: "SUCCESS" }, { conclusion: "FAILURE" }]), "fail");
  assert.equal(checksOf([{ conclusion: "SUCCESS" }, { conclusion: "SKIPPED" }]), "pass");
  assert.equal(checksOf([{ conclusion: "SUCCESS" }, { status: "IN_PROGRESS" }]), "pending");
  assert.equal(checksOf([]), "none");
  assert.equal(checksOf(null), "none");
});

test("filing a bug and commenting pass the text joined to its flag, so it can never read as one", async () => {
  const { calls, exec } = fake({ "issue create": "https://github.com/example-org/example-game/issues/7\n", "pr comment": "", "issue comment": "" });
  const gh = new GitHubCli("example-org/example-game", exec);
  assert.equal(await gh.fileBug("--web", "Steps: walk into the wall."), 7);
  assert.deepEqual(calls[0], ["issue", "create", "--repo", "example-org/example-game", "--title=--web", "--body=Steps: walk into the wall.", "--label=bug"]);
  await gh.comment({ kind: "pr", number: 5 }, "--delete-branch");
  assert.deepEqual(calls[1], ["pr", "comment", "5", "--repo", "example-org/example-game", "--body=--delete-branch"]);
  await assert.rejects(gh.fileBug("  ", ""), /needs a title/);
  await assert.rejects(gh.comment({ kind: "issue", number: 3 }, " \n "), /say something/);
  await assert.rejects(gh.comment({ kind: "issue", number: -1 }, "hi"), /number/);
});

test("a pull request's detail carries its files; long bodies and many comments are cut", async () => {
  const { exec } = fake({ "pr view": { body: "x".repeat(50_000), comments: Array.from({ length: 80 }, (_, i) => ({ author: { login: `p${i}` }, createdAt: "2026-12-10T00:00:00Z", body: "ok" })), files: [{ path: "src/A.cs", additions: 3, deletions: 1 }] } });
  const d = await new GitHubCli("example-org/example-game", exec).detail({ kind: "pr", number: 5 });
  assert.equal(d.body.length, 20_000);
  assert.equal(d.comments.length, 50);
  assert.equal(d.comments[0].author, "p30", "the newest 50");
  assert.deepEqual(d.files, [{ path: "src/A.cs", additions: 3, deletions: 1 }]);
});

test("the repo is owner/name, in hub.json and in the provider", () => {
  assert.throws(() => new GitHubCli("example-org/example-game --web"));
  assert.throws(() => new GitHubCli("-R"));
  assert.equal(parseConfig({ sources: [], github: "example-org/example-game" }, "/tmp").github, "example-org/example-game");
  assert.throws(() => parseConfig({ sources: [], github: "example-game" }, "/tmp"), /owner\/repo/);
});
