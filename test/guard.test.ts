import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  foreignBlocks,
  liveRecord,
  loadWindowRecord,
  newWindowId,
  noteOpenedPane,
  openedPanes,
  ownPaneId,
  recordBlocks,
  recordDir,
  removeWindowRecord,
  rexWindowOf,
  saveWindowRecord,
  startWindowGuard,
  sweepWindow,
  tmuxWindowOf,
  withWindowGuard,
  type GuardDeps,
  type WindowBlock,
  type WindowRecord,
} from "../src/workspace/guard.ts";

const B = (n: number) => `block:00000000-0000-0000-0000-${String(n).padStart(12, "0")}`;
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "gg-guard-"));

/** `rex window ls --json` as Rex writes it: the game's window (agent, studio, two sidecars, a float) and another one. */
const REX_LS = JSON.stringify({
  revision: 4,
  session_id: "session:s1",
  label: "star-fall",
  windows: [
    {
      window_id: "window:w1",
      label: "star-fall",
      layers: [
        {
          kind: "tiled",
          blocks: [
            { block_id: B(1), label: "agent" },
            { block_id: B(2), label: "studio" },
            { block_id: B(3), label: "packages" },
            { block_id: B(4), label: "sidecar" },
            { block_id: B(5), label: "GlassGames shell" },
          ],
        },
        { kind: "floating", blocks: [{ block_id: B(6), label: "a person's float" }] },
      ],
    },
    { window_id: "window:w2", label: "elsewhere", layers: [{ kind: "tiled", blocks: [{ block_id: B(9), label: "theirs" }] }] },
  ],
});

test("foreign panes: only tiled ones GlassGames didn't lay out or label, and none unless the agent's pane is in the window", () => {
  const blocks = rexWindowOf(REX_LS, B(1))!;
  assert.deepEqual(foreignBlocks(blocks, [B(1), B(2)]).map((b) => b.label), ["packages", "sidecar"]);
  assert.deepEqual(foreignBlocks(blocks, undefined), [], "no record yet: nothing is foreign");
  assert.deepEqual(foreignBlocks(blocks, []), []);
  assert.deepEqual(foreignBlocks(blocks, [B(77), B(2)]), [], "a record whose agent isn't here is not this window's");
  assert.equal(rexWindowOf(REX_LS, B(9))!.length, 1, "the window a block is in, not the first one");
  assert.equal(rexWindowOf(REX_LS, B(42)), undefined);
  assert.equal(rexWindowOf("not json", B(1)), undefined);
  assert.deepEqual(tmuxWindowOf("%3\n%4\n%9\nnoise\n"), [{ id: "%3", tiled: true }, { id: "%4", tiled: true }, { id: "%9", tiled: true }]);
});

test("a sweep runs only in the pane the record names first, and closes the rest of what isn't the game's", async () => {
  const closed: string[] = [];
  const asked: string[] = [];
  const deps: GuardDeps = {
    window: async (mux, bin, pane) => (asked.push(`${mux} ${bin ?? "-"} ${pane}`), mux === "rex" ? rexWindowOf(REX_LS, pane) : tmuxWindowOf("%1\n%2\n%7\n")),
    close: async (mux, _bin, pane) => void closed.push(`${mux} ${pane}`),
  };
  const rec: WindowRecord = { mux: "rex", bin: "/opt/rex", blocks: [B(1), B(2)] };
  const mem = {};
  assert.deepEqual(await sweepWindow(rec, B(1), deps, mem), [], "seen once: not yet");
  assert.deepEqual(closed, []);
  assert.deepEqual((await sweepWindow(rec, B(1), deps, mem)).map((b) => b.id), [B(3), B(4)], "seen twice: closed");
  assert.deepEqual(closed, [`rex ${B(3)}`, `rex ${B(4)}`]);
  assert.deepEqual(asked, [`rex /opt/rex ${B(1)}`, `rex /opt/rex ${B(1)}`]);
  closed.length = 0;
  assert.deepEqual(await sweepWindow(rec, B(2), deps), [], "the studio pane, or any other, never guards on the agent's record");
  assert.deepEqual(await sweepWindow(rec, undefined, deps), []);
  assert.deepEqual(await sweepWindow(undefined, B(1), deps), [], "not written yet");
  assert.deepEqual(closed, []);
  const tm = {};
  await sweepWindow({ mux: "tmux", blocks: ["%1", "%2"] }, "%1", deps, tm);
  assert.deepEqual((await sweepWindow({ mux: "tmux", blocks: ["%1", "%2"] }, "%1", deps, tm)).map((b) => b.id), ["%7"]);
  assert.deepEqual(closed, ["tmux %7"]);
  const blind: GuardDeps = { window: async () => undefined, close: async () => assert.fail("nothing to close without the window") };
  assert.deepEqual(await sweepWindow(rec, B(1), blind), []);
});

