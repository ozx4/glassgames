import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  foreignBlocks,
  loadWindowRecord,
  newWindowId,
  ownPaneId,
  recordBlocks,
  recordDir,
  removeWindowRecord,
  rexWindowOf,
  saveWindowRecord,
  startWindowGuard,
  sweepWindow,
  tmuxWindowOf,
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
  assert.deepEqual((await sweepWindow(rec, B(1), deps)).map((b) => b.id), [B(3), B(4)]);
  assert.deepEqual(closed, [`rex ${B(3)}`, `rex ${B(4)}`]);
  assert.deepEqual(asked, [`rex /opt/rex ${B(1)}`]);
  closed.length = 0;
  assert.deepEqual(await sweepWindow(rec, B(2), deps), [], "the studio pane, or any other, never guards on the agent's record");
  assert.deepEqual(await sweepWindow(rec, undefined, deps), []);
  assert.deepEqual(await sweepWindow(undefined, B(1), deps), [], "not written yet");
  assert.deepEqual(closed, []);
  assert.deepEqual((await sweepWindow({ mux: "tmux", blocks: ["%1", "%2"] }, "%1", deps)).map((b) => b.id), ["%7"]);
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
  assert.deepEqual((await sweepWindow(rec, "%1", deps, mem)).map((b) => b.id), ["%5"]);
  assert.deepEqual(restored, ["%1 as-laid-out"]);
  // a clean sweep remembers the window as it is now (the person resized it), and that is what comes back next time
  layoutNow = "resized-by-person";
  assert.deepEqual(await sweepWindow(rec, "%1", deps, mem), []);
  panes = "%1\n%2\n%6\n%7\n";
  await sweepWindow(rec, "%1", deps, mem);
  assert.deepEqual(restored, ["%1 as-laid-out", "%1 resized-by-person"], "put back once, after both are closed");
  // nothing closed: nothing put back
  await sweepWindow(rec, "%1", deps, mem);
  assert.equal(restored.length, 2);
  // without a layout to go back to (Rex, or an older record) the close alone happens
  panes = "%1\n%2\n%8\n";
  const bare: GuardDeps = { window: deps.window, close: deps.close };
  assert.deepEqual((await sweepWindow({ mux: "tmux", blocks: ["%1", "%2"] }, "%1", bare, {})).map((b) => b.id), ["%8"]);
  assert.equal(restored.length, 2);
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
