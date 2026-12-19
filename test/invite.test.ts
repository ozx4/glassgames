import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { hostCommand, type HostDeps } from "../src/host.ts";
import type { Run, RunResult } from "../src/host_run.ts";
import { checkInvites, INVITE_CHECK_MS, inviteTick } from "../src/host_invite.ts";
import { hostDir, readState, writeState, type HostState } from "../src/host_state.ts";
import { startSupervisor } from "../src/host_supervisor.ts";
import type { Fetch } from "../src/setup_tailscale.ts";
import { knockHere } from "../src/bridge.ts";
import { applyPeople } from "../src/host.ts";
import { hashToken, openInvite, parseCode, peekCode, sealInvite, type InviteApi } from "../src/host_join.ts";

const KEY = "tskey-api-VERYSECRETKEY999";
const CODE = "abcDEF123_-xyz";
const URL = `https://login.tailscale.com/admin/invite/${CODE}`;
const NODE = "nABC123CNTRL";

interface Call {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: string;
}

/** A tailnet made of fakes: invites by id, who has accepted which, and a switch for each way the API can fail. */
function fakeTailscale() {
  const calls: Call[] = [];
  const invites = new Map<string, { accepted: boolean; login?: string }>();
  const s = { status: 200, createUrl: URL, down: false, n: 0 };
  /** Ids whose own read says 404 though the device's list still has them. */
  const hidden = new Set<string>();
  const fetch: Fetch = async (url, init) => {
    calls.push({ url, ...init });
    if (s.down) throw new Error("getaddrinfo ENOTFOUND api.tailscale.com");
    const reply = (status: number, body: unknown = "") => ({ status, text: async () => (typeof body === "string" ? body : JSON.stringify(body)), headers: { get: () => null } });
    if (s.status !== 200) return reply(s.status, { message: "nope" });
    if (init.method === "POST" && /\/device\/[^/]+\/device-invites$/.test(url)) {
      const id = `inv${++s.n}`;
      invites.set(id, { accepted: false });
      return reply(200, [{ id, inviteUrl: s.createUrl, accepted: false }]);
    }
    if (init.method === "GET" && /\/device\/[^/]+\/device-invites$/.test(url)) return reply(200, [...invites].map(([id, v]) => ({ id, accepted: v.accepted, ...(v.login !== undefined ? { acceptedBy: { id: "u1", loginName: v.login } } : {}) })));
    const m = /\/device-invites\/([^/]+)$/.exec(url);
    if (m && init.method === "GET") {
      const v = hidden.has(m[1]) ? undefined : invites.get(m[1]);
      return v ? reply(200, { id: m[1], accepted: v.accepted, ...(v.login !== undefined ? { acceptedBy: { id: "u1", loginName: v.login } } : {}) }) : reply(404);
    }
    if (m && init.method === "DELETE") return invites.delete(m[1]) ? reply(200) : reply(404);
    return reply(500);
  };
  return { fetch, calls, invites, hidden, s, accept: (id: string, login: string) => invites.set(id, { accepted: true, login }) };
}

/** A running studio on a temp home: fake Docker (with a node ID and a restart log), a fake gh, an owner's hub.json. */
function studio(o: { tailscale?: "online" | "login"; keyMode?: number; ghFails?: boolean; ghHas?: Record<string, string>; games?: unknown[] } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ggd-invite-"));
  const data = path.join(home, "data");
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, "bridge.token"), "x".repeat(43), { mode: 0o600 });
  const configFile = path.join(home, "hub.json");
  fs.writeFileSync(configFile, JSON.stringify({ people: { "owner@github": "owner" }, sources: [], project: { name: "G", refs: ["repo:g"], phases: [] }, github: "example-org/example-game", dataDir: data, ...(o.games ? { games: o.games } : {}) }));
  const keyFile = path.join(home, "ts.key");
  fs.writeFileSync(keyFile, `${KEY}\n`, { mode: o.keyMode ?? 0o600 });
  const calls: string[][] = [];
  const run: Run = async (cmd, args): Promise<RunResult> => {
    calls.push([cmd, ...args]);
    const ok = (out = ""): RunResult => ({ ok: true, out, err: "" });
    if (cmd === "gh" && args[1]?.endsWith("/permission")) return o.ghFails ? { ok: false, out: "", err: "HTTP 404: Not Found" } : ok(JSON.stringify({ permission: o.ghHas?.[args[1].split("/").at(-2)!] ?? "none" }));
    if (cmd === "gh") return o.ghFails ? { ok: false, out: "", err: "HTTP 404: Not Found" } : ok();
    if (cmd !== "docker") return ok();
    if (args[0] === "inspect") return ok(JSON.stringify([{ State: { Status: "running" }, Config: { Image: "glassgames:0.1.0", Labels: {} }, Image: "sha256:1" }]));
    if (args[0] === "exec") return ok(JSON.stringify(o.tailscale === "login" ? { BackendState: "NeedsLogin" } : { BackendState: "Running", Self: { ID: NODE, Online: true, DNSName: "glassgames.tail1.ts.net." } }));
    return ok("28");
  };
  const ts = fakeTailscale();
  const out: string[] = [];
  const now = { t: Date.parse("2026-12-10T12:00:00Z") };
  const deps: HostDeps = {
    run, fetch: ts.fetch, out: (l) => out.push(l), platform: "darwin", home, env: { XDG_CONFIG_HOME: path.join(home, "cfg") }, now: () => now.t, sleep: async () => undefined,
    tty: false, ask: async () => "", uid: 501, packaged: false, version: "0.1.0", context: { dir: () => "/src", hash: () => "h" }, mirrorRoot: path.join(home, "mirror"),
    service: { ensure: async () => "unchanged", probe: async () => ({ loaded: "running", running: true, answers: true, where: "x", logs: "x" }) },
    wait: { docker: 100, service: 100, login: 100, poll: 10 },
  };
  const dir = hostDir(deps.env, deps.home);
  const run1 = { image: "glassgames:0.1.0", platform: "darwin" as const, hostname: "glassgames", tags: ["tag:glassgames"], port: 8791, mirrorRoot: path.join(home, "mirror"), mirrorNames: ["g"], hubJson: path.join(dir, "hub.json"), tokenFile: path.join(data, "bridge.token") };
  writeState(dir, { enabled: true, people: { "owner@github": "owner" }, run: run1 });
  const o2 = { config: configFile };
  return { home, dir, configFile, keyFile, calls, run, ts, out, now, deps, o2, say: () => out.join("\n"), restarts: () => calls.filter((c) => c[0] === "docker" && (c[1] === "restart" || (c[1] === "exec" && c.includes("/run/hub/hub.json")))).length };
}

