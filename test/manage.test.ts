import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { act, loadData, manageKey, manageScreen, nextSetting, parseManageKeys, type Data, type ManageDeps, type ManageState } from "../src/manage.ts";
import { settingsCommand } from "../src/workspace/saved.ts";

const NOW = 1_765_800_000;
const data = (o: Partial<Data> = {}): Data => ({
  hosting: true,
  requests: [{ id: "r1a2b3c4d", kind: "person", login: "sam@example.com", name: "Sam", machine: "sams-laptop", os: "macOS", role: "dev", check: "7F3A", at: NOW - 120 }, { id: "r5e6f7a8b", kind: "machine", machine: "build-box", tags: ["tag:windows-dev"], os: "windows", role: "dev", check: "Q2ZK", at: NOW - 30 }],
  invites: [{ id: "K7QM2D", role: "dev", expires: NOW + 3 * 3600 }],
  people: { "owner@example.com": "owner", "sam@example.com": "dev" },
  status: ["ok: true", "container: running"],
  settings: { layout: "minimal", ownWindows: true },
  ...o,
});
const start: ManageState = { section: "requests", index: 0, role: "dev", message: "" };

test("manage: approving takes one key, turning down or removing asks first, and every action is a ggd host command", () => {
  const d = data();
  assert.deepEqual(manageKey(start, d, { char: "a" }).act, { kind: "approve", id: "r1a2b3c4d", role: "dev" });
  const viewer = manageKey(start, d, { char: "r" }).state;
  assert.equal(viewer.role, "viewer");
  assert.deepEqual(manageKey({ ...viewer, index: 1 }, d, "enter").act, { kind: "approve", id: "r5e6f7a8b", role: "viewer" });
  const asked = manageKey(start, d, { char: "x" });
  assert.equal(asked.act, undefined, "a denial waits for a yes");
  assert.match(asked.state.confirm!.what, /Turn down sam@example\.com/);
  assert.deepEqual(manageKey(asked.state, d, { char: "y" }).act, { kind: "deny", id: "r1a2b3c4d" });
  assert.equal(manageKey(asked.state, d, { char: "n" }).act, undefined);
  const people = manageKey(start, d, { char: "3" }).state;
  assert.equal(people.section, "people");
  assert.match(manageKey({ ...people, index: 1 }, d, { char: "x" }).state.confirm!.what, /Remove sam@example\.com/);
  const inv = manageKey(start, d, { char: "2" }).state;
  assert.deepEqual(manageKey(inv, d, { char: "n" }).act, { kind: "invite", role: "dev" });
  assert.deepEqual(manageKey(manageKey(inv, d, { char: "x" }).state, d, { char: "y" }).act, { kind: "revoke", id: "K7QM2D" });
  const set = manageKey(start, d, { char: "5" }).state;
  assert.deepEqual(manageKey(set, d, "enter").act, { kind: "setting", key: "layout", value: "standard" });
  assert.deepEqual(manageKey(start, d, { char: "q" }).act, { kind: "quit" });
  assert.equal(manageKey(start, d, "left").state.section, "settings", "sections wrap around");
  assert.equal(nextSetting("ownWindows", { ownWindows: true }), "false");
  assert.equal(nextSetting("agent", {}), "claude");
  assert.equal(nextSetting("agent", { agent: "codex" }), "none");
  assert.deepEqual(parseManageKeys("\x1b[Ba\t\r"), ["down", { char: "a" }, "tab", "enter"]);
});

