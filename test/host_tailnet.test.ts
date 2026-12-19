// The studio's tailnet list (Allow and Deny) and moving the studio to another tailnet: src/host_tailnet.ts and the
// `ggd host tailnet` and `ggd host tailscale move` commands, with a fake Docker and a fake Tailscale inside it.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { buildStatus } from "../src/host_core.ts";
import { hostCommand, type HostDeps } from "../src/host.ts";
import { approve, requestKey } from "../src/host_join.ts";
import type { Run, RunResult } from "../src/host_run.ts";
import { hostDir, readState, writeState, type HostState } from "../src/host_state.ts";
import { allow, deny, entries, parseTailnet, type TailnetView } from "../src/host_tailnet.ts";

const STATUS = {
  BackendState: "Running",
  MagicDNSSuffix: "tail1234.ts.net",
  Self: { ID: "nSTUDIO", DNSName: "glassgames.tail1234.ts.net.", UserID: 1, Online: true },
  User: { "1": { LoginName: "host@example.com" }, "2": { LoginName: "Sam@Example.com" }, "3": { LoginName: "bad login with spaces" } },
  Peer: {
    a: { ID: "nSAM1", HostName: "sams-laptop", OS: "macOS", UserID: 2, Online: true },
    b: { ID: "nSAM2", HostName: "sams-desktop", OS: "windows", UserID: 2, Online: false, LastSeen: "2026-12-17T10:00:00Z" },
    c: { ID: "nBUILD", HostName: "build-box", OS: "linux", UserID: 9, Tags: ["tag:buildbox"], Online: true },
    d: { ID: "nHOST", HostName: "hosts-pc", OS: "windows", UserID: 1, Online: false },
    e: { ID: "nODD", HostName: "odd", UserID: 3, Online: true },
    f: { ID: "nEVIL", HostName: "$(rm -rf /)", UserID: 2, Online: true },
    g: { ID: "bad id!", HostName: "nobody", UserID: 2 },
  },
};

const view = (): TailnetView => parseTailnet(JSON.stringify(STATUS))!;
const state = (s: Partial<HostState> = {}): HostState => ({ enabled: true, people: {}, ...s });

test("the studio's own Tailscale is read for its tailnet, its owner and each device; names that aren't plain are left out", () => {
  const v = view();
  assert.equal(v.tailnet, "tail1234.ts.net");
  assert.equal(v.studio, "glassgames.tail1234.ts.net");
  assert.equal(v.owner, "host@example.com");
  assert.deepEqual(v.devices.map((d) => d.name).sort(), ["build-box", "hosts-pc", "sams-desktop", "sams-laptop"], "an unreadable login, a name with shell characters and a bad node ID are dropped");
  assert.equal(v.devices.find((d) => d.name === "sams-laptop")!.login, "sam@example.com", "logins are lowercased");
  assert.equal(v.devices.find((d) => d.name === "build-box")!.login, undefined, "a tagged machine has no login");
  assert.equal(parseTailnet("not json"), undefined);
});

test("one row per person (all their devices) and per tagged machine, and everyone starts at Deny", () => {
  const rows = entries(view(), state());
  assert.deepEqual(rows.map((r) => [r.key, r.kind, r.access]), [
    ["sam@example.com", "person", "default"],
    ["host@example.com", "person", "default"],
    [requestKey({ kind: "machine", machine: "build-box", nodeId: "nBUILD" }), "machine", "default"],
  ]);
  const sam = rows[0];
  assert.deepEqual(sam.devices.map((d) => d.name).sort(), ["sams-desktop", "sams-laptop"]);
  assert.equal(sam.online, true);
  assert.equal(rows[1].studioOwner, true, "the account that signed the studio in is marked");
});

test("Allow lets a person in by login and a machine by its node ID; a Deny the host set needs the second yes", () => {
  const rows = entries(view(), state());
  const sam = rows.find((r) => r.kind === "person" && r.login === "sam@example.com")!;
  const box = rows.find((r) => r.kind === "machine")!;
  const s1 = allow(state(), sam, "dev", false);
  assert.equal(s1.people["sam@example.com"], "dev");
  const s2 = allow(s1, box, "viewer", false);
  assert.equal(s2.machines?.nBUILD, box.key, "only this machine, by node ID, never its tags");
  assert.equal(s2.people[box.key], "viewer");
  assert.equal(entries(view(), s2).find((r) => r.key === box.key)!.access, "allowed");
  // Deny takes them out, with their machines, and is remembered.
  const s3 = deny(s2, entries(view(), s2).find((r) => r.key === box.key)!, 100);
  assert.equal(s3.people[box.key], undefined);
  assert.equal(s3.machines, undefined);
  assert.equal(s3.denied?.[box.key], 100);
  const denied = entries(view(), s3).find((r) => r.key === box.key)!;
  assert.equal(denied.access, "denied");
  assert.throws(() => allow(s3, denied, "dev", false), /set to Deny\. Allowing them again needs a second yes/);
  const s4 = allow(s3, denied, "dev", true);
  assert.equal(s4.people[box.key], "dev");
  assert.equal(s4.denied, undefined, "allowed again: the Deny is gone");
  // Never owner, and an owner already listed isn't changed from here.
  assert.throws(() => allow(state(), sam, "owner", false), /viewer or dev/);
  const owned = state({ people: { "sam@example.com": "owner" } });
  assert.throws(() => deny(owned, entries(view(), owned)[0], 1), /an owner of the studio/);
  assert.throws(() => allow(owned, entries(view(), owned)[0], "dev", false), /an owner of the studio/);
});

