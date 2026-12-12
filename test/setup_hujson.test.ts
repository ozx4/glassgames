import assert from "node:assert/strict";
import { test } from "node:test";
import { HujsonError, mergePolicyText, parseHujsonPolicy, scanTop, stripHujson, verifyMerge } from "../src/setup_hujson.ts";
import { mergePolicy, setPolicy, validatePolicy, type Api, type Fetch } from "../src/setup_tailscale.ts";

const WANT = { tag: "tag:glassgames", sources: ["a@github", "me@github"] };
const DATE = "2026-12-10";
const MARK = "// GlassGames shared studio (ggd setup, 2026-12-10)";

/** Shaped like Tailscale's default policy file: header comments, acls, ssh, a tests array, trailing commas. */
export const DEFAULT_POLICY = `// Example/default ACLs for unrestricted connections.
{
	// Declare static groups of users. Use autogroups for all users or users with a specific role.
	// "groups": {
	//   "group:example": ["alice@example.com", "bob@example.com"],
	// },

	// Define the tags which can be applied to devices and by which users.
	"tagOwners": {
		"tag:other": ["autogroup:admin"], // mine /* not a block */
	},

	/* Define access control lists for users, groups, autogroups, tags,
	   Tailscale IP addresses, and subnet ranges. */
	"acls": [
		// Allow all connections.
		{"action": "accept", "src": ["*"], "dst": ["*:*"]},
		{"action": "accept", "src": ["url//x"], "dst": ["http://example.com/*:80"]}, // "//" in a string
	],

	// Define users and devices that can use Tailscale SSH.
	"ssh": [
		{
			"action": "check",
			"src":    ["autogroup:member"],
			"dst":    ["autogroup:self"],
			"users":  ["autogroup:nonroot", "root"],
		},
	],

	"tests": [
		{"src": "other@github", "accept": ["tag:other:80"],},
	],
}
`;

/** Every original character is still there, in order: the merged text is the original with text only inserted. */
const onlyInsertions = (orig: string, merged: string): boolean => {
  let j = 0;
  for (const c of merged) if (j < orig.length && c === orig[j]) j++;
  return j === orig.length;
};

test("the scanner finds the top-level keys, and a // or /* inside a string is not a comment", () => {
  const { members } = scanTop(DEFAULT_POLICY);
  assert.deepEqual(members.map((m) => m.key), ["tagOwners", "acls", "ssh", "tests"]);
  const text = '{ "a": "x // y /* z", /* c */ "b": [1, 2,], // end\n "c": {"d": "q\\"//"} }';
  assert.deepEqual(scanTop(text).members.map((m) => m.key), ["a", "b", "c"]);
  assert.deepEqual(parseHujsonPolicy(text), { a: "x // y /* z", b: [1, 2], c: { d: 'q"//' } });
  assert.equal(stripHujson('["a,]", 1,]').trim(), '["a,]", 1]');
  assert.equal(parseHujsonPolicy("[1]"), undefined);
  assert.equal(parseHujsonPolicy('{"a": /* open'), undefined);
});