const sentLine = (t: { out: string[] }): string => t.out.find((l) => l.includes("install.sh"))!.trim();

test("an invite is created with the right method, path, body and auth, kept as pending with the key file's path (never the key), and the line to send is printed", async () => {
  const t = studio();
  assert.equal(await hostCommand(["invite", "dev"], { link: true, ...t.o2, email: "alex@example.com", github: "alex-dev", tailscaleApiKeyFile: t.keyFile }, t.deps), 0, t.say());
  const post = t.ts.calls.find((c) => c.method === "POST")!;
  assert.equal(post.url, `https://api.tailscale.com/api/v2/device/${NODE}/device-invites`);
  assert.deepEqual(JSON.parse(post.body!), [{ multiUse: false, allowExitNode: false, email: "alex@example.com" }]);
  assert.equal(post.headers.Authorization, `Bearer ${KEY}`);
  assert.equal(t.ts.calls.length, 1, "one call");
  // Pending, with the role and who it is for; the key's path is kept, the key is not.
  const s = readState(t.dir);
  assert.deepEqual(s.invites, [{ id: "inv1", role: "dev", email: "alex@example.com", github: "alex-dev", created: "2026-12-10T12:00:00.000Z", device: NODE }]);
  assert.equal(s.apiKeyFile, t.keyFile);
  // The line, and the Windows form, carry the host, the repo and the invite; the repo invite went out as push.
  assert.equal(sentLine(t), `curl -fsSL https://glassgames.dev/install.sh | sh -s -- --join glassgames --repo example-org/example-game --invite ${URL}`);
  assert.match(t.say(), /irm https:\/\/glassgames\.dev\/install\.ps1\)\)\) --join glassgames --repo example-org\/example-game --invite https:\/\/login\.tailscale\.com\/admin\/invite\//);
  assert.deepEqual(t.calls.find((c) => c[0] === "gh" && c.includes("PUT")), ["gh", "api", "-X", "PUT", "repos/example-org/example-game/collaborators/alex-dev", "-f", "permission=push"]);
  assert.match(t.say(), /ends every session/);
  assert.match(t.say(), /Anyone who holds the link can accept it and gets this role/);
  assert.ok(!/Warning: an owner/.test(t.say()), "no owner warning for a dev");
  assert.match(t.say(), /Add these yourself/, "a new person may need the policy lines");
  // No email: nothing in the body but the flags. The key never appears in anything said, run or kept.
  await hostCommand(["invite", "viewer"], { ...t.o2, link: true }, t.deps);
  assert.deepEqual(JSON.parse(t.ts.calls.filter((c) => c.method === "POST")[1].body!), [{ multiUse: false, allowExitNode: false }], "the kept key file is reused");
  for (const dump of [t.say(), JSON.stringify(t.calls), fs.readFileSync(path.join(t.dir, "state.json"), "utf8")]) assert.ok(!dump.includes(KEY));
});

test("the GitHub invite follows the role: push for a dev, pull for a viewer, none for an owner; a refused one doesn't lose the Tailscale invite", async () => {
  const t = studio();
  const perm = (): string[] => t.calls.filter((c) => c[0] === "gh" && c.includes("PUT")).map((c) => c.at(-1)!);
  await hostCommand(["invite", "viewer"], { link: true, ...t.o2, github: "v-user", tailscaleApiKeyFile: t.keyFile }, t.deps);
  await hostCommand(["invite", "owner"], { link: true, ...t.o2, github: "o-user" }, t.deps);
  assert.deepEqual(perm(), ["permission=pull"]);
  assert.match(t.say(), /owner has the repo already/);
  const f = studio({ ghFails: true });
  assert.equal(await hostCommand(["invite", "dev"], { link: true, ...f.o2, github: "x-user", tailscaleApiKeyFile: f.keyFile }, f.deps), 0);
  assert.match(f.say(), /GitHub refused the repo invite for x-user/);
  assert.equal(readState(f.dir).invites?.length, 1, "kept");
  assert.ok(sentLine(f).includes(URL));
});

