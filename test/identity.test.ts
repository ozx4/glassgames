import assert from "node:assert/strict";
import { test } from "node:test";
import { makeIdentify, plainAddress, type WhoisAnswer } from "../src/identity.ts";

const people = { "ada@example.com": "dev" as const, "owner@example.com": "owner" as const };

function whoisOf(map: Record<string, WhoisAnswer | undefined>) {
  const calls: string[] = [];
  return { calls, whois: async (addr: string) => (calls.push(addr), map[addr]) };
}

test("plainAddress unwraps IPv4-mapped addresses and refuses junk", () => {
  assert.equal(plainAddress("::ffff:100.64.0.7"), "100.64.0.7");
  assert.equal(plainAddress("100.64.0.7"), "100.64.0.7");
  assert.equal(plainAddress("fd7a:115c:a1e0::1"), "fd7a:115c:a1e0::1");
  assert.equal(plainAddress("not-an-ip; rm -rf /"), undefined);
  assert.equal(plainAddress(undefined), undefined);
});

test("this computer is the owner only when localOwner is on", async () => {
  const { whois, calls } = whoisOf({});
  assert.equal((await makeIdentify({ localOwner: true, people }, whois)("127.0.0.1"))?.role, "owner");
  assert.equal((await makeIdentify({ localOwner: true, people }, whois)("::ffff:127.0.0.1"))?.role, "owner");
  assert.equal(await makeIdentify({ localOwner: false, people }, whois)("127.0.0.1"), undefined);
  assert.equal(await makeIdentify({ localOwner: false, people }, whois)("::1"), undefined);
  assert.deepEqual(calls, [], "loopback never asks Tailscale");
});

test("a listed Tailscale login gets its role, case-insensitively", async () => {
  const { whois } = whoisOf({ "100.64.0.7": { login: "Ada@Example.com", name: "Ada", tags: [] } });
  const p = await makeIdentify({ localOwner: false, people }, whois)("100.64.0.7");
  assert.deepEqual(p, { login: "Ada@Example.com", name: "Ada", role: "dev", via: "tailscale" });
});

test("unknown logins, tagged devices and whois failures are refused", async () => {
  const { whois } = whoisOf({
    "100.64.0.8": { login: "stranger@example.com", tags: [] },
    "100.64.0.9": { login: "owner@example.com", tags: ["tag:server"] },
  });
  const identify = makeIdentify({ localOwner: false, people }, whois);
  assert.equal(await identify("100.64.0.8"), undefined);
  assert.equal(await identify("100.64.0.9"), undefined, "a tagged device has no person behind it");
  assert.equal(await identify("100.64.0.10"), undefined);
});

test("answers are cached: a known person for a minute, a refusal for ten seconds", async () => {
  let clock = 0;
  const { whois, calls } = whoisOf({ "100.64.0.7": { login: "ada@example.com", tags: [] } });
  const identify = makeIdentify({ localOwner: false, people }, whois, { now: () => clock });
  await identify("100.64.0.7");
  await identify("100.64.0.7");
  assert.equal(calls.length, 1);
  clock = 61_000;
  await identify("100.64.0.7");
  assert.equal(calls.length, 2);
  await identify("100.64.0.99");
  clock += 11_000;
  await identify("100.64.0.99");
  assert.equal(calls.filter((c) => c === "100.64.0.99").length, 2);
});

test("a burst of requests from one new address asks Tailscale once", async () => {
  let calls = 0;
  let release: (v: WhoisAnswer) => void = () => {};
  const whois = (_addr: string) => (calls++, new Promise<WhoisAnswer>((r) => (release = r)));
  const identify = makeIdentify({ localOwner: false, people }, whois);
  const all = Promise.all(Array.from({ length: 20 }, () => identify("100.64.0.7")));
  release({ login: "ada@example.com", tags: [] });
  const answers = await all;
  assert.equal(calls, 1);
  assert.ok(answers.every((p) => p?.role === "dev"));
});

test("the machine's own tailnet address is never a person", async () => {
  const { whois, calls } = whoisOf({ "100.64.0.1": { login: "owner@example.com", tags: [] } });
  const identify = makeIdentify({ localOwner: false, people }, whois, { selfAddresses: new Set(["100.64.0.1"]) });
  assert.equal(await identify("100.64.0.1"), undefined);
  assert.deepEqual(calls, []);
});

