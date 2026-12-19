import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { act, addArgs, afterUnlock, engineLines, footLine, HOST_SECTIONS, JOINED_SECTIONS, loadData, manageKey, manageScreen, tickMove, nextGameValue, nextSetting, parseAnswer, parseManageKeys, promptShown, spawnAnswer, timeoutFor, waited, type Data, type TailnetEntry, type EngineStatus, type GameEdit, type ManageDeps, type ManageState } from "../src/manage.ts";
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
const noGgd: ManageDeps["ggd"] = async () => ({ code: 1, stdout: "", stderr: "" });
const extras = { ggd: noGgd, openGame: async () => 0, openUrl: () => true, site: "https://glassgames.dev" };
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
  const people = manageKey(start, d, { char: "5" }).state;
  assert.equal(people.section, "people");
  assert.match(manageKey({ ...people, index: 1 }, d, { char: "x" }).state.confirm!.what, /Remove sam@example\.com/);
  const inv = manageKey(start, d, { char: "3" }).state;
  assert.deepEqual(manageKey(inv, d, { char: "n" }).act, { kind: "invite", role: "dev" });
  assert.deepEqual(manageKey(manageKey(inv, d, { char: "x" }).state, d, { char: "y" }).act, { kind: "revoke", id: "K7QM2D" });
  const set = manageKey(start, d, { char: "7" }).state;
  assert.deepEqual(manageKey(set, d, "enter").act, { kind: "setting", key: "layout", value: "standard" });
  assert.deepEqual(manageKey(start, d, { char: "q" }).act, { kind: "quit" });
  assert.equal(manageKey(start, d, "left").state.section, "invites", "sections wrap around, in the spec's order");
  assert.equal(manageKey({ ...start, section: "games" }, d, "left").state.section, "settings");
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
  assert.match(manageScreen(start, data({ requests: [] }), { w: 120, h: 30, now: NOW }).join("\n"), /Nobody is waiting. Share an invite code to bring someone in \(3 Invites, then n\)/);
  assert.match(manageScreen({ ...start, section: "studio" }, data({ hosting: false }), { w: 120, h: 30, now: NOW }).join("\n"), /doesn't host a studio/);
  for (const [w, h] of [[40, 10], [80, 24]]) for (const l of manageScreen(start, data(), { w, h, now: NOW })) assert.ok([...l].length <= w);
  const odd = manageScreen(start, data({ requests: [{ ...data().requests[0], name: "x\x1b[2Jy" }] }), { w: 120, h: 30, now: NOW }).join("\n");
  assert.ok(!odd.includes("\x1b"), "no terminal codes from a request");
});