test("bad input is refused before anything is sent: role, email, GitHub name, an invite link that isn't Tailscale's, a studio that isn't up", async () => {
  const t = studio();
  const go = (pos: string[], o: object = {}) => hostCommand(pos, { ...t.o2, tailscaleApiKeyFile: t.keyFile, link: true, ...o }, t.deps);
  await assert.rejects(go(["invite", "boss"]), /role/);
  await assert.rejects(go(["invite"]), /role/);
  await assert.rejects(go(["invite", "dev"], { email: "not an email" }), /isn't an email/);
  await assert.rejects(go(["invite", "dev"], { github: "-bad" }), /GitHub username/);
  await assert.rejects(hostCommand(["invite", "dev"], { ...t.o2, link: true }, t.deps), /API key file is needed/);
  assert.equal(t.ts.calls.length, 0);
  // The API answers with a link that isn't Tailscale's invite page: refused, nothing recorded.
  for (const bad of ["https://evil.example/admin/invite/abcdef", "http://login.tailscale.com/admin/invite/abcdef", "https://login.tailscale.com/admin/invite/ab", "https://login.tailscale.com/admin/invite/abc/../def", "javascript:alert(1)"]) {
    t.ts.s.createUrl = bad;
    await assert.rejects(go(["invite", "dev"]), /wasn't an invite/, bad);
  }
  assert.equal(readState(t.dir).invites, undefined);
  // The studio must be up and signed in to Tailscale.
  const login = studio({ tailscale: "login" });
  await assert.rejects(hostCommand(["invite", "dev"], { link: true, ...login.o2, tailscaleApiKeyFile: login.keyFile }, login.deps), /Tailscale isn't signed in/);
  assert.equal(login.ts.calls.length, 0);
  const down = studio();
  down.deps.run = async (cmd, args) => (cmd === "docker" && args[0] === "info" ? { ok: false, out: "", err: "Cannot connect" } : down.run(cmd, args));
  await assert.rejects(hostCommand(["invite", "dev"], { link: true, ...down.o2, tailscaleApiKeyFile: down.keyFile }, down.deps), /Docker isn't reachable/);
});

test("Tailscale refusing the key says it must be a user key (an OAuth client can't), and a network failure is a plain sentence", async () => {
  const t = studio();
  t.ts.s.status = 403;
  await assert.rejects(hostCommand(["invite", "dev"], { link: true, ...t.o2, tailscaleApiKeyFile: t.keyFile }, t.deps), /HTTP 403.*user API key.*OAuth client/);
  assert.equal(readState(t.dir).apiKeyFile, undefined, "a key that failed isn't kept");
  t.ts.s.status = 200;
  t.ts.s.down = true;
  await assert.rejects(hostCommand(["invite", "dev"], { link: true, ...t.o2, tailscaleApiKeyFile: t.keyFile }, t.deps), /didn't answer/);
});

test("a key file other users can read is warned about; an unreadable or empty one is said without its contents", async () => {
  const t = studio({ keyMode: 0o644 });
  await hostCommand(["invite", "dev"], { link: true, ...t.o2, tailscaleApiKeyFile: t.keyFile }, t.deps);
  assert.match(t.say(), /Warning: .*can be read by other users/);
  await assert.rejects(hostCommand(["invite", "dev"], { link: true, ...t.o2, tailscaleApiKeyFile: path.join(t.home, "none") }, t.deps), /can't read the Tailscale API key file/);
  fs.writeFileSync(path.join(t.home, "empty"), "\n");
  await assert.rejects(hostCommand(["invite", "dev"], { link: true, ...t.o2, tailscaleApiKeyFile: path.join(t.home, "empty") }, t.deps), /is empty/);
});

test("an accepted invite adds the login with the role, applies it to the running studio, and drops the pending entry; status and list both look", async () => {
  const t = studio();
  await hostCommand(["invite", "dev"], { link: true, ...t.o2, tailscaleApiKeyFile: t.keyFile }, t.deps);
  await hostCommand(["invite", "viewer"], { ...t.o2, link: true }, t.deps);
  t.out.length = 0;
  // Not accepted yet: one GET each, nothing changes.
  await hostCommand(["invite", "list"], t.o2, t.deps);
  const gets = t.ts.calls.filter((c) => c.method === "GET");
  assert.deepEqual(gets.map((g) => g.url.split("/").at(-1)), ["inv1", "inv2"], "one GET per pending invite");
  assert.ok(gets.every((g) => g.headers.Authorization === `Bearer ${KEY}`));
  assert.match(t.say(), /inv1\tdev/);
  assert.match(t.say(), /inv2\tviewer/);
  assert.deepEqual(readState(t.dir).people, { "owner@github": "owner" });
  const restarts = t.restarts();
  // Accepted by someone whose login Tailscale spells with capitals.
  t.ts.accept("inv1", "Alex@Example.com");
  t.out.length = 0;
  await hostCommand(["status"], t.o2, t.deps);
  const s = readState(t.dir);
  assert.deepEqual(s.people, { "owner@github": "owner", "alex@example.com": "dev" });
  assert.deepEqual(s.invites?.map((i) => i.id), ["inv2"], "the accepted one is dropped, the other stays");
  assert.equal(t.restarts(), restarts + 1, "applied the way people add applies it");
  assert.match(t.say(), /alex@example\.com accepted the invite and may join as dev/);
  assert.match(t.say(), /Applied to the running studio \(nobody's session ended\)/);
  assert.match(t.say(), /Add these yourself/);
  assert.match(t.say(), /invites\s+1 pending/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(t.dir, "hub.json"), "utf8")).people["alex@example.com"], "dev", "the container's config has them");
  // The other: list lets it in too, and then nothing is pending.
  t.ts.accept("inv2", "sam@example.com");
  await hostCommand(["invite", "list"], t.o2, t.deps);
  assert.equal(readState(t.dir).people["sam@example.com"], "viewer");
  assert.equal(readState(t.dir).invites, undefined);
  assert.match(t.say(), /No invites waiting/);
});

test("an accepted invite never lowers the role the person has", async () => {
  const t = studio();
  await hostCommand(["invite", "viewer"], { link: true, ...t.o2, tailscaleApiKeyFile: t.keyFile }, t.deps);
  t.ts.accept("inv1", "owner@github");
  await hostCommand(["invite", "list"], t.o2, t.deps);
  assert.equal(readState(t.dir).people["owner@github"], "owner");
});

test("a 404 doesn't drop the invite: it is marked unknown, said once, shown in list, and dropped only by revoke", async () => {
  const t = studio();
  await hostCommand(["invite", "dev"], { link: true, ...t.o2, tailscaleApiKeyFile: t.keyFile }, t.deps);
  t.ts.invites.clear(); // a key from another tailnet, or an invite Tailscale deleted
  t.out.length = 0;
  await hostCommand(["invite", "list"], t.o2, t.deps);
  assert.equal(readState(t.dir).invites?.length, 1, "kept");
  assert.equal(readState(t.dir).invites![0].unknownSince, "2026-12-10T12:00:00.000Z");
  assert.equal(t.out.filter((l) => /doesn't know invite inv1/.test(l)).length, 1);
  assert.match(t.say(), /Tailscale doesn't know this invite anymore \(no longer checked after 7 days\): ggd host invite revoke inv1 drops it/);
  t.out.length = 0;
  await hostCommand(["invite", "list"], t.o2, t.deps);
  assert.equal(t.out.filter((l) => /doesn't know invite inv1/.test(l)).length, 0, "said once");
  await hostCommand(["invite", "revoke", "inv1"], t.o2, t.deps);
  assert.equal(readState(t.dir).invites, undefined);
});

test("an invite Tailscale hasn't known for 7 days is no longer asked about, and stays listed until revoked", async () => {
  const t = studio();
  await hostCommand(["invite", "dev"], { link: true, ...t.o2, tailscaleApiKeyFile: t.keyFile }, t.deps);
  t.ts.invites.clear();
  await hostCommand(["invite", "list"], t.o2, t.deps);
  const asked = () => t.ts.calls.filter((c) => c.method === "GET" && c.url.endsWith("/device-invites/inv1")).length;
  const before = asked();
  t.now.t += 6 * 24 * 3600_000;
  await hostCommand(["invite", "list"], t.o2, t.deps);
  assert.equal(asked(), before + 1, "still asked within the week");
  t.now.t += 2 * 24 * 3600_000;
  await hostCommand(["invite", "list"], t.o2, t.deps);
  assert.equal(asked(), before + 1, "not asked after it");
  assert.equal(readState(t.dir).invites?.length, 1, "still listed");
});

test("after a 404 the device's own invite list is tried: an accepted invite listed there lets its login in", async () => {
  const t = studio();
  await hostCommand(["invite", "dev"], { link: true, ...t.o2, tailscaleApiKeyFile: t.keyFile }, t.deps);
  t.ts.accept("inv1", "lee@example.com");
  t.ts.hidden.add("inv1");
  await hostCommand(["invite", "list"], t.o2, t.deps);
  assert.ok(t.ts.calls.some((c) => c.method === "GET" && c.url === `https://api.tailscale.com/api/v2/device/${NODE}/device-invites`));
  assert.equal(readState(t.dir).people["lee@example.com"], "dev");
  assert.equal(readState(t.dir).invites, undefined);
});

test("accepted with no login is kept and retried; a login that arrives later is added", async () => {
  const t = studio();
  await hostCommand(["invite", "dev"], { link: true, ...t.o2, tailscaleApiKeyFile: t.keyFile }, t.deps);
  t.ts.invites.set("inv1", { accepted: true });
  await hostCommand(["invite", "list"], t.o2, t.deps);
  assert.equal(readState(t.dir).invites?.length, 1);
  t.ts.accept("inv1", "kim@example.com");
  await hostCommand(["invite", "list"], t.o2, t.deps);
  assert.equal(readState(t.dir).people["kim@example.com"], "dev");
});

test("an owner invite warns and suggests dev; any invite says the link works for whoever holds it", async () => {
  const t = studio();
  await hostCommand(["invite", "owner"], { link: true, ...t.o2, tailscaleApiKeyFile: t.keyFile }, t.deps);
  assert.match(t.say(), /Warning: an owner can do everything.*whoever opens this link becomes one.*use dev/);
  assert.match(t.say(), /Anyone who holds the link/);
});

test("when the login that accepted differs from the email the invite was for, a warning names both; the same login doesn't warn", async () => {
  const t = studio();
  await hostCommand(["invite", "dev"], { link: true, ...t.o2, email: "alex@example.com", tailscaleApiKeyFile: t.keyFile }, t.deps);
  await hostCommand(["invite", "dev"], { link: true, ...t.o2, email: "sam@example.com" }, t.deps);
  t.ts.accept("inv1", "someone-else@github");
  t.ts.accept("inv2", "Sam@Example.com");
  t.out.length = 0;
  await hostCommand(["invite", "list"], t.o2, t.deps);
  assert.match(t.say(), /warning: the invite was for alex@example\.com but someone-else@github accepted it/);
  assert.ok(!/was for sam@example/.test(t.say()));
  assert.equal(readState(t.dir).people["someone-else@github"], "dev", "a warning, not a refusal");
});

test("status shows the policy lines once after an invite let someone in (the service can't print them)", async () => {
  const t = studio();
  await hostCommand(["invite", "dev"], { link: true, ...t.o2, tailscaleApiKeyFile: t.keyFile }, t.deps);
  t.ts.accept("inv1", "pat@example.com");
  // What the service does: accepts and logs, applies, prints nothing else.
  const logs: string[] = [];
  await inviteTick({ dir: t.dir, fetch: t.ts.fetch, now: () => t.now.t, memo: {}, log: (l) => logs.push(l), apply: async () => undefined });
  assert.match(logs[0], /pat@example\.com accepted the invite and may join as dev; the tailnet policy may need them: ggd host status prints the lines/);
  assert.equal(readState(t.dir).policyDue, true);
  t.out.length = 0;
  await hostCommand(["status"], t.o2, t.deps);
  assert.match(t.say(), /Add these yourself[\s\S]*pat@example\.com/);
  assert.equal(readState(t.dir).policyDue, undefined);
  t.out.length = 0;
  await hostCommand(["status"], t.o2, t.deps);
  assert.ok(!/Add these yourself/.test(t.say()), "once");
});

test("a login that fails validLogin is refused: nobody is added, the entry is dropped, the reason is one line", async () => {
  const t = studio();
  await hostCommand(["invite", "dev"], { link: true, ...t.o2, tailscaleApiKeyFile: t.keyFile }, t.deps);
  const restarts = t.restarts();
  for (const login of ["two words@example.com", "a,b@example.com", "x=y@example.com", "tag:evil", "x".repeat(101), "bad\u001b[31m@example.com"]) {
    t.ts.accept("inv1", login);
    writeState(t.dir, { ...readState(t.dir), invites: [{ id: "inv1", role: "dev", created: "" }] });
    t.out.length = 0;
    await hostCommand(["invite", "list"], t.o2, t.deps);
    assert.deepEqual(Object.keys(readState(t.dir).people), ["owner@github"], login);
    assert.equal(readState(t.dir).invites, undefined, login);
    assert.match(t.say(), /isn't a login ggd can list/, login);
    assert.ok(!t.say().includes("\u001b"), "no control character reaches the terminal");
  }
  assert.equal(t.restarts(), restarts, "nothing applied");
  // A reply that says accepted but names nobody is no one either.
  const bare = studio();
  await hostCommand(["invite", "dev"], { link: true, ...bare.o2, tailscaleApiKeyFile: bare.keyFile }, bare.deps);
  bare.ts.invites.set("inv1", { accepted: true, login: "" });
  await hostCommand(["invite", "list"], bare.o2, bare.deps);
  assert.deepEqual(Object.keys(readState(bare.dir).people), ["owner@github"]);
  assert.equal(readState(bare.dir).invites, undefined, "an empty login is a present, invalid one: dropped");
});

test("revoke deletes the invite at Tailscale and forgets it; list shows what is waiting", async () => {
  const t = studio();
  await hostCommand(["invite", "dev"], { link: true, ...t.o2, email: "a@example.com", github: "a-user", tailscaleApiKeyFile: t.keyFile }, t.deps);
  t.out.length = 0;
  await hostCommand(["invite", "list"], t.o2, t.deps);
  assert.match(t.say(), /^inv1\tdev\ta@example\.com\tgithub a-user\tsent 2026-12-10 12:00/);
  await hostCommand(["invite", "revoke", "inv1"], t.o2, t.deps);
  const del = t.ts.calls.find((c) => c.method === "DELETE")!;
  assert.equal(del.url, "https://api.tailscale.com/api/v2/device-invites/inv1");
  assert.equal(del.headers.Authorization, `Bearer ${KEY}`);
  assert.equal(readState(t.dir).invites, undefined);
  assert.equal(readState(t.dir).apiKeyFile, t.keyFile, "the key file stays kept");
  await assert.rejects(hostCommand(["invite", "revoke"], t.o2, t.deps), /ggd host invite/);
  t.ts.s.status = 403;
  await assert.rejects(hostCommand(["invite", "revoke", "inv9"], t.o2, t.deps), /HTTP 403/);
  const sent = t.ts.calls.length;
  await assert.rejects(hostCommand(["invite", "revoke", "../x"], t.o2, t.deps), /isn't an invite id/);
  assert.equal(t.ts.calls.length, sent, "an id with a slash never reaches a URL");
});

test("host up keeps the pending invites and the key file's path (the state it writes is rebuilt, so they must be carried)", async () => {
  const t = studio();
  await hostCommand(["invite", "dev"], { link: true, ...t.o2, tailscaleApiKeyFile: t.keyFile }, t.deps);
  const before = readState(t.dir);
  fs.mkdirSync(path.join(t.home, "data"), { recursive: true });
  // writeState through the people command keeps them too.
  await hostCommand(["people", "add", "z@github", "dev"], t.o2, t.deps);
  const after = readState(t.dir);
  assert.deepEqual(after.invites, before.invites);
  assert.equal(after.apiKeyFile, before.apiKeyFile);
  // A malformed state file lets nobody in and keeps nothing odd.
  fs.writeFileSync(path.join(t.dir, "state.json"), JSON.stringify({ enabled: true, people: {}, apiKeyFile: "relative/key", invites: [{ id: "../x", role: "dev" }, { id: "ok1", role: "god" }, "x"] }));
  const bad = readState(t.dir);
  assert.equal(bad.apiKeyFile, undefined);
  assert.equal(bad.invites, undefined);
});

// ---------- the supervisor ----------

function tickDeps(t: ReturnType<typeof studio>, extra: Partial<Parameters<typeof inviteTick>[0]> = {}) {
  const logs: string[] = [];
  const applied: HostState[] = [];
  const memo = {};
  return { logs, applied, d: { dir: t.dir, fetch: t.ts.fetch, now: () => t.now.t, memo, log: (l: string) => logs.push(l), apply: async (s: HostState) => void applied.push(s), ...extra } };
}

test("the supervisor looks at invites only when some are pending and a key file is kept, at most every 2 minutes, one GET per pending invite", async () => {
  const t = studio();
  const k = tickDeps(t);
  // Nothing pending, no key: no call.
  await inviteTick(k.d);
  writeState(t.dir, { ...readState(t.dir), invites: [{ id: "inv1", role: "dev", created: "" }] });
  await inviteTick(k.d);
  assert.equal(t.ts.calls.length, 0, "pending but no key file kept");
  writeState(t.dir, { ...readState(t.dir), apiKeyFile: t.keyFile });
  t.ts.invites.set("inv1", { accepted: false });
  await inviteTick(k.d);
  assert.equal(t.ts.calls.length, 1);
  assert.equal(t.ts.calls[0].method, "GET");
  // Every minute the service ticks, but a look is at most every two minutes.
  t.now.t += 60_000;
  await inviteTick(k.d);
  assert.equal(t.ts.calls.length, 1, "a minute later: no call");
  t.now.t += INVITE_CHECK_MS - 60_000;
  await inviteTick(k.d);
  assert.equal(t.ts.calls.length, 2, "two minutes later: one more");
  // Accepted: added, applied through the caller, and the log line says it.
  t.ts.accept("inv1", "pat@example.com");
  t.now.t += INVITE_CHECK_MS;
  await inviteTick(k.d);
  assert.deepEqual(readState(t.dir).people["pat@example.com"], "dev");
  assert.equal(k.applied.length, 1);
  assert.deepEqual(k.logs, ["invites: pat@example.com accepted the invite and may join as dev; the tailnet policy may need them: ggd host status prints the lines"]);
  // Nothing pending any more: no more calls.
  const n = t.ts.calls.length;
  t.now.t += INVITE_CHECK_MS;
  await inviteTick(k.d);
  assert.equal(t.ts.calls.length, n);
});

test("the supervisor survives API errors and an unreadable key: one log line each, the same one not repeated, never thrown", async () => {
  const t = studio();
  writeState(t.dir, { ...readState(t.dir), apiKeyFile: t.keyFile, invites: [{ id: "inv1", role: "dev", created: "" }, { id: "inv2", role: "viewer", created: "" }] });
  const k = tickDeps(t);
  t.ts.s.down = true;
  await inviteTick(k.d); // does not throw
  assert.equal(k.logs.length, 1, "two failing reads, one line");
  assert.match(k.logs[0], /^invites: couldn't read 2 pending invites: Tailscale didn't answer/);
  t.now.t += INVITE_CHECK_MS;
  await inviteTick(k.d);
  assert.equal(k.logs.length, 1, "the same complaint isn't logged every two minutes");
  t.ts.s.down = false;
  t.ts.s.status = 401;
  t.now.t += INVITE_CHECK_MS;
  await inviteTick(k.d);
  assert.match(k.logs[1], /HTTP 401.*user API key/);
  // The key file goes away: one line, not an exception.
  fs.rmSync(t.keyFile);
  t.now.t += INVITE_CHECK_MS;
  await inviteTick(k.d);
  assert.match(k.logs[2], /^invites: check failed: can't read the Tailscale API key file/);
  assert.ok(!k.logs.join("\n").includes(KEY));
  // An apply that throws is saved-but-not-applied, said in a line.
  fs.writeFileSync(t.keyFile, `${KEY}\n`, { mode: 0o600 });
  t.ts.s.status = 200;
  t.ts.accept("inv1", "pat@example.com");
  t.now.t += INVITE_CHECK_MS;
  const f = tickDeps(t, { apply: async () => { throw new Error("hub.json is gone"); } });
  await inviteTick({ ...f.d, now: () => t.now.t });
  assert.equal(readState(t.dir).people["pat@example.com"], "dev");
  assert.ok(f.logs.some((l) => /saved but not applied yet \(hub\.json is gone\)/.test(l)));
});

test("checkInvites does nothing without pending invites or a key file", async () => {
  const t = studio();
  const k = tickDeps(t);
  assert.deepEqual(await checkInvites(k.d), { checked: 0, accepted: [], failed: false });
  assert.equal(t.ts.calls.length, 0);
});

test("the running service checks invites on its own timer, once in two minutes however often it ticks, and applies an accepted one (said in the log)", async () => {
  const t = studio();
  writeState(t.dir, { ...readState(t.dir), apiKeyFile: t.keyFile, invites: [{ id: "inv1", role: "dev", created: "" }] });
  t.ts.invites.set("inv1", { accepted: false });
  const logs: string[] = [];
  const timer = startSupervisor({ dir: t.dir, run: t.run, fetch: t.ts.fetch, config: t.configFile, log: (l) => logs.push(l), intervalMs: 15, now: () => t.now.t });
  try {
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(t.ts.calls.length, 1, "many ticks, one look");
    t.ts.accept("inv1", "pat@example.com");
    t.now.t += INVITE_CHECK_MS;
    await new Promise((r) => setTimeout(r, 150));
  } finally {
    clearInterval(timer);
  }
  assert.equal(readState(t.dir).people["pat@example.com"], "dev");
  assert.equal(readState(t.dir).invites, undefined);
  assert.ok(logs.some((l) => /^invites: pat@example\.com accepted the invite and may join as dev; the tailnet policy may need them/.test(l)), logs.join("|"));
  assert.ok(logs.some((l) => /^host: Applied to the running studio \(nobody's session ended\)/.test(l)), logs.join("|"));
  assert.ok(!logs.some((l) => /Add these yourself/.test(l)), "no policy lines in a log");
  assert.equal(t.restarts(), 1);
  // The container's own checks went on beside it.
  assert.ok(t.calls.some((c) => c[0] === "docker" && c[1] === "info"));
});

// ---------- invite codes and join requests ----------

function fakeBox() {
  const puts: { id: string; box: string; revokeHash: string; ttl: number }[] = [];
  const revoked: string[] = [];
  return {
    puts,
    revoked,
    api: {
      put: async (id: string, box: string, revokeHash: string, ttl: number) => (puts.push({ id, box, revokeHash, ttl }), { expires: Math.floor(Date.parse("2026-12-10T12:00:00Z") / 1000) + ttl }),
      get: async () => undefined,
      revoke: async (id: string) => void revoked.push(id),
    },
  };
}

test("ggd host invite makes a code that lets someone ask, keeping only its id and a hash here; requests, approve and deny answer them", async () => {
  const t = studio();
  const box = fakeBox();
  const deps = { ...t.deps, invites: box.api };
  t.out.length = 0;
  assert.equal(await hostCommand(["invite"], { ...t.o2, json: true }, deps), 0, t.say());
  const made = JSON.parse(t.out.at(-1)!).invite;
  assert.match(made.code, /^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){3}$/);
  assert.equal(made.role, "dev", "dev unless the host says otherwise");
  assert.equal(made.line, `ggd join ${made.code}`);
  assert.match(made.prompt, /glassgames\.dev\/ggd-agents-join with invite code /);
  assert.equal(made.share, false, "no API key kept: no share link");
  assert.equal(box.puts[0].ttl, 86_400, "good for a day by default");
  const kept = readState(t.dir).codes![0];
  assert.equal(kept.id, made.id);
  assert.ok(!JSON.stringify(readState(t.dir)).includes(made.code.replace(/-/g, "").slice(6)), "the code's secret part isn't kept");
  // the box opens with the code and says where the studio is, never who may come in
  const code = parseCode(made.code)!;
  const p = openInvite(code, box.puts[0].box);
  assert.deepEqual([p.studio, p.tailnet, p.repo, p.role], ["glassgames", "tail1.ts.net", "example-org/example-game", "dev"]);
  assert.equal(kept.tokenHash, hashToken(p.token));
  // a knock comes in through the bridge, and is listed
  knockHere({ token: p.token, login: "sam@example.com", name: "Sam", machine: "sams-laptop", os: "macOS" }, t.dir, Math.floor(t.now.t / 1000), () => undefined);
  t.out.length = 0;
  await hostCommand(["requests"], { ...t.o2, json: true }, deps);
  const [req] = JSON.parse(t.out.at(-1)!).requests;
  assert.deepEqual([req.kind, req.login, req.machine, req.os, req.role], ["person", "sam@example.com", "sams-laptop", "macOS", "dev"]);
  assert.match(req.check, /^[0-9A-Z]{4}$/);
  assert.deepEqual(readState(t.dir).people, { "owner@github": "owner" }, "nobody in yet");
  await assert.rejects(hostCommand(["approve", req.id], { ...t.o2, check: "ZZZZ" }, deps), /check value doesn't match/, "a wrong check refuses");
  assert.deepEqual(readState(t.dir).people, { "owner@github": "owner" }, "and lets nobody in");
  // approved: let in, applied to the running studio, the box gone from glassgames.dev
  const before = t.restarts();
  t.out.length = 0;
  await hostCommand(["approve", req.id], { ...t.o2, json: true, check: req.check.toLowerCase() }, deps);
  assert.deepEqual(JSON.parse(t.out.at(-1)!), { approved: { id: req.id, key: "sam@example.com", role: "dev" } });
  assert.equal(readState(t.dir).people["sam@example.com"], "dev");
  assert.equal(t.restarts(), before + 1, "applied");
  assert.ok(!t.calls.some((c) => c[0] === "docker" && c[1] === "restart"), "without a restart");
  assert.deepEqual(box.revoked, [made.id]);
  await assert.rejects(hostCommand(["approve", req.id], t.o2, deps), /already approved/);
  await assert.rejects(hostCommand(["approve", "nope"], t.o2, deps), /ggd host approve ID/);
});

test("GitHub access rides on a code or an approval only when the host names the person's GitHub user: push for a dev, pull for a viewer, nothing otherwise", async () => {
  const t = studio();
  const box = fakeBox();
  const deps = { ...t.deps, invites: box.api };
  const gh = () => t.calls.filter((c) => c[0] === "gh" && c.includes("PUT")).map((c) => c.slice(4).join(" "));
  // a code with no GitHub user sends nothing to GitHub
  await hostCommand(["invite", "dev"], { ...t.o2, json: true }, deps);
  assert.deepEqual(gh(), []);
  // a code with one: the invite goes out at once, as push for a dev and pull for a viewer
  t.out.length = 0;
  await hostCommand(["invite", "viewer"], { ...t.o2, json: true, github: "view-user" }, deps);
  assert.deepEqual(gh(), ["repos/example-org/example-game/collaborators/view-user -f permission=pull"]);
  assert.deepEqual(JSON.parse(t.out.at(-1)!).invite.github, { user: "view-user", repo: "example-org/example-game", permission: "pull" });
  // approving a request: nothing without --github, the right permission with it, and the answer says what was sent
  const made = JSON.parse(t.out.at(-1)!).invite;
  const p = openInvite(parseCode(made.code)!, box.puts.at(-1)!.box);
  knockHere({ token: p.token, login: "sam@example.com", name: "Sam", machine: "sams-laptop", os: "macOS" }, t.dir, Math.floor(t.now.t / 1000), () => undefined);
  t.out.length = 0;
  await hostCommand(["requests"], { ...t.o2, json: true }, deps);
  const [req] = JSON.parse(t.out.at(-1)!).requests;
  await assert.rejects(hostCommand(["approve", req.id], { ...t.o2, json: true, check: req.check, github: "-bad" }, deps), /GitHub username/);
  assert.deepEqual(readState(t.dir).people, { "owner@github": "owner" }, "a bad name is refused before anyone is let in");
  const before = gh().length;
  t.out.length = 0;
  await hostCommand(["approve", req.id], { ...t.o2, json: true, check: req.check, role: "viewer", github: "sam-dev" }, deps);
  assert.deepEqual(gh().slice(before), ["repos/example-org/example-game/collaborators/sam-dev -f permission=pull"], "the approved role decides the permission");
  assert.deepEqual(JSON.parse(t.out.at(-1)!).approved.github, { user: "sam-dev", repo: "example-org/example-game", permission: "pull" });
  assert.equal(readState(t.dir).people["sam@example.com"], "viewer");
});

test("--game picks the repo the GitHub invite goes to (the first game by default); a game without GitHub refuses before anything is made or let in", async () => {
  const games = [{ id: "alpha", name: "Alpha", github: "example-org/alpha" }, { id: "beta", name: "Beta", github: "example-org/beta" }, { id: "solo", name: "Solo" }];
  const t = studio({ games });
  const box = fakeBox();
  const deps = { ...t.deps, invites: box.api };
  const puts = () => t.calls.filter((c) => c[0] === "gh" && c.includes("PUT")).map((c) => c[4]);
  await hostCommand(["invite", "dev"], { ...t.o2, json: true, github: "sam-dev" }, deps);
  assert.deepEqual(puts(), ["repos/example-org/alpha/collaborators/sam-dev"], "the first game by default");
  await hostCommand(["invite", "dev"], { ...t.o2, json: true, github: "sam-dev", game: "beta" }, deps);
  assert.deepEqual(puts().at(-1), "repos/example-org/beta/collaborators/sam-dev", "--game names another");
  assert.deepEqual(JSON.parse(t.out.at(-1)!).invite.github.repo, "example-org/beta");
  const before = box.puts.length;
  await assert.rejects(hostCommand(["invite", "dev"], { ...t.o2, json: true, github: "sam-dev", game: "solo" }, deps), /"Solo" isn't on GitHub/);
  assert.equal(box.puts.length, before, "no code was made");
  await assert.rejects(hostCommand(["invite", "dev"], { ...t.o2, json: true, github: "sam-dev", game: "nope" }, deps), /No game "nope"/);
  // approve: the same, and a refusal lets nobody in
  const p = openInvite(parseCode(JSON.parse((await (async () => { t.out.length = 0; await hostCommand(["invite", "dev"], { ...t.o2, json: true }, deps); return t.out.at(-1)!; })())).invite.code)!, box.puts.at(-1)!.box);
  knockHere({ token: p.token, login: "sam@example.com", name: "Sam", machine: "m" }, t.dir, Math.floor(t.now.t / 1000), () => undefined);
  t.out.length = 0;
  await hostCommand(["requests"], { ...t.o2, json: true }, deps);
  const [req] = JSON.parse(t.out.at(-1)!).requests;
  await assert.rejects(hostCommand(["approve", req.id], { ...t.o2, json: true, check: req.check, github: "sam-dev", game: "solo" }, deps), /isn't on GitHub/);
  assert.deepEqual(readState(t.dir).people, { "owner@github": "owner" }, "refused before anyone is let in");
  await hostCommand(["approve", req.id], { ...t.o2, json: true, check: req.check, github: "sam-dev", game: "beta" }, deps);
  assert.equal(puts().at(-1), "repos/example-org/beta/collaborators/sam-dev");
});

test("a GitHub invite never lowers access: the current permission is read first, and an equal or higher one is left alone and said", async () => {
  const t = studio({ ghHas: { owner1: "admin", writer: "write", reader: "read" } });
  const box = fakeBox();
  const deps = { ...t.deps, invites: box.api };
  const puts = () => t.calls.filter((c) => c[0] === "gh" && c.includes("PUT")).map((c) => c[4]);
  t.out.length = 0;
  await hostCommand(["invite", "viewer"], { ...t.o2, github: "writer" }, deps);
  assert.deepEqual(puts(), [], "a writer asked to be a viewer isn't touched");
  assert.match(t.say(), /writer already has write access .* never lowered/);
  await hostCommand(["invite", "dev"], { ...t.o2, github: "owner1" }, deps);
  assert.deepEqual(puts(), [], "an admin isn't touched either");
  await hostCommand(["invite", "dev"], { ...t.o2, github: "reader" }, deps);
  assert.deepEqual(puts(), ["repos/example-org/example-game/collaborators/reader"], "a reader asked to push is raised");
  await hostCommand(["invite", "dev"], { ...t.o2, github: "newcomer" }, deps);
  assert.equal(puts().length, 2, "someone with no access is invited");
});

test("a code can be denied, revoked or listed, and a code for a longer time or another role says so", async () => {
  const t = studio();
  const box = fakeBox();
  const deps = { ...t.deps, invites: box.api };
  await hostCommand(["invite", "viewer"], { ...t.o2, hours: 72 }, deps);
  assert.match(t.say(), /Invite code: [0-9A-Z-]{19}/);
  assert.match(t.say(), /for one viewer, good for 72 hours/);
  assert.match(t.say(), /For someone on another one, make it with --tailscale-api-key-file/);
  assert.equal(box.puts[0].ttl, 72 * 3600);
  await assert.rejects(hostCommand(["invite", "dev"], { ...t.o2, hours: 0 }, deps), /--hours/);
  await hostCommand(["invite", "dev"], { ...t.o2, hours: 1000 }, deps);
  assert.equal(box.puts[1].ttl, 7 * 86_400, "a week at most");
  const [c1, c2] = readState(t.dir).codes!;
  const p = openInvite(parseCode(t.say().match(/Invite code: ([0-9A-Z-]{19})/)![1])!, box.puts[0].box);
  knockHere({ token: p.token, machine: "ws01", tags: ["tag:windows-dev"], nodeId: "nWS01CNTRL" }, t.dir, Math.floor(t.now.t / 1000), () => undefined);
  const req = readState(t.dir).requests![0];
  t.out.length = 0;
  await hostCommand(["requests"], t.o2, deps);
  assert.match(t.say(), /the machine ws01 \(tag:windows-dev\)\s+wants viewer\s+check [0-9A-Z]{4}/);
  await hostCommand(["deny", req.id], t.o2, deps);
  assert.equal(readState(t.dir).requests![0].status, "denied");
  assert.equal(readState(t.dir).machines, undefined, "nobody let in");
  t.out.length = 0;
  await hostCommand(["invite", "list"], { ...t.o2, json: true }, deps);
  assert.deepEqual(JSON.parse(t.out.at(-1)!).invites.map((i: { id: string }) => i.id), [c1.id, c2.id]);
  await hostCommand(["invite", "revoke", c2.id.toLowerCase()], t.o2, deps);
  assert.deepEqual(box.revoked, [c2.id]);
  assert.deepEqual(readState(t.dir).codes!.map((c) => c.id), [c1.id]);
  t.out.length = 0;
  await hostCommand(["requests"], t.o2, deps);
  assert.match(t.say(), /Nobody is waiting/);
});

test("three wrong check values turn a request down, and a late, stale copy of the people can't bring a removed person back", async () => {
  const t = studio();
  const box = fakeBox();
  const deps = { ...t.deps, invites: box.api };
  await hostCommand(["invite"], { ...t.o2, json: true }, deps);
  const p = openInvite(parseCode(JSON.parse(t.out.at(-1)!).invite.code)!, box.puts[0].box);
  knockHere({ token: p.token, login: "eve@example.com", machine: "eves-laptop" }, t.dir, Math.floor(t.now.t / 1000), () => undefined);
  const id = readState(t.dir).requests![0].id;
  for (const n of [1, 2]) await assert.rejects(hostCommand(["approve", id], { ...t.o2, check: "ZZZZ" }, deps), /doesn't match/, `miss ${n}`);
  await assert.rejects(hostCommand(["approve", id], { ...t.o2, check: "ZZZZ" }, deps), /three times, so the request is turned down/);
  assert.equal(readState(t.dir).requests![0].status, "denied");
  await assert.rejects(hostCommand(["approve", id], t.o2, deps), /already denied/);
  // a stale copy that still has someone the host has since removed
  await hostCommand(["people", "add", "sam@example.com", "dev"], t.o2, deps);
  const stale = readState(t.dir);
  await hostCommand(["people", "remove", "sam@example.com"], t.o2, deps);
  await applyPeople(deps, t.o2, t.dir, stale, false);
  assert.ok(!Object.hasOwn(JSON.parse(fs.readFileSync(path.join(t.dir, "hub.json"), "utf8")).people, "sam@example.com"), "the studio's config follows the state, not the stale copy");
});

test("peekCode shows what a code says (studio, repo, role, a share or not) and never its token or share link", async () => {
  const code = "K7QM2DXR9PFA3HWE";
  const box = sealInvite(code, { v: 1, studio: "glassgames", tailnet: "tail1234.ts.net", repo: "example-org/example-game", share: "https://login.tailscale.com/admin/invite/AbCd1234", token: "t".repeat(32), role: "dev", game: "Example Game" });
  const ids: string[] = [];
  const api: InviteApi = { put: async () => ({ expires: 0 }), get: async (id) => (ids.push(id), id === "K7QM2D" ? { box, expires: 1_900_000_000 } : undefined), revoke: async () => undefined };
  const p = await peekCode("k7qm-2dxr-9pfa-3hwe", api);
  assert.deepEqual(p, { code: "K7QM-2DXR-9PFA-3HWE", studio: "glassgames", tailnet: "tail1234.ts.net", repo: "example-org/example-game", game: "Example Game", role: "dev", share: true, expires: 1_900_000_000 });
  assert.doesNotMatch(JSON.stringify(p), /tttt|AbCd1234/);
  assert.deepEqual(ids, ["K7QM2D"]);
  await assert.rejects(peekCode("ZZZZ-2DXR-9PFA-3HWE", api), /isn't known/);
  await assert.rejects(peekCode("nope", api), /isn't an invite code/);
});
