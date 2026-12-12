import assert from "node:assert/strict";
import { test } from "node:test";
import { externalId, idTail, isConnectorId, isWorkId, itemOf, newTaskId, ulid, workIdFile } from "../src/project/ids.ts";

test("work ids are strict: they reach CLIs, terminal strings, file names and URLs", () => {
  const good = [newTaskId(), `ion:${"0".repeat(26)}`, "github-issues:123", "gh:a.b_c-d"];
  for (const id of good) assert.ok(isWorkId(id), id);
  const bad = [
    "",
    "task:abc",
    `task:${"I".repeat(26)}`, // I, L, O, U aren't in a ULID
    `task:${"a".repeat(26)}`,
    `ion:${"0".repeat(25)}`,
    "ion:../../etc/passwd",
    "kind:feature",
    "parent:x",
    "repo:example-game",
    "GH:123",
    "gh:Upper",
    "gh:",
    ":123",
    "gh:12 3",
    "gh:12\n",
    "gh:12\u001b[31m",
    "gh:12/../x",
    "gh:.hidden",
    "gh:-x",
    `gh:${"a".repeat(64)}`,
    "x:1",
    "a".repeat(101),
  ];
  for (const id of bad) assert.equal(isWorkId(id), false, JSON.stringify(id));
  assert.equal(isWorkId(42), false);
  assert.equal(isWorkId(undefined), false);
});

test("a file name for an id is plain, the same each time, and different for different ids", () => {
  const t = newTaskId();
  assert.match(workIdFile(t), /^task_[0-9A-Z]{26}$/);
  assert.equal(workIdFile(`ion:${"A".repeat(26)}`), "A".repeat(26), "an Ion keeps the name it always had");
  assert.equal(workIdFile("gh:12"), "gh_12");
  const names = new Set(["task:" + "0".repeat(26), "ion:" + "0".repeat(26), "gh:12", "gh:12-1", "ghx:12"].map(workIdFile));
  assert.equal(names.size, 5);
  assert.throws(() => workIdFile("../x"), /not a work item id/);
  for (const n of names) assert.match(n, /^[\w.-]+$/);
});

test("a connector's items get its name in front, and only its own ids come back to it", () => {
  assert.equal(externalId("github-issues", "42"), "github-issues:42");
  assert.equal(itemOf("github-issues", "github-issues:42"), "42");
  assert.equal(itemOf("github-issues", "other:42"), undefined);
  assert.equal(itemOf("github", "github-issues:42"), undefined, "a prefix of the name isn't the name");
  assert.throws(() => externalId("task", "1"), /not a connector item id/);
  assert.throws(() => externalId("ion", "1"), /not a connector item id/);
  assert.throws(() => externalId("gh", "../1"), /not a connector item id/);
  assert.ok(isConnectorId("github-issues"));
  for (const n of ["task", "ion", "repo", "Gh", "g", "1gh", "a".repeat(25), "gh_x"]) assert.equal(isConnectorId(n), false, n);
  assert.equal(idTail("task:ABC"), "ABC");
});

test("new ULIDs are 26 characters and sort in the order they were made, even within a millisecond", () => {
  // Enough to carry across a byte of the random part more than once.
  const ids = Array.from({ length: 600 }, () => ulid(1_700_000_000_000));
  assert.equal(new Set(ids).size, 600);
  assert.deepEqual([...ids].sort(), ids);
  for (const i of ids) assert.match(i, /^[0-9A-HJKMNP-TV-Z]{26}$/);
  assert.ok(ulid(1_700_000_001_000) > ids.at(-1)!);
});