test("tmux: after a close the layout is put back, the last one seen clean, else the launcher's; Rex has nothing to put back", async () => {
  let panes = "%1\n%2\n";
  let layoutNow = "clean-1";
  const restored: string[] = [];
  const deps: GuardDeps = {
    window: async () => tmuxWindowOf(panes),
    close: async (_m, _b, pane) => void (panes = panes.replace(`${pane}\n`, "")),
    layout: async () => layoutNow,
    restore: async (_m, _b, pane, layout) => void restored.push(`${pane} ${layout}`),
  };
  const rec: WindowRecord = { mux: "tmux", blocks: ["%1", "%2"], layout: "as-laid-out" };
  // a sidecar before any clean sweep: the launcher's layout goes back
  panes = "%1\n%5\n%2\n";
  const mem = {};
  await sweepWindow(rec, "%1", deps, mem);
  assert.deepEqual((await sweepWindow(rec, "%1", deps, mem)).map((b) => b.id), ["%5"]);
  assert.deepEqual(restored, ["%1 as-laid-out"]);
  // a clean sweep remembers the window as it is now (the person resized it), and that is what comes back next time
  layoutNow = "resized-by-person";
  assert.deepEqual(await sweepWindow(rec, "%1", deps, mem), []);
  panes = "%1\n%2\n%6\n%7\n";
  await sweepWindow(rec, "%1", deps, mem);
  assert.equal(restored.length, 1, "nothing closed on the first sighting, so nothing put back");
  await sweepWindow(rec, "%1", deps, mem);
  assert.deepEqual(restored, ["%1 as-laid-out", "%1 resized-by-person"], "put back once, after both are closed");
  // nothing closed: nothing put back
  await sweepWindow(rec, "%1", deps, mem);
  assert.equal(restored.length, 2);
  // without a layout to go back to (Rex, or an older record) the close alone happens
  panes = "%1\n%2\n%8\n";
  const bare: GuardDeps = { window: deps.window, close: deps.close };
  const m2 = {};
  await sweepWindow({ mux: "tmux", blocks: ["%1", "%2"] }, "%1", bare, m2);
  assert.deepEqual((await sweepWindow({ mux: "tmux", blocks: ["%1", "%2"] }, "%1", bare, m2)).map((b) => b.id), ["%8"]);
  assert.equal(restored.length, 2);
});

test("a pane the studio opens is the game's: noted as it opens, kept by the guard; a pane noted between sweeps is never caught", async () => {
  const home = tmp();
  const settings = path.join(home, "workspace.json");
  const id = "00000000000000dd";
  saveWindowRecord(id, { mux: "rex", blocks: [B(1), B(2)] }, settings);
  assert.deepEqual(liveRecord(id, settings)!.blocks, [B(1), B(2)]);
  noteOpenedPane(B(3), settings);
  noteOpenedPane("block:../../etc", settings);
  noteOpenedPane(B(3), settings);
  assert.deepEqual(liveRecord(id, settings)!.blocks, [B(1), B(2), B(3)], "added once, the agent still first");
  assert.equal((fs.statSync(path.join(recordDir(settings), "opened")).mode & 0o777).toString(8), "600");
  // the list keeps the newest
  for (let i = 0; i < 450; i++) noteOpenedPane(B(1000 + i), settings);
  const kept = openedPanes(settings);
  assert.ok(kept.length <= 400 && kept.includes(B(1449)) && !kept.includes(B(3)), String(kept.length));
  // a tmux record never takes Rex panes from the list
  saveWindowRecord("00000000000000ee", { mux: "tmux", blocks: ["%1"] }, settings);
  assert.deepEqual(liveRecord("00000000000000ee", settings)!.blocks, ["%1"]);
  // the race the two sightings cover: the studio's editor pane is in the window one sweep before it is noted
  let window: WindowBlock[] = [{ id: B(1), tiled: true }, { id: B(2), tiled: true }, { id: B(500), label: "player.ts", tiled: true }];
  const closed: string[] = [];
  const deps: GuardDeps = { window: async () => window, close: async (_m, _b, p) => void closed.push(p) };
  const mem = {};
  await sweepWindow(liveRecord(id, settings), B(1), deps, mem);
  noteOpenedPane(B(500), settings);
  await sweepWindow(liveRecord(id, settings), B(1), deps, mem);
  await sweepWindow(liveRecord(id, settings), B(1), deps, mem);
  assert.deepEqual(closed, [], "the editor pane stays");
  // a pane that leaves before its second sighting isn't closed either, and one that comes back starts over
  window = [...window, { id: B(501), tiled: true }];
  await sweepWindow(liveRecord(id, settings), B(1), deps, mem);
  window = window.filter((b) => b.id !== B(501));
  await sweepWindow(liveRecord(id, settings), B(1), deps, mem);
  window = [...window, { id: B(501), tiled: true }];
  await sweepWindow(liveRecord(id, settings), B(1), deps, mem);
  assert.deepEqual(closed, []);
  await sweepWindow(liveRecord(id, settings), B(1), deps, mem);
  assert.deepEqual(closed, [B(501)]);
  fs.rmSync(home, { recursive: true });
});