test("a machine that comes in through a claimed tag is shown as that person and is changed there", () => {
  const s = state({ people: { "sam@example.com": "dev" }, devices: { "tag:buildbox": "sam@example.com" } });
  const box = entries(view(), s).find((r) => r.kind === "machine")!;
  assert.equal(box.access, "allowed");
  assert.equal(box.claimedBy, "sam@example.com");
  assert.throws(() => deny(s, box, 1), /claimed tag/);
  // Denying the person takes their claims with them.
  const after = deny(s, entries(view(), s).find((r) => r.key === "sam@example.com")!, 1);
  assert.equal(after.devices, undefined);
});

test("a join request from someone set to Deny isn't approved: the Deny is changed first", () => {
  const s = { people: {}, denied: { "sam@example.com": 1 }, codes: [{ id: "K7QM2D", role: "dev" as const, tokenHash: "h", revokeToken: "r", created: 0, expires: 9e9 }], requests: [{ id: "r00000001", invite: "K7QM2D", kind: "person" as const, login: "sam@example.com", machine: "sams-laptop", check: "7F3A", role: "dev" as const, at: 0, status: "waiting" as const }] };
  assert.throws(() => approve(s, "r00000001", 10), /set to Deny/);
});

test("host status says when the studio is on another tailnet than this computer", () => {
  const base = { service: { running: true, answers: true, where: "127.0.0.1:8791", loaded: "running" }, docker: { up: true }, container: { state: "running" as const }, people: 1, enabled: true, now: 0 };
  const t = { backend: "Running", online: true, loginNeeded: false, dnsName: "glassgames.tail5678.ts.net", tailnet: "tail5678.ts.net" };
  const other = buildStatus({ ...base, tailscale: t, hostTailnet: "tailhome.ts.net" });
  assert.match(other.lines.join("\n"), /the studio is on tail5678\.ts\.net, this computer on tailhome\.ts\.net/);
  assert.deepEqual((other.json.tailscale as Record<string, unknown>).sameTailnet, false);
  assert.equal(other.ok, true, "said, not a problem: a studio may have its own tailnet");
  const same = buildStatus({ ...base, tailscale: t, hostTailnet: "tail5678.ts.net" });
  assert.doesNotMatch(same.lines.join("\n"), /^tailnet /m);
  assert.equal((same.json.tailscale as Record<string, unknown>).sameTailnet, true);
});

/** A running studio on a temp home whose fake Docker answers with STATUS, and logs every call. */
function studio(o: { afterLogout?: Record<string, unknown> } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ggd-tailnet-"));
  const configFile = path.join(home, "hub.json");
  fs.writeFileSync(configFile, JSON.stringify({ people: {}, sources: [], project: { name: "G", refs: ["repo:g"], phases: [] }, github: "example-org/example-game", dataDir: path.join(home, "data") }));
  const calls: string[][] = [];
  let loggedOut = false;
  const run: Run = async (cmd, args): Promise<RunResult> => {
    calls.push([cmd, ...args]);
    const ok = (out = ""): RunResult => ({ ok: true, out, err: "" });
    if (cmd === "tailscale" || cmd.endsWith("Tailscale")) return ok(JSON.stringify({ MagicDNSSuffix: "tailhost.ts.net" }));
    if (cmd !== "docker") return ok();
    if (args[0] === "inspect") return ok(JSON.stringify([{ State: { Status: "running" }, Config: { Image: "glassgames:0.1.0", Labels: {} }, Image: "sha256:1" }]));
    if (args[0] === "exec" && args.includes("logout")) return (loggedOut = true), ok();
    if (args[0] === "exec" && args.includes("status")) return ok(JSON.stringify(loggedOut ? (o.afterLogout ?? { BackendState: "NeedsLogin", AuthURL: "https://login.tailscale.com/a/abc123" }) : STATUS));
    return ok("28");
  };
  const out: string[] = [];
  const deps: HostDeps = {
    run, fetch: async () => ({ status: 204, text: async () => "", headers: { get: () => null } }), out: (l) => out.push(l), platform: "darwin", home, env: { XDG_CONFIG_HOME: path.join(home, "cfg") }, now: () => 1_000_000, sleep: async () => undefined,
    tty: false, ask: async () => "", uid: 501, packaged: false, version: "0.1.0", context: { dir: () => "/src", hash: () => "h" }, mirrorRoot: path.join(home, "mirror"),
    service: { ensure: async () => "unchanged", probe: async () => ({ loaded: "running", running: true, answers: true, where: "x", logs: "x" }) },
    wait: { docker: 100, service: 100, login: 100, poll: 10 },
  };
  const dir = hostDir(deps.env, deps.home);
  const runS = { image: "glassgames:0.1.0", platform: "darwin" as const, hostname: "glassgames", tags: [], port: 8791, mirrorRoot: path.join(home, "mirror"), mirrorNames: ["g"], hubJson: path.join(dir, "hub.json"), tokenFile: path.join(home, "data", "bridge.token") };
  writeState(dir, { enabled: true, people: {}, run: runS });
  return { dir, calls, out, deps, o: { config: configFile }, said: () => out.join("\n") };
}