test("logins that name built-in object properties find nothing", async () => {
  const { parseConfig } = await import("../src/config.ts");
  const cfg = parseConfig({ people: { "ada@example.com": "dev" } }, ".");
  for (const login of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
    const identify = makeIdentify({ localOwner: false, people: cfg.people }, async () => ({ login, tags: [] }));
    assert.equal(await identify("100.64.0.50"), undefined, login);
  }
});

test("the cache stays bounded however many addresses call", async () => {
  let clock = 0;
  const identify = makeIdentify({ localOwner: false, people }, async () => undefined, { now: () => clock });
  for (let i = 0; i < 3000; i++) await identify(`100.64.${i >> 8}.${i & 255}`);
  assert.ok(identify.cacheSize() <= 1000, `cache holds ${identify.cacheSize()}`);
  clock = 20_000;
  assert.equal(await identify("100.64.99.1"), undefined);
  assert.ok(identify.cacheSize() <= 1000);
});

// ---------- tagged devices (found live: a tailnet that tags its owner's Mac saw no person behind it) ----------

test("a tagged device counts as the person who claims every tag it carries, and as nobody otherwise", async () => {
  const devices = { "tag:owner-mac": "owner@example.com", "tag:ada-laptop": "ada@example.com" };
  const { whois } = whoisOf({
    "100.64.1.1": { login: "tagged-devices", name: "Tagged Devices", tags: ["tag:Owner-Mac"] },
    "100.64.1.2": { login: "tagged-devices", tags: ["tag:owner-mac", "tag:server"] },
    "100.64.1.3": { login: "tagged-devices", tags: ["tag:owner-mac", "tag:ada-laptop"] },
    "100.64.1.4": { login: "tagged-devices", tags: ["tag:server"] },
  });
  const identify = makeIdentify({ localOwner: false, people, devices }, whois);
  assert.deepEqual(await identify("100.64.1.1"), { login: "owner@example.com", name: "owner@example.com", role: "owner", via: "tailscale" });
  assert.equal(await identify("100.64.1.2"), undefined, "a tag nobody claims: not theirs alone");
  assert.equal(await identify("100.64.1.3"), undefined, "tags claimed by two people");
  assert.equal(await identify("100.64.1.4"), undefined);
});

test("a person who claims devices is known only on them; a claim for someone not in people counts for nobody", async () => {
  const { whois } = whoisOf({
    "100.64.2.1": { login: "Owner@Example.com", tags: [] },
    "100.64.2.2": { login: "ada@example.com", tags: [] },
    "100.64.2.3": { login: "tagged-devices", tags: ["tag:ghost"] },
  });
  const identify = makeIdentify({ localOwner: false, people, devices: { "tag:owner-mac": "owner@example.com", "tag:ghost": "ghost@example.com" } }, whois);
  assert.equal(await identify("100.64.2.1"), undefined, "the owner's login on an untagged device");
  assert.equal((await identify("100.64.2.2"))?.role, "dev", "someone without devices still joins by login");
  assert.equal(await identify("100.64.2.3"), undefined);
});

test("hub.json's devices: tags to logins in people, no tag twice, never the studio's own tag", async () => {
  const { parseConfig } = await import("../src/config.ts");
  const base = { people: { "Owner@Example.com": "owner" } };
  assert.deepEqual({ ...parseConfig({ ...base, devices: { "tag:Owner-Mac": "owner@example.com" } }, "/").devices }, { "tag:owner-mac": "owner@example.com" });
  assert.equal(parseConfig(base, "/").devices, undefined);
  assert.equal(parseConfig({ ...base, devices: {} }, "/").devices, undefined);
  assert.throws(() => parseConfig({ ...base, devices: { "owner-mac": "owner@example.com" } }, "/"), /isn't a Tailscale tag/);
  assert.throws(() => parseConfig({ ...base, devices: { "tag:owner-mac": "stranger@example.com" } }, "/"), /login in people/);
  assert.throws(() => parseConfig({ ...base, devices: { "tag:owner-mac": 7 } }, "/"), /login in people/);
  assert.throws(() => parseConfig({ ...base, devices: { "tag:owner-mac": "owner@example.com", "tag:OWNER-MAC": "owner@example.com" } }, "/"), /twice/);
  assert.throws(() => parseConfig({ ...base, hosting: { tags: ["tag:glassgames"] }, devices: { "tag:glassgames": "owner@example.com" } }, "/"), /studio's own tag/);
  assert.throws(() => parseConfig({ ...base, devices: ["tag:owner-mac"] }, "/"), /devices must map/);
});