test("the agent pane's guard: on only with a window and the setting on, and its record goes however the pane ends", async () => {
  const home = tmp();
  const settings = path.join(home, "workspace.json");
  const id = "00000000000000ff";
  const started: unknown[] = [];
  let stopped = 0;
  const start = ((o: unknown) => (started.push(o), () => void stopped++)) as unknown as typeof startWindowGuard;
  const env = { REX_BLOCK: B(1) };
  saveWindowRecord(id, { mux: "rex", blocks: [B(1)] }, settings);
  assert.equal(await withWindowGuard(id, { settingsFile: settings, enabled: true, env, start }, async () => 7), 7);
  assert.equal(started.length, 1);
  assert.equal(stopped, 1);
  assert.equal(loadWindowRecord(id, settings), undefined, "removed when the pane ends");
  saveWindowRecord(id, { mux: "rex", blocks: [B(1)] }, settings);
  await assert.rejects(withWindowGuard(id, { settingsFile: settings, enabled: true, env, start }, async () => assert.fail("crash")));
  assert.equal(started.length, 2);
  assert.equal(stopped, 2);
  assert.equal(loadWindowRecord(id, settings), undefined, "and when it crashes");
  await withWindowGuard(id, { settingsFile: settings, enabled: false, env, start }, async () => 0);
  await withWindowGuard(undefined, { settingsFile: settings, enabled: true, env, start }, async () => 0);
  assert.equal(started.length, 2, "ownWindows false, or no window from the launcher: no guard");
  // the pane closed while its selector is up: the record goes, and the signal then ends the process as before
  saveWindowRecord(id, { mux: "rex", blocks: [B(1)] }, settings);
  const raised: string[] = [];
  const before = process.listenerCount("SIGHUP");
  await withWindowGuard(id, { settingsFile: settings, enabled: true, env, start, reraise: (s) => void raised.push(s) }, async () => {
    assert.equal(process.listenerCount("SIGHUP"), before + 1);
    process.emit("SIGHUP", "SIGHUP");
    assert.equal(loadWindowRecord(id, settings), undefined, "removed on the signal");
    assert.deepEqual(before ? [] : raised, before ? [] : ["SIGHUP"], "ended as if nobody had listened");
  });
  assert.equal(process.listenerCount("SIGHUP"), before, "its handler goes with it");
  // while an agent runs, the agent pane's own handler takes the signal on to the agent: only the record goes
  saveWindowRecord(id, { mux: "rex", blocks: [B(1)] }, settings);
  raised.length = 0;
  const agentHandler = () => {};
  await withWindowGuard(id, { settingsFile: settings, enabled: true, env, start, reraise: (s) => void raised.push(s) }, async () => {
    process.on("SIGTERM", agentHandler);
    process.emit("SIGTERM", "SIGTERM");
    process.off("SIGTERM", agentHandler);
  });
  assert.deepEqual(raised, [], "not ended under the agent");
  // the guard it starts reads the live record, studio panes included
  noteOpenedPane(B(9), settings);
  saveWindowRecord(id, { mux: "rex", blocks: [B(1)] }, settings);
  let rec: (() => WindowRecord | undefined) | undefined;
  await withWindowGuard(id, { settingsFile: settings, enabled: true, env, start: ((o: { record: () => WindowRecord | undefined }) => ((rec = o.record), () => {})) as unknown as typeof startWindowGuard }, async () => {
    assert.deepEqual(rec!()!.blocks, [B(1), B(9)]);
  });
  fs.rmSync(home, { recursive: true });
});

test("this pane's id comes from the terminal the record is for", () => {
  assert.equal(ownPaneId("rex", { REX_BLOCK: B(1) }), B(1));
  assert.equal(ownPaneId("tmux", { TMUX: "/tmp/tmux-501/default,1,0", TMUX_PANE: "%4" }), "%4");
  assert.equal(ownPaneId("tmux", { TMUX_PANE: "%4" }), undefined, "a leftover TMUX_PANE outside tmux");
  assert.equal(ownPaneId("rex", {}), undefined);
});