test("ggd host tailnet lists everyone, and allow and deny change the studio's list (a Deny needs --after-deny to undo)", async () => {
  const t = studio();
  assert.equal(await hostCommand(["tailnet"], { ...t.o, json: true }, t.deps), 0);
  const list = JSON.parse(t.out.at(-1)!).tailnet;
  assert.equal(list.name, "tail1234.ts.net");
  assert.equal(list.hostTailnet, "tailhost.ts.net");
  assert.equal(list.sameTailnet, false);
  assert.equal(list.entries.length, 3);
  await hostCommand(["tailnet", "allow", "SAM@example.com"], { ...t.o, role: "dev" }, t.deps);
  assert.equal(readState(t.dir).people["sam@example.com"], "dev");
  await hostCommand(["tailnet", "deny", "sam@example.com"], t.o, t.deps);
  assert.equal(readState(t.dir).people["sam@example.com"], undefined);
  await assert.rejects(hostCommand(["tailnet", "allow", "sam@example.com"], { ...t.o, role: "dev" }, t.deps), /second yes/);
  await hostCommand(["tailnet", "allow", "sam@example.com"], { ...t.o, role: "viewer", afterDeny: true }, t.deps);
  assert.equal(readState(t.dir).people["sam@example.com"], "viewer");
  // Only someone the studio sees now, and only viewer or dev.
  await assert.rejects(hostCommand(["tailnet", "allow", "someone@else.com"], { ...t.o, role: "dev" }, t.deps), /isn't on the studio's tailnet now/);
  await assert.rejects(hostCommand(["tailnet", "allow", "host@example.com"], { ...t.o, role: "owner" }, t.deps), /viewer or dev/);
});

test("ggd host tailscale move signs the studio out and in again, and drops the old tailnet's machines and codes", async () => {
  const t = studio();
  const box = requestKey({ kind: "machine", machine: "build-box", nodeId: "nBUILD" });
  writeState(t.dir, { ...readState(t.dir), people: { "sam@example.com": "dev", [box]: "viewer" }, machines: { nBUILD: box }, codes: [{ id: "K7QM2D", role: "dev", tokenHash: "b".repeat(64), revokeToken: "a".repeat(64), created: 0, expires: 9e9 }] });
  assert.equal(await hostCommand(["tailscale", "move"], { ...t.o, json: true, noWait: true }, t.deps), 0, t.said());
  const move = JSON.parse(t.out.at(-1)!).move;
  assert.equal(move.from, "tail1234.ts.net");
  assert.equal(move.state, "sign-in");
  assert.equal(move.url, "https://login.tailscale.com/a/abc123");
  const docker = t.calls.filter((c) => c[0] === "docker" && c[1] === "exec").map((c) => c.slice(2).join(" "));
  assert.ok(docker.includes("glassgames-host tailscale logout"));
  assert.ok(docker.includes("-d glassgames-host tailscale up --reset --hostname=glassgames"), docker.join("\n"));
  const s = readState(t.dir);
  assert.equal(s.machines, undefined);
  assert.deepEqual(s.people, { "sam@example.com": "dev" }, "people stay; the old tailnet's machine goes");
  assert.deepEqual(s.codes, [], "the open code pointed at the old tailnet");
  assert.match(move.notes.join(" "), /1 machine .* removed.*1 open invite code/);
});