test("comments, block comments and trailing commas survive byte for byte; only text is inserted", () => {
  const r = mergePolicyText(DEFAULT_POLICY, WANT, DATE);
  assert.ok(onlyInsertions(DEFAULT_POLICY, r.text));
  for (const keep of ["// Example/default ACLs", "// mine /* not a block */", "/* Define access control lists", "// Allow all connections.", '"users":  ["autogroup:nonroot", "root"],\n', "// \"groups\": {"]) assert.ok(r.text.includes(keep), keep);
  // Inserted right after the opening bracket of each section, with the comment and the section's own indent (tabs here).
  assert.match(r.text, /"acls": \[\n\t\t\/\/ GlassGames shared studio \(ggd setup, 2026-12-10\)\n\t\t\{ "action": "accept", "src": \["a@github"\], "dst": \["tag:glassgames:22"\] \},\n/);
  assert.match(r.text, /"tagOwners": \{\n\t\t\/\/ GlassGames shared studio[^\n]*\n\t\t"tag:glassgames": \["autogroup:admin"\],\n/);
  assert.match(r.text, /"tests": \[\n\t\t\/\/ GlassGames[^\n]*\n\t\t\{ "src": "a@github", "accept": \["tag:glassgames:22"\] \},/);
  // No grants in this policy: acls style, and no grants section is created.
  assert.ok(!r.text.includes('"grants"'));
  assert.equal(r.added.filter((a) => a.section === "acls").length, 2);
  assert.equal(r.added.filter((a) => a.section === "ssh").length, 2);
  assert.equal(r.added.filter((a) => a.section === "tests").length, 2);
  // The result is the intended policy.
  assert.deepEqual((parseHujsonPolicy(r.text)!.acls as unknown[]).length, 4);
  assert.deepEqual(parseHujsonPolicy(r.text)!.groups, undefined);
});

test("a missing section is added as a top-level key after the opening brace, with the comment", () => {
  const text = `// header\n{\n  // keep\n  "acls": [\n    {"action": "accept", "src": ["*"], "dst": ["*:*"]}\n  ],\n}\n`;
  const r = mergePolicyText(text, WANT, DATE);
  assert.ok(onlyInsertions(text, r.text));
  assert.match(r.text, /^\/\/ header\n\{\n  \/\/ GlassGames shared studio \(ggd setup, 2026-12-10\)\n  "tagOwners": \{\n    "tag:glassgames": \["autogroup:admin"\],\n  \},\n  \/\/ GlassGames[^\n]*\n  "ssh": \[\n    \{ "action": "accept"/);
  const p = parseHujsonPolicy(r.text)!;
  assert.deepEqual(p.tagOwners, { "tag:glassgames": ["autogroup:admin"] });
  assert.equal((p.ssh as unknown[]).length, 2);
  assert.equal((p.acls as unknown[]).length, 3);
  // An empty section gets its entries and keeps its closing bracket on its own line.
  const empty = mergePolicyText('{\n  "acls": [],\n  "ssh": [],\n  "tagOwners": {}\n}', { tag: "tag:glassgames", sources: ["a@github"] }, DATE);
  assert.match(empty.text, /"acls": \[\n    \/\/ GlassGames[^\n]*\n    \{[^\n]*\},\n  \],/);
  assert.deepEqual(parseHujsonPolicy(empty.text)!.tagOwners, { "tag:glassgames": ["autogroup:admin"] });
});

test("the grants style keeps grants; a policy with neither adds no access section by style (the mergePolicy default)", () => {
  const text = '{\n  // g\n  "grants": [{"src": ["*"], "dst": ["*"], "ip": ["*"]}],\n  "acls": [{"action": "accept", "src": ["*"], "dst": ["*:*"]}],\n}';
  const r = mergePolicyText(text, { tag: "tag:glassgames", sources: ["a@github"] }, DATE);
  assert.ok(onlyInsertions(text, r.text));
  const p = parseHujsonPolicy(r.text)!;
  assert.equal((p.acls as unknown[]).length, 1, "acls untouched when the policy uses grants");
  assert.equal((p.grants as unknown[]).length, 2);
  assert.deepEqual((p.grants as unknown[])[0], { src: ["a@github"], dst: ["tag:glassgames"], ip: ["tcp:22"] });
  // On a single line the existing entry is kept on its own line after ours.
  assert.match(r.text, /"grants": \[\n    \/\/ GlassGames[^\n]*\n    \{ "src": \["a@github"\], "dst": \["tag:glassgames"\], "ip": \["tcp:22"\] \},\n    \{"src"/);
});

test("an acl that already covers a person (accept, the source, dst tag:22 or tag:*, case aside) means nothing is added", () => {
  for (const dst of ["TAG:glassgames:22", "tag:glassgames:*", "tag:glassgames:22"]) {
    const p = { tagOwners: { "tag:glassgames": ["x"] }, acls: [{ action: "accept", src: ["A@GitHub"], dst: [dst, "tag:o:1"] }], ssh: [{ action: "accept", src: ["a@github"], dst: ["tag:glassgames"], users: ["studio"] }] };
    assert.equal(mergePolicy(p, { tag: "tag:glassgames", sources: ["a@github"] }).added.length, 0, dst);
  }
  const notCovering = { acls: [{ action: "accept", src: ["a@github"], dst: ["tag:glassgames:80"] }], tagOwners: { "tag:glassgames": [] } };
  assert.deepEqual(mergePolicy(notCovering, { tag: "tag:glassgames", sources: ["a@github"] }).added.map((a) => a.section), ["acls", "ssh"]);
  assert.deepEqual(mergePolicy({ ...notCovering, acls: [{ action: "deny", src: ["a@github"], dst: ["tag:glassgames:22"] }] }, { tag: "tag:glassgames", sources: ["a@github"] }).added.map((a) => a.section), ["acls", "ssh"]);
  // On a commented file, text unchanged and no insertion.
  const text = '{\n  // c\n  "tagOwners": {"tag:glassgames": ["x"]},\n  "acls": [{"action": "accept", "src": ["a@github"], "dst": ["tag:glassgames:*"]}],\n  "ssh": [{"action": "accept", "src": ["a@github"], "dst": ["tag:glassgames"], "users": ["studio"]}],\n}';
  const r = mergePolicyText(text, { tag: "tag:glassgames", sources: ["a@github"] }, DATE);
  assert.equal(r.text, text);
  assert.equal(r.added.length, 0);
});

test("running twice adds nothing the second time", () => {
  const once = mergePolicyText(DEFAULT_POLICY, WANT, DATE);
  const twice = mergePolicyText(once.text, WANT, "2027-01-01");
  assert.equal(twice.added.length, 0);
  assert.equal(twice.text, once.text);
  // A new person adds only their own entries.
  const more = mergePolicyText(once.text, { ...WANT, sources: [...WANT.sources, "c@github"] }, DATE);
  assert.deepEqual(more.added.map((a) => a.section), ["acls", "tests", "ssh"]);
});

test("the tests array gets an entry per person, in the JSON merge too", () => {
  const p = JSON.parse('{"acls": [], "tests": [{"src": "x", "accept": ["tag:o:22"]}]}');
  const { next, added } = mergePolicy(p, WANT);
  assert.deepEqual((next.tests as unknown[]).slice(1), [{ src: "a@github", accept: ["tag:glassgames:22"] }, { src: "me@github", accept: ["tag:glassgames:22"] }]);
  assert.equal(added.filter((a) => a.section === "tests").length, 2);
  assert.equal(mergePolicy(next, WANT).added.length, 0);
  // No tests array: none is created.
  assert.equal(mergePolicy({ acls: [] }, WANT).next.tests, undefined);
});

test("the parse-equality check refuses a corrupt result", () => {
  const r = mergePolicyText(DEFAULT_POLICY, WANT, DATE);
  const { next } = mergePolicy(parseHujsonPolicy(DEFAULT_POLICY)!, WANT);
  verifyMerge(DEFAULT_POLICY, r.text, next, ["tagOwners", "acls", "ssh", "tests"]);
  const sections = ["tagOwners", "acls", "ssh", "tests"];
  assert.throws(() => verifyMerge(DEFAULT_POLICY, r.text.replace('"a@github"], "dst": ["tag:glassgames:22"]', '"b@github"], "dst": ["tag:glassgames:22"]'), next, sections), /differs from the intended policy in "acls"/);
  assert.throws(() => verifyMerge(DEFAULT_POLICY, r.text.replace('"acls": [', '"acls": [ ,'), next, sections), HujsonError);
  assert.throws(() => verifyMerge(DEFAULT_POLICY, r.text.replace("// Allow all connections.", ""), next, sections), /lost or changed/);
  assert.throws(() => verifyMerge(DEFAULT_POLICY, r.text + " }", next, sections), /does not parse/);
  assert.throws(() => verifyMerge(DEFAULT_POLICY, r.text.replace('"autogroup:admin"],\n', '"autogroup:admin", "x"],\n'), next, sections), /differs/);
  // A section that is not what it should be: refused, nothing built.
  assert.throws(() => mergePolicyText('{"acls": [], "ssh": "x"}', WANT, DATE), HujsonError);
  assert.throws(() => mergePolicyText("not a policy", WANT, DATE), /could not be read/);
});

test("validate and set send HuJSON text with its content type, and JSON objects as before", async () => {
  const seen: { ct: string; body?: string; ifMatch?: string }[] = [];
  const fetch: Fetch = async (_u, init) => {
    seen.push({ ct: init.headers["Content-Type"], body: init.body, ifMatch: init.headers["If-Match"] });
    return { status: 200, text: async () => "", headers: { get: () => null } };
  };
  const api: Api = { fetch, key: "k", tailnet: "-" };
  const r = mergePolicyText(DEFAULT_POLICY, WANT, DATE);
  await validatePolicy(api, r.text);
  await setPolicy(api, r.text, '"e1"');
  await validatePolicy(api, r.next);
  assert.deepEqual(seen.map((s) => s.ct), ["application/hujson", "application/hujson", "application/json"]);
  assert.equal(seen[1].body, r.text);
  assert.equal(seen[1].ifMatch, '"e1"');
  assert.deepEqual(JSON.parse(seen[2].body!), r.next);
});

const ONE = { tag: "tag:gg", sources: ["a@x.com"] };
const acl = (extra: Record<string, unknown>, dst = "tag:gg:22") => ({ tagOwners: { "tag:gg": ["x"] }, acls: [{ action: "accept", src: ["a@x.com"], dst: [dst], ...extra }], ssh: [{ action: "accept", src: ["a@x.com"], dst: ["tag:gg"], users: ["studio"] }] });

test("an acl covers only over TCP, without a posture condition, with a port form that includes 22", () => {
  const sections = (p: Record<string, unknown>) => mergePolicy(p, ONE).added.map((a) => a.section);
  assert.deepEqual(sections(acl({ proto: "udp" })), ["acls"]);
  assert.deepEqual(sections(acl({ proto: "icmp" })), ["acls"]);
  assert.deepEqual(sections(acl({ srcPosture: ["posture:x"] })), ["acls"]);
  for (const ok of [{}, { proto: "tcp" }, { proto: "TCP" }, { proto: "6" }]) assert.deepEqual(sections(acl(ok)), [], JSON.stringify(ok));
  for (const dst of ["tag:gg:22", "TAG:gg:*", "tag:gg:20-25", "tag:gg:22,80", "tag:gg:80,20-25"]) assert.deepEqual(sections(acl({}, dst)), [], dst);
  for (const dst of ["tag:gg:23", "tag:gg:80,443", "tag:gg:23-30", "tag:gg2:22", "tag:gg"]) assert.deepEqual(sections(acl({}, dst)), ["acls"], dst);
  // A grant with a posture condition doesn't cover either.
  const g = { tagOwners: { "tag:gg": ["x"] }, grants: [{ src: ["a@x.com"], dst: ["tag:gg"], ip: ["tcp:22"], srcPosture: ["posture:x"] }], ssh: acl({}).ssh };
  assert.deepEqual(sections(g), ["grants"]);
});

const CHECK = '{\n  "tagOwners": {"tag:gg": ["x"]},\n  "acls": [],\n  "ssh": [\n    {"action": "check", "src": ["a@x.com"], "dst": ["tag:gg"], "users": ["studio"]},\n  ],\n}';

test("an existing ssh check rule for the same src, dst and user covers it", () => {
  assert.equal(mergePolicyText(CHECK, ONE, DATE).added.some((a) => a.section === "ssh"), false);
});

test("new ssh rules go after the owner's (first match wins), with or without a trailing comma", () => {
  for (const owner of ['{"action": "check", "src": ["b@x.com"], "dst": ["tag:gg"], "users": ["studio"]},', '{"action": "check", "src": ["b@x.com"], "dst": ["tag:gg"], "users": ["studio"]} // none after']) {
    const text = `{\n  "tagOwners": {"tag:gg": ["x"]},\n  "acls": [],\n  "ssh": [\n    ${owner}\n  ],\n}`;
    const r = mergePolicyText(text, ONE, DATE);
    assert.ok(onlyInsertions(text, r.text));
    const ssh = parseHujsonPolicy(r.text)!.ssh as { action: string; src: string[] }[];
    assert.deepEqual(ssh.map((x) => x.src[0]), ["b@x.com", "a@x.com"], "the owner's rule stays first");
    assert.equal(ssh[0].action, "check");
    assert.match(r.text, /\n    \/\/ GlassGames[^\n]*\n    \{ "action": "accept", "src": \["a@x\.com"\]/);
  }
  // verifyMerge refuses an ssh section whose original rules were not kept first.
  assert.throws(() => verifyMerge('{"ssh": [{"a": 1}], "x": 1}', '{"ssh": [{"b": 2}, {"a": 1}], "x": 1}', { ssh: [{ a: 1 }, { b: 2 }], x: 1 }, ["ssh"]), /matched in order/);
});

test("a CRLF file gets CRLF lines, keeps every byte, and verifies", () => {
  const text = DEFAULT_POLICY.replace(/\n/g, "\r\n");
  const r = mergePolicyText(text, WANT, DATE);
  assert.ok(onlyInsertions(text, r.text));
  assert.ok(!/[^\r]\n/.test(r.text), "no bare LF anywhere");
  assert.match(r.text, /"acls": \[\r\n\t\t\/\/ GlassGames shared studio[^\r\n]*\r\n\t\t\{ "action"/);
  const missing = mergePolicyText('{\r\n  "acls": [],\r\n}', ONE, DATE);
  assert.ok(!/[^\r]\n/.test(missing.text));
  assert.equal(mergePolicyText(r.text, WANT, DATE).added.length, 0);
});