test("manage's screen: who is asking with the check value, a fresh code in full, plain words when there's nothing", () => {
  const lines = manageScreen(start, data(), { w: 120, h: 30, now: NOW }).join("\n");
  assert.match(lines, /▸ sam@example\.com \(Sam\) on sams-laptop, macOS  ·  wants dev  ·  check 7F3A  ·  2 min ago/);
  assert.match(lines, /machine build-box \(tag:windows-dev\), windows/);
  const fresh = manageScreen({ ...start, section: "invites" }, data({ fresh: { code: "K7QM-2DXR-9PFA-3HWE", line: "ggd join K7QM-2DXR-9PFA-3HWE", prompt: "Join my GlassGames studio: …" } }), { w: 120, h: 30, now: NOW }).join("\n");
  assert.match(fresh, /New code: K7QM-2DXR-9PFA-3HWE/);
  assert.match(fresh, /K7QM2D  dev  code, good for 3 more hours/);
  assert.match(manageScreen(start, data({ requests: [] }), { w: 120, h: 30, now: NOW }).join("\n"), /Nobody is waiting/);
  assert.match(manageScreen(start, data({ hosting: false }), { w: 120, h: 30, now: NOW }).join("\n"), /doesn't host a studio/);
  for (const [w, h] of [[40, 10], [80, 24]]) for (const l of manageScreen(start, data(), { w, h, now: NOW })) assert.ok([...l].length <= w);
  const odd = manageScreen(start, data({ requests: [{ ...data().requests[0], name: "x\x1b[2Jy" }] }), { w: 120, h: 30, now: NOW }).join("\n");
  assert.ok(!odd.includes("\x1b"), "no terminal codes from a request");
});

test("manage's actions go through ggd host and ggd settings, and say plainly when they fail", async () => {
  const calls: [string[], Record<string, unknown> | undefined][] = [];
  const deps: ManageDeps = {
    host: async (p, o) => {
      calls.push([p, o]);
      if (p[0] === "approve") return { approved: { key: "sam@example.com" } };
      if (p[0] === "invite" && p[1] === "dev") return { invite: { code: "K7QM-2DXR-9PFA-3HWE", line: "ggd join K7QM-2DXR-9PFA-3HWE", prompt: "p" } };
      if (p[0] === "deny") throw new Error("That request was already denied.");
      return {};
    },
    settings: (p) => (p.length ? { layout: p[2] as "standard" } : { layout: "minimal" }),
    hosting: () => true,
  };
  assert.equal((await act(deps, { kind: "approve", id: "r1a2b3c4d", role: "viewer" })).message, "Approved: sam@example.com may join as viewer.");
  assert.deepEqual(calls[0], [["approve", "r1a2b3c4d"], { role: "viewer" }]);
  assert.equal((await act(deps, { kind: "invite", role: "dev" })).fresh?.code, "K7QM-2DXR-9PFA-3HWE");
  assert.match((await act(deps, { kind: "deny", id: "r1" })).message, /Couldn't do that: That request was already denied/);
  assert.match((await act(deps, { kind: "setting", key: "layout", value: "standard" })).message, /Layout: changed/);
  const loaded = await loadData({ ...deps, host: async (p) => (p[0] === "status" ? { ok: true, container: "running", tailscale: { x: 1 } } : {}) });
  assert.deepEqual(loaded.status, ["ok: true", "container: running"]);
});

test("ggd settings: shows them, changes one, refuses what isn't a setting", () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "gg-set-")), "workspace.json");
  assert.deepEqual(settingsCommand([], file), {});
  assert.deepEqual(settingsCommand(["set", "layout", "verbose"], file), { layout: "verbose" });
  assert.deepEqual(settingsCommand(["set", "ownWindows", "off"], file), { layout: "verbose", ownWindows: false });
  settingsCommand(["set", "agent", "claude"], file);
  settingsCommand(["set", "default", "true"], file);
  assert.deepEqual(settingsCommand(["set", "agent", "none"], file), { layout: "verbose", ownWindows: false }, "no default agent");
  assert.throws(() => settingsCommand(["set", "layout", "huge"], file), /layout is one of/);
  assert.throws(() => settingsCommand(["set", "colour", "red"], file), /No setting/);
  assert.throws(() => settingsCommand(["set", "bypass", "maybe"], file), /true or false/);
  assert.throws(() => settingsCommand(["get", "layout"], file), /ggd settings set KEY VALUE/);
});