test("manage's actions go through ggd host and ggd settings, and say plainly when they fail", async () => {
  const calls: [string[], Record<string, unknown> | undefined][] = [];
  const deps: ManageDeps = {
    ...extras,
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

// ---------- the Studio Manager's tabs, the Games tab and the Engine tab ----------

const GAMES = [
  { id: "drake", name: "Drake", repo: "/g/drake", github: "example-org/drake", lastActivity: new Date((NOW - 7200) * 1000).toISOString(), current: true },
  { id: "moon", name: "Moon", repo: "/g/moon", github: null, lastActivity: null, current: false },
];
const eng = (o: Partial<EngineStatus> = {}): EngineStatus => ({ installed: false, license: "none", mcp: false, ...o });
const BOUGHT = eng({ licenseKind: "engine", license: "valid", purchase: "9f3a1c7e52b04d68", issuedAt: 1_796_900_000 });
const on = (section: ManageState["section"], extra: Partial<ManageState> = {}): ManageState => ({ ...start, section, ...extra });
const screen = (st: ManageState, d: Data) => manageScreen(st, d, { w: 120, h: 40, now: NOW }).join("\n");

test("tabs: a host has seven in the spec's order, someone who doesn't host has three, and the number keys follow", () => {
  assert.deepEqual([...HOST_SECTIONS], ["games", "engine", "invites", "requests", "people", "studio", "settings"]);
  assert.deepEqual([...JOINED_SECTIONS], ["engine", "studio", "settings"]);
  const host = data();
  const bar = screen(on("games"), host).split("\n")[1];
  assert.match(bar, /\[1 Games\]\s+2 Engine\s+3 Invites\s+4 Join requests\s+5 People\s+6 Studio\s+7 Settings/);
  host.requests.length && assert.equal(manageKey(start, host, { char: "4" }).state.section, "requests");
  assert.deepEqual(["1", "2", "3", "4", "5", "6", "7"].map((c) => manageKey(start, host, { char: c }).state.section), [...HOST_SECTIONS]);
  const joined = data({ hosting: false });
  assert.deepEqual(["1", "2", "3", "4", "7"].map((c) => manageKey(on("engine"), joined, { char: c }).state.section), ["engine", "studio", "settings", "engine", "engine"], "a joiner's 1-3; the rest do nothing");
  assert.match(screen(on("engine"), joined).split("\n")[1], /\[1 Engine\]\s+2 Studio\s+3 Settings/);
  assert.match(screen(on("studio"), joined), /doesn't host a studio/);
  assert.match(screen(on("settings"), joined), /Layout/);
  assert.equal(manageKey(on("games"), joined, "right").state.section, "studio", "a stale section falls back to the joiner's first, then moves on");
});

test("the foot of the tab list says what the apps' sidebar foot says", () => {
  assert.equal(footLine(undefined), "Buy GlassGames Engine");
  assert.equal(footLine(eng()), "Buy GlassGames Engine");
  assert.equal(footLine(eng({ licenseKind: "engine", license: "invalid" })), "Buy GlassGames Engine");
  assert.equal(footLine(BOUGHT), "GlassGames Engine");
  assert.equal(footLine(eng({ licenseKind: "membership", license: "valid" })), "GlassGames Member");
  assert.match(screen(on("games"), data({ engine: BOUGHT })).split("\n")[2], /GlassGames Engine$/);
});

test("games tab: rows with the default marker, and every key goes to ggd games", () => {
  const d = data({ games: GAMES });
  const text = screen(on("games"), d);
  assert.match(text, /▸ Drake\s+example-org\/drake  \[opens by default\]  ·  2 h ago/);
  assert.match(text, /  Moon\s+\/g\/moon  ·  no activity/);
  assert.deepEqual(manageKey(on("games"), d, "enter").act, { kind: "open", id: "drake" });
  assert.deepEqual(manageKey(on("games", { index: 1 }), d, { char: "o" }).act, { kind: "open", id: "moon" });
  assert.deepEqual(manageKey(on("games", { index: 1 }), d, { char: "d" }).act, { kind: "game-default", id: "moon" });
  assert.deepEqual(manageKey(on("games", { index: 1 }), d, { char: "s" }).act, { kind: "game-settings", id: "moon" });
  const ask = manageKey(on("games", { index: 1 }), d, { char: "x" });
  assert.equal(ask.act, undefined);
  assert.match(ask.state.confirm!.what, /Take Moon out of the studio\? Its folder stays/);
  assert.deepEqual(manageKey(ask.state, d, { char: "y" }).act, { kind: "game-remove", id: "moon" });
  assert.equal(manageKey(on("games", { index: 5 }), d, "enter").act, undefined, "no game under the cursor, nothing to open");
  assert.match(screen(on("games"), data({ games: [] })), /No games in this studio yet/);
  // a: a one-line prompt; typing, backspace, enter
  let st = manageKey(on("games"), d, { char: "a" }).state;
  assert.equal(st.prompt?.kind, "add");
  for (const c of "ex/gm") st = manageKey(st, d, { char: c }).state;
  st = manageKey(st, d, "backspace").state;
  assert.match(screen(st, d), /Add a game: a folder path or OWNER\/NAME › ex\/g▏/);
  assert.equal(manageKey(st, d, "esc").state.prompt, undefined);
  assert.deepEqual(manageKey(st, d, "enter").act, { kind: "game-add", text: "ex/g" });
  assert.deepEqual(addArgs("example-org/drake", () => false), ["games", "add", "--github", "example-org/drake", "--json"]);
  assert.deepEqual(addArgs("/g/new", () => false), ["games", "add", "--folder", "/g/new", "--json"]);
  assert.deepEqual(addArgs("~/g/new", () => false, "/home/me"), ["games", "add", "--folder", "/home/me/g/new", "--json"]);
  assert.deepEqual(addArgs("foo/bar", () => true), ["games", "add", "--folder", "foo/bar", "--json"], "a folder that exists wins over OWNER/NAME");
  assert.equal(addArgs("  "), undefined);
});

test("games tab: per-game settings cycle with Enter through ggd's own options, then back to the workspace's", () => {
  const edit: GameEdit = { id: "moon", name: "Moon", own: { layout: "standard" }, effective: { layout: "standard", window: "half" }, options: { layouts: ["minimal", "standard", "verbose"], windows: ["half", "full"], tabs: [{ id: "overview", label: "Overview" }, { id: "claims", label: "Claims" }], themes: [{ id: "slate" }, { id: "ember" }], agents: [{ id: "claude" }, { id: "codex" }] } };
  assert.equal(nextGameValue("layout", edit), "verbose");
  assert.equal(nextGameValue("layout", { ...edit, own: { layout: "verbose" } }), undefined, "after the last, the workspace's own again");
  assert.equal(nextGameValue("window", edit), "half");
  assert.equal(nextGameValue("tab", edit), "overview");
  assert.equal(nextGameValue("theme", { ...edit, own: { theme: "slate" } }), "ember");
  assert.equal(nextGameValue("agent", edit), "claude");
  const st = on("games", { edit });
  const d = data({ games: GAMES });
  const text = screen(st, d);
  assert.match(text, /Settings for Moon/);
  assert.match(text, /▸ Layout\s+standard/);
  assert.match(text, /  Window\s+half \(your workspace's\)/);
  assert.deepEqual(manageKey(st, d, "enter").act, { kind: "game-set", id: "moon", key: "layout", value: "verbose" });
  assert.deepEqual(manageKey({ ...st, index: 3 }, d, "enter").act, { kind: "game-set", id: "moon", key: "theme", value: "slate" });
  assert.deepEqual(manageKey(st, d, { char: "u" }).act, { kind: "game-set", id: "moon", key: "layout" });
  assert.equal(manageKey(st, d, "esc").state.edit, undefined);
});

test("engine tab: not bought shows the pitch, the price and the two keys", () => {
  const text = screen(on("engine"), data({ engine: eng({ message: "No GlassGames license found. Buy it." }) }));
  assert.match(text, /A game engine your coding agent drives, start to finish\./);
  for (const l of ["2D, isometric, hex and 3D games, in any language", "The GlassGames Pack: over 100 ready-made pieces", "An MCP server your coding agent drives, with screenshots", "Deterministic, with replays you can verify"]) assert.ok(text.includes(`  ${l}`), l);
  assert.match(text, /\$5, once: the engine and the GlassGames Pack\./);
  assert.match(text, /b Buy GlassGames Engine \(opens https:\/\/glassgames\.dev\/engine\/\) · p I have a license/);
  assert.ok(!text.includes("No GlassGames license found"), "no license is not an error to shout about");
  assert.match(screen(on("engine"), data({ engine: eng({ licenseKind: "engine", license: "invalid", message: "The store doesn't accept this license (invalid)." }) })), /doesn't accept/);
  assert.match(screen(on("engine"), data()), /Checking the engine/);
  assert.deepEqual(manageKey(on("engine"), data({ engine: eng() }), { char: "b" }).act, { kind: "engine-buy" });
  assert.match(manageKey(on("engine"), data({ engine: eng() }), { char: "i" }).state.message, /Buy the engine \(b\) or paste a license \(p\) first/);
});

test("engine tab: each bought state says what the spec says", () => {
  const lines = (e: EngineStatus, ui = {}) => engineLines(e, ui, NOW, "https://glassgames.dev").join("\n");
  const notInstalled = lines(BOUGHT, { failure: "Can't reach the store." });
  assert.match(notInstalled, /License\n  GlassGames Engine · purchase 9f3a1c7e52b04d68 · Dec \d+, 2026/);
  assert.match(notInstalled, /Install the engine {2}\(i\)\n  Can't reach the store\./);
  assert.match(notInstalled, /Connects once the engine is installed\./);
  assert.match(lines(BOUGHT, { progress: "Downloading 40%" }), /\[########------------\] Downloading 40%/);
  const installed = eng({ ...BOUGHT, installed: true, version: "0.1.0", path: "/x/ggengine", mcp: false });
  assert.match(lines(installed), /✓ Engine 0\.1\.0 is installed \(\/x\/ggengine\)/);
  assert.match(lines(installed), /Connect it to Claude Code {2}\(c\)/);
  assert.match(lines({ ...installed, mcp: true }), /✓ Connected to Claude Code/);
  assert.match(lines({ ...installed, updateAvailable: true, latest: "0.2.0" }), /Update to 0\.2\.0/);
  const cfg = { mcpServers: { ggengine: { command: "/x/bin/ggengine", args: ["mcp"] } } };
  const noAgent = lines(installed, { mcpConfig: cfg });
  assert.match(noAgent, /Claude Code wasn't found\. Add this server to your agent's MCP settings:\n  \{"mcpServers":\{"ggengine":\{"command":"\/x\/bin\/ggengine","args":\["mcp"\]\}\}\}/);
  const member = eng({ licenseKind: "membership", license: "valid", plan: "annual", expires: NOW + 86_400 * 30 });
  assert.match(lines(member), /GlassGames Member · annual · good through/);
  assert.match(lines({ ...member, expires: NOW - 86_400 }), /Your membership ended on/);
  assert.match(lines(BOUGHT, { welcome: { kind: "engine" } }), /You're all set\. We also emailed this to you\./);
  assert.match(lines(member, { welcome: { kind: "membership", plan: "annual", ends: NOW + 86_400 } }), /Welcome, member \(annual\)/);
  // keys: i installs, or updates when one is available; c connects only when installed and not connected
  const at = (e: EngineStatus) => manageKey(on("engine"), data({ engine: e }), { char: "i" }).act;
  assert.deepEqual(at(BOUGHT), { kind: "engine-install", update: false });
  assert.deepEqual(at({ ...installed, updateAvailable: true, latest: "0.2.0" }), { kind: "engine-install", update: true });
  assert.deepEqual(manageKey(on("engine"), data({ engine: installed }), { char: "c" }).act, { kind: "engine-register" });
  assert.match(manageKey(on("engine"), data({ engine: BOUGHT }), { char: "c" }).state.message, /Install the engine first/);
  assert.match(manageKey(on("engine"), data({ engine: { ...installed, mcp: true } }), { char: "c" }).state.message, /Already connected/);
  assert.equal(manageKey(on("engine", { engine: { welcome: { kind: "engine" } } }), data({ engine: BOUGHT }), { char: "x" }).state.engine?.welcome, undefined);
});

test("pasting a license: the prompt shows only its first 8 characters, and Enter sends the key to unlock", () => {
  const key = "gge1.eyJ2IjoxfQ.c2lnbmF0dXJl";
  let st = manageKey(on("engine"), data({ engine: eng() }), { char: "p" }).state;
  assert.equal(st.prompt?.kind, "paste");
  for (const k of parseManageKeys(key)) st = manageKey(st, data({ engine: eng() }), k).state;
  const text = screen(st, data({ engine: eng() }));
  assert.match(text, /Paste your license › gge1\.eyJ… \(28 characters\)/);
  assert.ok(!text.includes(key) && !text.includes("eyJ2Ij"), "the whole key is never drawn");
  assert.equal(promptShown({ kind: "paste", text: "short" }), "short");
  assert.deepEqual(manageKey(st, data({ engine: eng() }), "enter").act, { kind: "engine-unlock", key });
  assert.equal(manageKey(st, data({ engine: eng() }), "ctrl-c").act, undefined, "ctrl-c leaves the prompt, it doesn't quit");
});

test("after an unlock: install if not installed, connect if installed but not connected, else nothing", () => {
  assert.equal(afterUnlock(eng({ licenseKind: "engine", license: "valid" })), "install");
  assert.equal(afterUnlock(eng({ installed: true, mcp: false })), "register");
  assert.equal(afterUnlock(eng({ installed: true, mcp: true })), "none");
});

test("ggd's answer is the last stdout line that begins with {, parsed whole (a nested reply that broke the Mac app)", () => {
  const real = '{"ok":true,"action":"installed","version":"0.1.0","path":"/x/ggengine","mcp":"registered","mcpConfig":{"mcpServers":{"ggengine":{"command":"/x/bin/ggengine","args":["mcp"]}}},"message":"Registered the ggengine MCP server with Claude Code."}';
  const ans = parseAnswer(`some banner\n${real}\n`)!;
  assert.equal(ans.ok, true);
  assert.equal(ans.mcp, "registered");
  assert.deepEqual((ans.mcpConfig as any).mcpServers.ggengine.args, ["mcp"]);
  assert.equal(ans.message, "Registered the ggengine MCP server with Claude Code.");
  assert.equal(parseAnswer(`{"a":1}\r\n{"b":{"c":2}}\r\n`)!.b !== undefined, true, "the last one, CRLF too");
  assert.equal(parseAnswer("Downloading 40%\nno json here"), undefined);
  assert.equal(parseAnswer('{"broken":'), undefined);
});

test("engine actions go through ggd: install shows its progress, buying opens the browser, an unlock installs without another press", async () => {
  const calls: { args: string[]; stdin?: string }[] = [];
  const key = "gge1.eyJ2IjoxfQ.c2lnbmF0dXJl";
  let installed = false;
  const reply = (o: object): { code: number; stdout: string; stderr: string } => ({ code: 0, stdout: `${JSON.stringify(o)}\n`, stderr: "" });
  const opened: string[] = [];
  const deps: ManageDeps = {
    ...extras,
    host: async () => ({}),
    settings: () => ({}),
    hosting: () => true,
    openUrl: (u) => (opened.push(u), true),
    ggd: async (args, o) => {
      calls.push({ args, stdin: o?.stdin });
      const [a, b] = args;
      if (a === "engine" && b === "unlock") return reply({ ok: true, action: "unlocked", kind: "engine", message: "GlassGames Engine unlocked." });
      if (a === "engine" && b === "status") return reply({ installed, license: "valid", licenseKind: "engine", mcp: false });
      if (a === "engine" && b === "install") {
        o?.onLine?.("Downloading 40%");
        installed = true;
        return reply({ ok: true, action: "installed", version: "0.1.0", mcp: "no-agent", mcpConfig: { mcpServers: { ggengine: { command: "/x", args: ["mcp"] } } }, message: "Installed. Claude Code wasn't found." });
      }
      if (a === "engine" && b === "register") return reply({ ok: true, action: "installed", mcp: "registered", message: "Registered." });
      return reply({ games: GAMES });
    },
  };
  assert.match((await act(deps, { kind: "engine-buy" })).message, /Opened https:\/\/glassgames\.dev\/engine\/ in your browser/);
  assert.deepEqual(opened, ["https://glassgames.dev/engine/"]);
  deps.openUrl = () => false;
  assert.match((await act(deps, { kind: "engine-buy" })).message, /Open this address in a browser: https:\/\/glassgames\.dev\/engine\//);

  const seen: string[] = [];
  const unlocked = await act(deps, { kind: "engine-unlock", key }, { progress: (l) => seen.push(l) });
  assert.deepEqual(calls[0], { args: ["engine", "unlock", "--license-file", "-", "--json"], stdin: `${key}\n` });
  assert.deepEqual(calls[2].args, ["engine", "install", "--yes", "--mcp", "--json"], "not installed: the install is run, with the agent connected");
  assert.deepEqual(seen, ["Downloading 40%"]);
  assert.equal(unlocked.engine?.welcome?.kind, "engine");
  assert.ok(unlocked.engine?.mcpConfig, "no agent found: the config to add by hand is kept");
  assert.ok(!JSON.stringify(unlocked).includes(key), "the key is never in a message");
  // installed but not connected: connect; a second unlock with both done runs nothing more
  calls.length = 0;
  await act(deps, { kind: "engine-unlock", key });
  assert.deepEqual(calls.map((c) => c.args[1]), ["unlock", "status", "register"]);
  // a refused key says why and runs nothing else
  calls.length = 0;
  const refuse: ManageDeps = { ...deps, ggd: async () => reply({ ok: false, action: "refused", message: "That isn't a GlassGames license. Nothing was saved." }) };
  assert.match((await act(refuse, { kind: "engine-unlock", key: "nope" })).message, /Not saved: That isn't a GlassGames license/);
  // a ggd that says nothing is said plainly
  assert.match((await act({ ...deps, ggd: noGgd }, { kind: "engine-install", update: false })).message, /ggd didn't answer/);
  // games: the last line of ggd's JSON, through ggd games
  const loaded = await loadData(deps);
  assert.equal(loaded.games?.length, 2);
  assert.equal(loaded.engine?.license, "valid");
});

test("games actions are ggd games commands; settings come back as a sheet", async () => {
  const calls: string[][] = [];
  const deps: ManageDeps = {
    ...extras, host: async () => ({}), settings: () => ({}), hosting: () => true,
    ggd: async (args) => (calls.push(args), { code: 0, stdout: `${JSON.stringify(args[1] === "add" ? { added: "moon", name: "Moon", hint: "Shared after ggd host up." } : args[1] === "settings" ? { game: "moon", name: "Moon", settings: { layout: "verbose" }, effective: {}, options: {} } : {})}\n`, stderr: "" }),
  };
  assert.equal((await act(deps, { kind: "game-default", id: "moon" })).message, "It opens by default now.");
  assert.deepEqual(calls[0], ["games", "default", "moon", "--json"]);
  assert.match((await act(deps, { kind: "game-add", text: "example-org/moon" })).message, /Added Moon\. Shared after ggd host up\./);
  assert.deepEqual(calls[1], ["games", "add", "--github", "example-org/moon", "--json"]);
  await act(deps, { kind: "game-remove", id: "moon" });
  assert.deepEqual(calls[2], ["games", "remove", "moon", "--json"]);
  const set = await act(deps, { kind: "game-set", id: "moon", key: "layout", value: "verbose" });
  assert.deepEqual(calls.slice(3), [["games", "settings", "moon", "set", "layout", "verbose", "--json"], ["games", "settings", "moon", "--json"]]);
  assert.deepEqual(set.edit?.own, { layout: "verbose" });
  await act(deps, { kind: "game-set", id: "moon", key: "layout" });
  assert.deepEqual(calls.at(-2), ["games", "settings", "moon", "unset", "layout", "--json"]);
});

test("spawnAnswer: the key goes on stdin, stderr lines come as progress, stdout is kept whole", async () => {
  const script = 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{process.stderr.write("Downloading 40%\\rDownloading 80%\\n");console.log("noise");console.log(JSON.stringify({got:d.trim(),nested:{a:{b:1}}}))})';
  const lines: string[] = [];
  const r = await spawnAnswer([process.execPath, "-e", script], { stdin: "secret-key\n", onLine: (l) => lines.push(l) });
  assert.equal(r.code, 0);
  assert.deepEqual(lines, ["Downloading 40%", "Downloading 80%"]);
  assert.deepEqual(parseAnswer(r.stdout), { got: "secret-key", nested: { a: { b: 1 } } });
  assert.equal((await spawnAnswer(["/no/such/program"])).code, 127);
});

test("a membership that ended shows only the License row, with renew and remove; register with no Claude Code is not a failure", async () => {
  const gone = eng({ licenseKind: "membership", license: "valid", plan: "annual", expires: NOW - 86_400, installed: true, version: "0.1.0", mcp: true });
  const d = data({ engine: gone });
  const text = screen(on("engine"), d);
  assert.match(text, /Your membership ended on/);
  assert.ok(!text.includes("Coding agent") && !text.includes("is installed"));
  assert.match(text, /b renew .*· r remove the membership/);
  assert.deepEqual(manageKey(on("engine"), d, { char: "b" }).act, { kind: "engine-buy" });
  assert.match(manageKey(on("engine"), d, { char: "i" }).state.message, /Renew/);
  const ask = manageKey(on("engine"), d, { char: "r" });
  assert.equal(ask.act, undefined);
  assert.deepEqual(manageKey(ask.state, d, { char: "y" }).act, { kind: "engine-forget", licenseKind: "membership" });
  // while installing, only the progress line: no hint line
  assert.ok(!screen(on("engine", { engine: { progress: "Downloading 40%" } }), data({ engine: BOUGHT })).includes("i install"));
  const cfg = { mcpServers: { ggengine: { command: "/x", args: ["mcp"] } } };
  const deps: ManageDeps = { ...extras, host: async () => ({}), settings: () => ({}), hosting: () => true, ggd: async () => ({ code: 1, stdout: `${JSON.stringify({ ok: false, action: "declined", mcp: "no-agent", mcpConfig: cfg, message: "Claude Code wasn't found." })}\n`, stderr: "" }) };
  const r = await act(deps, { kind: "engine-register" });
  assert.equal(r.engine?.failure, undefined);
  assert.deepEqual(r.engine?.mcpConfig, cfg);
});

test("spawnAnswer: a child that doesn't finish is stopped (SIGTERM, then SIGKILL) and called out; an abort stops it too", async () => {
  const sleeper = 'process.on("SIGTERM",()=>{});setInterval(()=>{},1000);console.log("started")';
  const t0 = Date.now();
  const r = await spawnAnswer([process.execPath, "-e", sleeper], { timeoutMs: 300, killAfterMs: 300 });
  assert.equal(r.timedOut, 300);
  assert.ok(Date.now() - t0 < 5_000, "it didn't wait for the child");
  const deps: ManageDeps = { ...extras, host: async () => ({}), settings: () => ({}), hosting: () => true, ggd: async () => r };
  assert.match((await act(deps, { kind: "engine-install", update: false })).message, /ggd didn't finish in 0 seconds, so it was stopped|ggd didn't finish in/);
  assert.equal(waited(15 * 60_000), "15 minutes");
  assert.equal(waited(60_000), "60 seconds");
  assert.equal(timeoutFor(["engine", "install", "--json"]), 15 * 60_000);
  assert.equal(timeoutFor(["engine", "update"]), 15 * 60_000);
  for (const a of [["engine", "status"], ["engine", "register"], ["engine", "unlock"], ["engine", "forget"]]) assert.equal(timeoutFor(a), 60_000);
  const ctl = new AbortController();
  setTimeout(() => ctl.abort(), 100);
  const a = await spawnAnswer([process.execPath, "-e", sleeper], { signal: ctl.signal, killAfterMs: 300 });
  assert.notEqual(a.code, 0);
});

test("an install answer of ok:true with mcp:failed shows ggd's message on the Coding agent row", async () => {
  const msg = "claude mcp add failed: spawn error";
  const deps: ManageDeps = { ...extras, host: async () => ({}), settings: () => ({}), hosting: () => true, ggd: async () => ({ code: 0, stdout: `${JSON.stringify({ ok: true, action: "installed", mcp: "failed", message: msg })}\n`, stderr: "" }) };
  const r = await act(deps, { kind: "engine-install", update: false });
  assert.equal(r.engine?.agentFailure, msg);
  const installed = eng({ ...BOUGHT, installed: true, version: "0.1.0", mcp: false });
  assert.match(engineLines(installed, r.engine!, NOW, "https://glassgames.dev").join("\n"), /Connect it to Claude Code {2}\(c\)\n  claude mcp add failed/);
});

test("pasting the key that is already saved installs nothing", async () => {
  const calls: string[][] = [];
  const deps: ManageDeps = { ...extras, host: async () => ({}), settings: () => ({}), hosting: () => true, ggd: async (args) => (calls.push(args), { code: 0, stdout: `${JSON.stringify({ ok: true, action: "unlocked", kind: "engine", changed: false, message: "GlassGames Engine unlocked." })}\n`, stderr: "" }) };
  const r = await act(deps, { kind: "engine-unlock", key: "gge1.eyJ2IjoxfQ.c2ln" });
  assert.deepEqual(calls.map((c) => c[1]), ["unlock", "status"]);
  assert.match(r.message, /already saved here, so nothing was installed/);
});

// ---------- the Studio tab's tailnet card ----------

const entry = (o: Partial<TailnetEntry>): TailnetEntry => ({ key: "k", kind: "person", name: "x", devices: [], online: false, access: "default", ...o });
const tailnetData = (): Data => data({
  tailnet: {
    name: "tail1234.ts.net", studio: "glassgames.tail1234.ts.net", hostTailnet: "tailhost.ts.net", sameTailnet: false,
    entries: [
      entry({ key: "owner@example.com", login: "owner@example.com", name: "Owner", role: "owner", online: true, studioOwner: true, devices: [{ name: "owner-mac", online: true }] }),
      entry({ key: "sam@example.com", login: "sam@example.com", name: "Sam", access: "denied", online: true, devices: [{ name: "sams-laptop", os: "macOS", online: true }, { name: "sams-phone", online: false }] }),
      entry({ key: "node:n1", kind: "machine", name: "build-box", tags: ["tag:ci"], os: "linux", access: "allowed", role: "dev" }),
      entry({ key: "kim@example.com", login: "kim@example.com", name: "Kim", claimedBy: "kim-github", devices: [] }),
      entry({ key: "lee@example.com", login: "lee@example.com", name: "Lee", devices: [{ name: "lees-pc", online: false }] }),
    ],
  },
});
const studio: ManageState = { section: "studio", index: 0, role: "dev", message: "" };
const press = (s: ManageState, d: Data, ...keys: string[]) => {
  let state = s;
  let act: ReturnType<typeof manageKey>["act"];
  for (const k of keys) ({ state, act } = manageKey(state, d, k.length === 1 ? { char: k } : (k as "enter")));
  return { state, act };
};

test("the Studio tab draws the Tailscale card and every tailnet row with its access", () => {
  const text = manageScreen({ ...studio, index: 1 }, tailnetData(), { w: 110, h: 40, now: NOW }).join("\n");
  assert.match(text, /The studio is on tail1234\.ts\.net as glassgames\.tail1234\.ts\.net\./);
  assert.match(text, /This computer is on tailhost\.ts\.net, so its devices can't reach the studio\./);
  assert.match(text, /m Move to another tailnet…/);
  assert.match(text, /Nobody gets in by being on the tailnet: everyone starts at Deny\./);
  assert.match(text, /● owner@example\.com {2}signed the studio in {2}·  Owner: change in People/);
  assert.match(text, /▸ ● sam@example\.com {2}·  Deny \(you set it\)\n {6}sams-laptop, sams-phone/, "a Deny the host set reads apart from the default");
  assert.match(text, /○ build-box {2}·  Allow \(dev\)\n {6}tag:ci, linux/);
  assert.match(text, /kim@example\.com {2}·  Comes in as kim-github/);
  assert.match(text, /a allow · x deny · m move to another tailnet/);
  assert.match(manageScreen(studio, data({ tailnet: { ...tailnetData().tailnet!, entries: [] } }), { w: 110, h: 40, now: NOW }).join("\n"), /Nobody else is on the studio's tailnet\./);
  assert.match(manageScreen(studio, data({ tailnetError: "the studio isn't running" }), { w: 110, h: 40, now: NOW }).join("\n"), /the studio isn't running/);
  const small = manageScreen({ ...studio, index: 4 }, tailnetData(), { w: 50, h: 14, now: NOW });
  for (const l of small) assert.ok([...l].length <= 50);
  assert.equal(small.length, 14);
});

test("Allow on a Deny row asks twice and passes afterDeny; a default row asks once; Deny acts at once", () => {
  const d = tailnetData();
  const lee = press({ ...studio, index: 4 }, d, "a", "v");
  assert.match(lee.state.confirm!.what, /^Allow lee@example\.com as viewer\? They can join the studio from any device signed in as them\./);
  assert.deepEqual(press(lee.state, d, "y").act, { kind: "tailnet-allow", key: "lee@example.com", name: "lee@example.com", role: "viewer", afterDeny: false });
  assert.equal(press(lee.state, d, "n").act, undefined);
  const sam = press({ ...studio, index: 1 }, d, "a", "d");
  assert.equal(sam.act, undefined);
  assert.match(sam.state.confirm!.what, /^You set sam@example\.com to Deny\. Allow them anyway\?/);
  const second = press(sam.state, d, "y");
  assert.equal(second.act, undefined, "one yes is not enough");
  assert.match(second.state.confirm!.what, /^Are you sure\? sam@example\.com gets into the studio as dev\./);
  assert.deepEqual(press(second.state, d, "y").act, { kind: "tailnet-allow", key: "sam@example.com", name: "sam@example.com", role: "dev", afterDeny: true });
  assert.equal(press(second.state, d, "n").act, undefined, "cancel on the second does nothing");
  assert.equal(press(sam.state, d, "x").act, undefined, "cancel on the first does nothing");
  assert.equal(press({ ...studio, index: 1 }, d, "a", "z").act, undefined, "a role other than d or v leaves it");
  assert.match(press({ ...studio, index: 2 }, d, "a", "d").state.confirm!.what, /Only this machine comes in; others with its tags don't\./);
  assert.deepEqual(press({ ...studio, index: 2 }, d, "x").act, { kind: "tailnet-deny", key: "node:n1", name: "build-box" });
  assert.equal(press({ ...studio, index: 1 }, d, "x").act, undefined);
});

test("owner and claimed rows can't be changed here", () => {
  const d = tailnetData();
  for (const [index, words] of [[0, /Owner: change in People/], [3, /Comes in as kim-github/]] as const) {
    for (const k of ["a", "x"]) {
      const r = press({ ...studio, index }, d, k);
      assert.equal(r.act, undefined);
      assert.equal(r.state.pick, undefined);
      assert.equal(r.state.confirm, undefined);
      assert.match(r.state.message, words);
    }
  }
});

test("the tailnet actions call ggd host with the role and afterDeny, and a failure shows its words", async () => {
  const calls: [string[], Record<string, unknown> | undefined][] = [];
  const deps: ManageDeps = { ...extras, settings: () => ({}), hosting: () => true, host: async (p, o) => {
    calls.push([p, o]);
    if (p[1] === "deny") throw new Error("no such row\nmore");
    return {};
  } };
  assert.match((await act(deps, { kind: "tailnet-allow", key: "sam@example.com", name: "sam@example.com", role: "dev", afterDeny: true })).message, /sam@example\.com may come in as dev/);
  assert.deepEqual(calls[0], [["tailnet", "allow", "sam@example.com"], { role: "dev", afterDeny: true }]);
  await act(deps, { kind: "tailnet-allow", key: "k", name: "k", role: "viewer", afterDeny: false });
  assert.deepEqual(calls[1], [["tailnet", "allow", "k"], { role: "viewer" }]);
  assert.equal((await act(deps, { kind: "tailnet-deny", key: "k", name: "k" })).message, "Couldn't do that: no such row");
  const loaded = await loadData({ ...deps, host: async (p) => { if (p[0] === "tailnet") throw new Error("the studio isn't running"); return {}; } }, undefined, { games: false, engine: false, tailnet: true });
  assert.equal(loaded.tailnetError, "the studio isn't running");
});

test("moving to another tailnet: a confirmation that names the CLI route, the link as text, and watching until the studio is on a new tailnet", async () => {
  const d = tailnetData();
  const asked = press(studio, d, "m");
  assert.match(asked.state.confirm!.what, /^Move the studio to another tailnet\? It signs out of tail1234\.ts\.net and signs in again with the account you choose\. Everyone in the studio is disconnected; machines allowed on tail1234\.ts\.net and open invite codes are removed\./);
  assert.match(asked.state.confirm!.what, /ggd host tailscale move --auth-key-file/);
  assert.deepEqual(press(asked.state, d, "y").act, { kind: "tailnet-move" });
  assert.equal(press(asked.state, d, "n").act, undefined);
  const calls: [string[], Record<string, unknown> | undefined][] = [];
  const answer = (move: unknown): ManageDeps => ({ ...extras, settings: () => ({}), hosting: () => true, host: async (p, o) => (calls.push([p, o]), { move }) });
  const r = await act(answer({ from: "tail1234.ts.net", state: "sign-in", url: "https://login.tailscale.com/a/abc", notes: ["1 machine removed."] }), { kind: "tailnet-move" });
  assert.deepEqual(calls[0], [["tailscale", "move"], { noWait: true }]);
  assert.equal(r.move!.url, "https://login.tailscale.com/a/abc");
  const link = manageScreen({ ...studio, move: r.move }, d, { w: 110, h: 40, now: NOW }).join("\n");
  assert.match(link, /Waiting for the studio's sign-in/);
  assert.match(link, /Open this in a browser: https:\/\/login\.tailscale\.com\/a\/abc/);
  assert.equal((await act(answer({ from: null, state: "sign-in", url: "https://evil.example.com/x", notes: [] }), { kind: "tailnet-move" })).move!.url, undefined, "a link that isn't Tailscale's is never shown");
  const waiting = { ...studio, move: { ...r.move!, since: 1000 } };
  assert.equal(tickMove(waiting, data({ tailscale: { online: true, tailnet: "tail1234.ts.net" } }), 1010).state.move!.done, undefined);
  assert.equal(tickMove(waiting, data({ tailscale: { online: false } }), 1010).finished, false);
  const done = tickMove(waiting, data({ tailscale: { online: true, tailnet: "tail9.ts.net" } }), 1010);
  assert.equal(done.finished, true);
  assert.match(manageScreen(done.state, d, { w: 110, h: 40, now: NOW }).join("\n"), /The studio is on tail9\.ts\.net now\.\n {2}1 machine removed\./);
  assert.equal(tickMove(waiting, data(), 1000 + 15 * 60 + 1).state.move, undefined, "gives up after 15 minutes");
  assert.equal(press(waiting, d, "esc").state.move, undefined);
  assert.equal(press(waiting, d, "esc").act, undefined, "esc stops waiting, it doesn't close the screen");
});