test("a move with an auth key signs in with it from a root-only file that is removed after, and never prints it", async () => {
  const t = studio({ afterLogout: { BackendState: "Running", MagicDNSSuffix: "tailnew.ts.net", Self: { ID: "n2", DNSName: "glassgames.tailnew.ts.net.", Online: true } } });
  const keyFile = path.join(t.deps.home, "k");
  const KEY = "tskey-auth-kAbCdEf1234-ZZZZZZZZZZZZ";
  fs.writeFileSync(keyFile, `${KEY}\n`, { mode: 0o600 });
  assert.equal(await hostCommand(["tailscale", "move"], { ...t.o, authKeyFile: keyFile }, t.deps), 0, t.said());
  const docker = t.calls.filter((c) => c[0] === "docker").map((c) => c.slice(1).join(" "));
  assert.ok(docker.some((c) => /^cp .+ glassgames-host:\/root\/ts-move-key$/.test(c)));
  assert.ok(docker.includes("exec glassgames-host tailscale up --reset --hostname=glassgames --auth-key=file:/root/ts-move-key"));
  assert.ok(docker.includes("exec glassgames-host rm -f /root/ts-move-key"));
  assert.match(t.said(), /The studio is on tailnew\.ts\.net now/);
  assert.ok(!t.said().includes(KEY) && !JSON.stringify(t.calls).includes(KEY));
  fs.writeFileSync(keyFile, "not a key");
  await assert.rejects(hostCommand(["tailscale", "move"], { ...t.o, authKeyFile: keyFile }, t.deps), /doesn't hold a Tailscale auth key/);
});

test("a machine that renamed itself after it was allowed is still shown as allowed, and Deny takes it out (found in review)", () => {
  const box = entries(view(), state()).find((r) => r.kind === "machine")!;
  const allowed = allow(state(), box, "dev", false);
  const renamed: TailnetView = { ...view(), devices: view().devices.map((d) => (d.id === "nBUILD" ? { ...d, name: "renamed-box" } : d)) };
  const row = entries(renamed, allowed).find((r) => r.kind === "machine")!;
  assert.equal(row.access, "allowed", "the door still lets it in, so the list says so");
  assert.equal(row.key, box.key, "it keeps the key it was let in by");
  assert.equal(row.name, "renamed-box", "under the name it uses now");
  const after = deny(allowed, row, 5);
  assert.equal(after.people[box.key], undefined);
  assert.equal(after.machines, undefined);
  assert.equal(after.denied?.[box.key], 5);
});

test("tags are read the way the door reads them, and a device with a tag that isn't plain isn't shown as a person (found in review)", () => {
  const v = parseTailnet(JSON.stringify({ ...STATUS, User: { ...STATUS.User, "7": { LoginName: "tagged-devices" } }, Peer: {
    a: { ID: "nUP", HostName: "upper", UserID: 7, Tags: ["tag:Server"], Online: true },
    b: { ID: "nODDTAG", HostName: "oddtag", UserID: 7, Tags: ["tag:ok", "not a tag"], Online: true },
  } }))!;
  assert.deepEqual(v.devices.map((d) => [d.name, d.tags, d.login]), [["upper", ["tag:server"], undefined]]);
});

test("a move signs out before it changes anything: a failed sign-out leaves the studio's list and codes as they were (found in review)", async () => {
  const t = studio();
  const box = requestKey({ kind: "machine", machine: "build-box", nodeId: "nBUILD" });
  const before = { ...readState(t.dir), people: { [box]: "viewer" as const }, machines: { nBUILD: box }, codes: [{ id: "K7QM2D", role: "dev" as const, tokenHash: "b".repeat(64), revokeToken: "a".repeat(64), created: 0, expires: 9e9 }] };
  writeState(t.dir, before);
  const run = t.deps.run;
  const deps: HostDeps = { ...t.deps, run: async (cmd, args, opts) => (cmd === "docker" && args.includes("logout") ? { ok: false, out: "", err: "boom" } : run(cmd, args, opts)) };
  await assert.rejects(hostCommand(["tailscale", "move"], { ...t.o, noWait: true }, deps));
  const s = readState(t.dir);
  assert.deepEqual(s.machines, before.machines);
  assert.equal(s.codes?.length, 1);
});

test("a move puts the shortened list into the running studio at once, and says who stays allowed (found in review)", async () => {
  const t = studio();
  const box = requestKey({ kind: "machine", machine: "build-box", nodeId: "nBUILD" });
  writeState(t.dir, { ...readState(t.dir), people: { "sam@example.com": "dev", [box]: "viewer" }, machines: { nBUILD: box } });
  await hostCommand(["tailscale", "move"], { ...t.o, json: true, noWait: true }, t.deps);
  const i = t.calls.findIndex((c) => c[0] === "docker" && c.includes("logout"));
  const installed = t.calls.findIndex((c, k) => k > i && c[0] === "docker" && c.some((a) => a.includes("/run/hub/hub.json")));
  assert.ok(installed > i, `hub.json goes into the studio after the sign-out: ${JSON.stringify(t.calls.slice(i))}`);
  assert.match(JSON.parse(t.out.at(-1)!).move.notes.join(" "), /The person you allowed stays allowed/);
});