test("window records: written and read by id, agent first, junk dropped, a week kept, removed when the pane ends", () => {
  const home = tmp();
  const settings = path.join(home, "workspace.json");
  const id = newWindowId();
  assert.match(id, /^[0-9a-f]{16}$/);
  assert.notEqual(newWindowId(), id);
  assert.deepEqual(recordBlocks([B(1), B(2), B(3)], B(2)), [B(2), B(1), B(3)]);
  assert.deepEqual(recordBlocks(["%1", "%2"], undefined), ["%1", "%2"]);
  assert.equal(loadWindowRecord(id, settings), undefined, "not written yet");
  saveWindowRecord(id, { mux: "rex", bin: "/opt/rex", blocks: [B(1), B(2)] }, settings);
  assert.deepEqual(loadWindowRecord(id, settings), { mux: "rex", bin: "/opt/rex", blocks: [B(1), B(2)] });
  assert.equal((fs.statSync(path.join(recordDir(settings), `${id}.json`)).mode & 0o777).toString(8), "600");
  // what a record may hold: its terminal's own pane ids, an absolute program
  const raw = path.join(recordDir(settings), "00000000000000bb.json");
  fs.writeFileSync(raw, JSON.stringify({ mux: "tmux", bin: "tmux", blocks: ["%1", B(2), "%3; rm -rf", 5], layout: 7 }));
  assert.deepEqual(loadWindowRecord("00000000000000bb", settings), { mux: "tmux", blocks: ["%1"] });
  fs.writeFileSync(raw, JSON.stringify({ mux: "tmux", bin: "/usr/local/bin/sh", blocks: ["%1"] }));
  assert.deepEqual(loadWindowRecord("00000000000000bb", settings), { mux: "tmux", blocks: ["%1"] }, "a program that isn't the record's terminal is never run");
  fs.writeFileSync(raw, JSON.stringify({ mux: "tmux", blocks: ["%1"], layout: "{\"V\":2}" }));
  assert.deepEqual(loadWindowRecord("00000000000000bb", settings), { mux: "tmux", blocks: ["%1"], layout: "{\"V\":2}" });
  fs.writeFileSync(raw, JSON.stringify({ mux: "kitty", blocks: ["%1"] }));
  assert.equal(loadWindowRecord("00000000000000bb", settings), undefined);
  assert.equal(loadWindowRecord("../workspace", settings), undefined, "an id is never a path");
  assert.throws(() => saveWindowRecord("../x", { mux: "rex", blocks: [B(1)] }, settings));
  // a record older than a week goes when the next is written
  const old = new Date(Date.now() - 8 * 86_400_000);
  fs.utimesSync(raw, old, old);
  saveWindowRecord("00000000000000cc", { mux: "tmux", blocks: ["%1"] }, settings);
  assert.ok(!fs.existsSync(raw));
  assert.ok(loadWindowRecord(id, settings), "a fresh one stays");
  removeWindowRecord(id, settings);
  assert.equal(loadWindowRecord(id, settings), undefined);
  removeWindowRecord("nonsense", settings);
  fs.rmSync(home, { recursive: true });
});

test("the guard sweeps once the record is there, on every tick, and stops when told", async () => {
  let rec: WindowRecord | undefined;
  let window: WindowBlock[] = [{ id: B(1), tiled: true }, { id: B(2), tiled: true }];
  const closed: string[] = [];
  const deps: GuardDeps = {
    window: async () => window,
    close: async (_m, _b, pane) => {
      closed.push(pane);
      window = window.filter((b) => b.id !== pane);
    },
  };
  const seen: string[] = [];
  const stop = startWindowGuard({ record: () => rec, env: { REX_BLOCK: B(1) }, deps, everyMs: 5, onClosed: (b) => seen.push(b.id) });
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  await wait(20);
  assert.deepEqual(closed, [], "while the layout is still being made, nothing is closed");
  rec = { mux: "rex", blocks: [B(1), B(2)] };
  window = [...window, { id: B(3), label: "packages", tiled: true }];
  await wait(30);
  assert.deepEqual(closed, [B(3)]);
  window = [...window, { id: B(4), label: "sidecar", tiled: true }];
  await wait(30);
  assert.deepEqual(closed, [B(3), B(4)], "a sidecar from the next agent the pane starts goes too");
  assert.deepEqual(seen, [B(3), B(4)]);
  stop();
  window = [...window, { id: B(5), tiled: true }];
  await wait(30);
  assert.deepEqual(closed, [B(3), B(4)], "stopped");
});
