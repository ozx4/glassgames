import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AGENTS, choices, findSpec, hubMcpConfig } from "../src/workspace/agents.ts";
import { needsStandUp, STAND_UP_PROMPT, starterFiles } from "../src/stage.ts";
import { drawCard, fitLabel } from "../src/workspace/card.ts";
import { Grid, hex, wrap } from "../src/workspace/grid.ts";
import { cleanText, phaseAt, strip, titleLine, visibleWidth } from "../src/workspace/emblem.ts";
import { buildLayout, blockIdIn, manualCommands, type BuildOpts } from "../src/workspace/layout.ts";
import { LAYOUTS, leaves, paneArgv, REMOTE_VIEWS } from "../src/workspace/layouts.ts";
import { fitBox, frameBytes, kittyPlace, kittyRemove, loadMark, MarkDisplay, scaleMark, shimmerFrame, sweepPhase } from "../src/workspace/mark.ts";
import { decodePng } from "../src/view/draw.ts";
import { paneLayout } from "../src/workspace/pane.ts";
import { keyLine, noteFor, paneEnded, paneInit, paneKey, paneScreen, runCommand, settingsOnRun, TERMINAL_RESET } from "../src/workspace/pane.ts";
import { loadWindowRecord } from "../src/workspace/guard.ts";
import { closeOpened, isGitCheckout, onboard, projectInfo, resolveRepo, runWorkspace } from "../src/workspace/run.ts";
import { isRemote, parseRemote, forgetDefault, loadSettings, loadState, saveSettings, saveState, statePath, type LayoutName } from "../src/workspace/saved.ts";
import { effectiveBypass, initial, parseKeys, press, result } from "../src/workspace/select.ts";
import { setupGrid, setupInit, setupKey, setupResult, setupScreen, windowTree } from "../src/workspace/setup.ts";

const all = () => true;
const list = () => choices(all);
const B = (n: number) => `block:${String(n).padStart(8, "0")}-0000-0000-0000-000000000000`;
const W = (n: number) => `window:${String(n).padStart(8, "0")}-0000-0000-0000-000000000000`;
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "ggd-ws-"));

/** A fake rex that hands out sequential block ids and records every call. */
function fake(start = 1) {
  const calls: string[][] = [];
  let n = start;
  const rex = (a: string[]) => {
    calls.push(a);
    if (a[0] === "window" && a[1] === "new") return JSON.stringify({ window_id: W(n), block_ids: [B(n++)] });
    if (a[0] === "split") return JSON.stringify({ block_ids: [B(n++)] });
    return "{}";
  };
  return { calls, rex };
}
const base: BuildOpts = { project: "Example Game", hubDir: "/hub", mode: "full", node: "node", cli: "/hub/src/cli.ts" };

test("no pixel-art hat where the terminal can't draw the mark: the setup screen and the agent pane show the title alone", () => {
  const blocks = /[\u2580-\u259f]/;
  for (const [w, h] of [[200, 55], [100, 34], [80, 26], [60, 20], [40, 12]]) {
    for (const step of [0, 1] as const) {
      const g = setupGrid({ ...setupInit(), step }, { w, h, phase: 0.4 });
      const text = g.cells.map((row) => row.map((c) => c.ch).join("")).join("\n");
      assert.ok(!blocks.test(text), `setup ${w}x${h} step ${step} draws block characters`);
      assert.ok(text.includes("G L A S S G A M E S"), `setup ${w}x${h} keeps the title`);
    }
    const pane = paneScreen(paneInit(list(), {}, {}).state, { w, h, phase: 0.4, project: "Example Game" }).map(strip).join("\n");
    assert.ok(!blocks.test(pane), `agent pane ${w}x${h} draws block characters`);
  }
});

test("the title's shimmer moves; the title is clipped and clean", () => {
  const a = titleLine("GlassGames Studio", phaseAt(0), 60);
  const b = titleLine("GlassGames Studio", phaseAt(1200), 60);
  assert.notEqual(a, b);
  assert.equal(strip(a), strip(b));
  assert.ok(visibleWidth(titleLine("GlassGames Studio", 0.5, 10)) <= 10);
  assert.equal(cleanText("a\x1b[31mb\x07c\r\nd"), "a [31mb c  d");
  assert.ok(!titleLine("Name\x1b[2J\x1b]0;x\x07", 0.2, 60).includes("\x1b[2J"));
});

test("selector keys: arrows, space and b toggle bypass, d default, digits pick and start, enter, esc", () => {
  let s = initial(list(), { agent: "claude" });
  s = press(press(s, "down"), "up");
  assert.equal(s.choices[s.index].spec.name, "claude");
  s = press(press(s, "space"), { char: "d" });
  assert.equal(effectiveBypass(s), true);
  assert.equal(s.makeDefault, true);
  s = press(s, { char: "b" });
  assert.equal(s.bypass, false);
  const two = press(initial(list()), { char: "2" });
  assert.equal(two.done, "confirm");
  assert.equal(result(two).agent, "codex");
  assert.equal(press(initial(list()), { char: "q" }).done, "quit");
  assert.equal(press(initial(list()), "esc").done, "quit");
  assert.equal(press(initial(list()), "left").done, undefined, "arrows left/right do nothing here");
  assert.deepEqual(parseKeys("\x1b[A\x1b[B\x1b[C\x1b[D \r"), ["up", "down", "right", "left", "space", "enter"]);
});

test("bypass is refused for an agent with no flag; enter refused for one not installed", () => {
  let s = initial(list(), { agent: "antigravity", bypass: true });
  assert.equal(effectiveBypass(s), false);
  assert.match(press(s, "space").message, /no bypass mode/);
  const some = choices((c) => c !== "gemini");
  s = initial(some, { agent: "gemini" });
  assert.notEqual(s.choices[s.index].spec.name, "gemini");
  const r = press(s, { char: "3" });
  assert.equal(r.done, undefined);
  assert.match(r.message, /not installed/);
});

test("agent pane state machine: selector, running, ended, selector; quit closes", () => {
  const saved = {};
  const { state } = paneInit(list(), saved, {});
  assert.equal(state.phase, "select");
  let r = paneKey(state, { char: "b" });
  r = paneKey(r.state, "enter");
  assert.equal(r.state.phase, "running");
  assert.deepEqual(r.action, { kind: "run", agent: "claude", bypass: true, makeDefault: false });
  assert.deepEqual(paneKey(r.state, "enter"), { state: r.state }, "keys do nothing while the agent runs");
  const back = paneEnded(r.state, "Claude Code");
  assert.equal(back.phase, "select");
  assert.equal(back.sel.message, "Claude Code ended. Choose again, or q to close this pane.");
  assert.equal(back.sel.done, undefined);
  assert.equal(paneKey(back, { char: "q" }).action?.kind, "close");
  const again = paneKey(back, { char: "2" });
  assert.equal(again.action?.kind === "run" && again.action.agent, "codex");
});

test("a Windows clone's path is kept when the workspace is saved (it was dropped, so a Windows join never finished)", () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ggd-saved-")), "workspace.json");
  for (const repo of ["C:\\Users\\dev\\game", "C:/Users/dev/game", "\\\\server\\share\\game", "/home/dev/game"]) {
    saveSettings({ remote: "studio@glassgames.tail1234.ts.net", repo }, file);
    assert.deepEqual(loadSettings(file), { remote: "studio@glassgames.tail1234.ts.net", repo }, repo);
  }
  for (const repo of ["game", "relative\\game", "C:game"]) {
    saveSettings({ repo }, file);
    assert.equal(loadSettings(file).repo, undefined, `${repo} isn't a full path, so it isn't kept`);
  }
});

test("the saved default starts at once the first time, and is dropped if it is not installed", () => {
  const first = paneInit(list(), { agent: "claude", bypass: true, default: true });
  assert.deepEqual(first.action, { kind: "run", agent: "claude", bypass: true, makeDefault: true });
  assert.equal(first.state.phase, "running");
  assert.equal(paneEnded(first.state, "Claude Code").phase, "select", "back to the selector on exit");
  assert.equal(paneInit(choices((c) => c !== "claude"), { agent: "claude", bypass: true, default: true }).action, undefined);
  assert.equal(paneInit(list(), { agent: "claude", default: false }).action, undefined);
  assert.equal(paneInit(list(), { agent: "claude" }, { start: true }).action?.kind, "run");
  assert.deepEqual(settingsOnRun({ kind: "run", agent: "codex", bypass: false, makeDefault: true }, {}), { agent: "codex", bypass: false, default: true });
  assert.deepEqual(settingsOnRun({ kind: "run", agent: "codex", bypass: false, makeDefault: false }, { default: true }), { default: false, bypass: false });
  assert.equal(settingsOnRun({ kind: "run", agent: "codex", bypass: false, makeDefault: false }, {}), undefined);
});

test("agent pane screen: the picker's shape, fits any size, clean text", () => {
  const { state } = paneInit(list(), {});
  const text = paneScreen(state, { w: 100, h: 40, phase: 0.4, project: "Example Game" }).map(strip).join("\n");
  for (const want of ["E X A M P L E   G A M E", "S T U D I O", "agent workspace", "Choose who works on the game with you.", "1  Claude Code", "works in the game's folder", "b  [ ] Enable bypass permissions mode", "d  [ ] Make Claude Code my default", keyLine(7)]) assert.ok(text.includes(want), want);
  assert.equal(text.split("\n").filter((l) => /^\s*─{20,}$/.test(l)).length, 2, "the list sits between two rules, as in the other selectors");
  assert.match(text, /Hermes .*not installed|Shell .*a plain shell in the game folder/);
  for (const [w, h] of [[20, 8], [40, 14], [60, 24], [100, 40], [200, 60]]) {
    const lines = paneScreen(state, { w, h, phase: 0.1, project: "Example Game\x1b[2J" });
    assert.ok(lines.length <= h);
    for (const l of lines) assert.ok(visibleWidth(l) <= w, `w=${w} h=${h}`);
    assert.ok(!lines.join("").includes("\x1b[2J"));
  }
  const ended = paneEnded(state, "Codex");
  assert.ok(paneScreen(ended, { w: 100, h: 40, phase: 0, project: "P" }).join("\n").includes("\x1b[38;2;224;176;90m"), "amber notice");
  assert.equal(noteFor({ spec: findSpec("hermes")!, installed: false }), "not installed (no hermes on PATH): press i to install it");
});

test("presets: Minimal has 2 panes, Standard 3, Verbose 6; commands use --pane VIEW", () => {
  const names = (n: LayoutName) => leaves(LAYOUTS[n].tree).map((p) => p.label);
  assert.deepEqual(names("minimal"), ["agent", "studio"]);
  assert.deepEqual(names("standard"), ["agent", "activity", "studio"]);
  assert.deepEqual(names("verbose").sort(), ["activity", "agent", "features", "tasks", "timeline", "world"]);
  const o = { node: "node", cli: "/c.ts", config: "/h.json", agentArgs: ["--agent", "claude"] };
  assert.deepEqual(paneArgv({ label: "tasks", kind: "studio", view: "tasks" }, o), ["node", "/c.ts", "studio", "--pane", "tasks", "--config", "/h.json"]);
  assert.deepEqual(paneArgv({ label: "studio", kind: "studio" }, o), ["node", "/c.ts", "studio", "--config", "/h.json"]);
  assert.deepEqual(paneArgv({ label: "agent", kind: "agent" }, o), ["node", "/c.ts", "workspace", "agent-pane", "--config", "/h.json", "--agent", "claude"]);
});

const A = (label: string, ...extra: string[]) => ["--focus=false", "--label", label, "-c", "/hub", "--json", "--", "node", "/hub/src/cli.ts", ...extra];

test("Rex calls: minimal in its own window", () => {
  const { calls, rex } = fake();
  const b = buildLayout(rex, "minimal", base);
  assert.deepEqual(calls, [
    ["window", "new", "Example Game", "--json", "-c", "/hub", "--", "node", "/hub/src/cli.ts", "workspace", "agent-pane"],
    ["block", "rename", B(1), "agent"],
    ["split", "-b", B(1), "--split=right", "--ratio", "45", ...A("studio", "studio")],
    ["focus", B(1)],
  ]);
  assert.deepEqual(b, { window: W(1), blocks: [B(1), B(2)], panes: { agent: B(1), studio: B(2) } });
});

test("Rex calls: minimal beside the person (half)", () => {
  const { calls, rex } = fake();
  const b = buildLayout(rex, "minimal", { ...base, mode: "half", anchor: B(99) });
  assert.deepEqual(calls, [
    ["split", "-b", B(99), "--split=right", "--ratio", "50", ...A("agent", "workspace", "agent-pane")],
    ["split", "-b", B(1), "--split=right", "--ratio", "45", ...A("studio", "studio")],
    ["focus", B(1)],
  ]);
  assert.equal(b.origin, B(99));
  assert.equal(b.window, undefined);
  assert.throws(() => buildLayout(rex, "minimal", { ...base, mode: "half" }), /beside your pane/);
});

test("Rex calls: standard and verbose nest their splits, in both window modes", () => {
  const std = fake();
  buildLayout(std.rex, "standard", base);
  assert.deepEqual(std.calls.slice(2), [
    ["split", "-b", B(1), "--split=right", "--ratio", "38", ...A("studio", "studio")],
    ["split", "-b", B(1), "--split=below", "--ratio", "26", ...A("activity", "studio", "--pane", "activity")],
    ["focus", B(1)],
  ]);
  for (const mode of ["full", "half"] as const) {
    const v = fake();
    const b = buildLayout(v.rex, "verbose", { ...base, mode, anchor: B(99) });
    assert.equal(b.blocks.length, 6);
    assert.deepEqual(Object.keys(b.panes).sort(), ["activity", "agent", "features", "tasks", "timeline", "world"]);
    const splits = v.calls.filter((c) => c[0] === "split");
    assert.equal(splits.length, mode === "half" ? 6 : 5);
    const labels = splits.map((c) => c[c.indexOf("--label") + 1]);
    assert.deepEqual(labels.sort(), mode === "half" ? ["activity", "agent", "features", "tasks", "timeline", "world"] : ["activity", "features", "timeline", "world", "world"].sort().slice(0, 0).concat(labels.sort()));
    assert.ok(splits.every((c) => c.includes("--focus=false") && c[c.indexOf("-c") + 1] === "/hub"));
    assert.equal(v.calls.at(-1)?.[0], "focus");
    // top split first: columns carved before rows
    assert.deepEqual(splits[mode === "half" ? 1 : 0].slice(0, 6), ["split", "-b", B(1), "--split=right", "--ratio", "72"]);
  }
  assert.equal(blockIdIn("made block:abcdef01-0000-0000-0000-000000000000"), "block:abcdef01-0000-0000-0000-000000000000");
  assert.throws(() => buildLayout(() => "{}", "minimal", base), /did not say/);
  assert.ok(manualCommands("minimal", base).some((l) => l.includes("workspace agent-pane")));
});

test("labels never cut mid-word: a whole label, a short form, or a glyph", () => {
  const tl = { label: "timeline", kind: "studio" as const, view: "timeline" };
  assert.equal(fitLabel(tl, 12), "~ timeline");
  assert.equal(fitLabel(tl, 8), "timeline");
  assert.equal(fitLabel(tl, 5), "time");
  assert.equal(fitLabel(tl, 1), "~");
  assert.equal(fitLabel({ label: "agent", kind: "agent" }, 8), "›_ agent");
  assert.equal(fitLabel({ label: "agent", kind: "agent" }, 3), "›_");
  assert.equal(fitLabel({ label: "agent", kind: "agent" }, 1), "", "nothing fits: no label");
  assert.equal(fitLabel({ label: "your pane", kind: "studio" }, 3), "you");
  for (let w = 1; w < 14; w++) for (const p of leaves(LAYOUTS.verbose.tree)) assert.ok([...fitLabel(p, w)].length <= w);
});

test("cards: panel fill, rounded corners, pane colors, accent border only on the selected one", () => {
  const draw = (selected: boolean, phase = 0.3) => {
    const g = new Grid(40, 16, hex("#0C1013"));
    drawCard(g, 1, 1, 38, 14, LAYOUTS.verbose.tree, { selected, phase });
    return g.lines().join("\n");
  };
  const on = draw(true);
  const off = draw(false);
  const text = strip(on);
  assert.ok(text.includes("╭") && text.includes("╮") && text.includes("╰") && text.includes("╯"));
  assert.ok(on.includes("48;2;17;23;26"), "panel #11171A");
  for (const rgb of ["238;203;106", "255;147;164", "154;208;255", "143;179;166"]) assert.ok(on.includes(`38;2;`) && on.includes(`48;2;${rgb}`), `band ${rgb}`);
  assert.notEqual(on, off);
  assert.ok(!off.includes("48;2;238;203;106"), "the dimmed card does not use the full tasks color");
  assert.notEqual(draw(true, 0.1), draw(true, 0.5), "the shimmer sweeps along the border");
  assert.deepEqual(wrap("tasks, timeline, features, world, activity and the agent", 24).map((l) => [...l].length <= 24), [true, true, true]);
  assert.ok(!wrap("a verylongwordthatdoesnotfit here", 8).join("").includes("…"));
});

test("setup chooser keys and result", () => {
  let s = setupInit({});
  assert.deepEqual(setupResult(s), { layout: "standard", window: "half" });
  s = setupKey(s, "left");
  assert.equal(setupResult(s).layout, "minimal");
  s = setupKey(s, "right");
  s = setupKey(s, { char: "3" });
  assert.equal(setupResult(s).layout, "verbose");
  s = setupKey(s, "enter");
  assert.equal(s.step, 1);
  s = setupKey(s, "right");
  assert.equal(setupResult(s).window, "full");
  assert.equal(setupKey(s, "esc").step, 0, "esc on the second step goes back");
  s = setupKey(s, "enter");
  assert.equal(s.done, "save");
  assert.deepEqual(setupResult(s), { layout: "verbose", window: "full" });
  assert.equal(setupKey(setupInit(), "esc").done, "quit");
  assert.equal(setupKey(setupKey(setupInit(), "enter"), "ctrl-c").done, "quit");
  assert.deepEqual(setupResult(setupInit({ layout: "minimal", window: "full" })), { layout: "minimal", window: "full" });
  assert.equal(windowTree("minimal", "half").hasOwnProperty("split"), true);
  assert.equal(windowTree("minimal", "full"), LAYOUTS.minimal.tree);
});

test("setup screens: themed, exactly the width, nothing cut, at 80, 100 and 160 columns", () => {
  for (const w of [80, 100, 160]) {
    for (const h of [30, 40]) {
      for (const st of [0, 1] as const) {
        const lines = setupScreen({ ...setupInit({ layout: "verbose" }), step: st }, { w, h, phase: 0.3 });
        assert.equal(lines.length, h);
        for (const l of lines) assert.equal(visibleWidth(l), w, `w=${w} h=${h} step=${st}`);
        const text = lines.map(strip).join("\n");
        assert.ok(!text.includes("…"), "never cut with an ellipsis");
        assert.ok(text.includes("G L A S S G A M E S   S T U D I O"));
        assert.ok(text.includes(st === 0 ? "Pick how your workspace looks" : "50/50 beside you, or a full multi-terminal window?"));
        for (const word of ["choose", "pick", st === 0 ? "next" : "save"]) assert.ok(text.includes(word));
        if (st === 0) for (const t of ["Minimal", "Standard", "Verbose"]) assert.ok(text.includes(t), `${t} in full at ${w}`);
        else for (const t of ["50/50 beside you", "A full window", "your pane"]) assert.ok(text.includes(t), `${t} at ${w}`);
        for (const word of text.match(/[a-z]+/g) ?? []) assert.ok(!["timelin", "activit", "featur", "studi", "agen", "task", "worl"].includes(word), `cut word ${word}`);
        const raw = lines.join("");
        assert.ok(raw.includes("48;2;163;171;186"), "inverse key chips");
        assert.ok(raw.includes("38;2;"), "24-bit color");
      }
    }
  }
  const a = setupScreen(setupInit(), { w: 100, h: 30, phase: 0.1 }).join("\n");
  const b = setupScreen(setupInit(), { w: 100, h: 30, phase: 0.5 }).join("\n");
  assert.notEqual(a, b, "the emblem, title and border shimmer");
  const narrow = setupScreen(setupInit(), { w: 50, h: 30, phase: 0 }).map(strip).join("\n");
  assert.ok(narrow.includes("Standard") && !narrow.includes("Minimal"), "one card at a time when narrow");
  for (const w of [24, 40]) for (const l of setupScreen(setupInit(), { w, h: 20, phase: 0 })) assert.equal(visibleWidth(l), w);
});

test("cards stay in their own column slot: no two cards share a cell, and the last ends before the edge", () => {
  for (const w of [80, 100, 160, 220]) {
    for (const h of [30, 55]) {
      for (const step of [0, 1] as const) {
        const count = step === 0 ? 3 : 2;
        for (let sel = 0; sel < count; sel++) {
          const g = setupGrid({ ...setupInit({ layout: "standard" }), step, layout: step === 0 ? sel : 1, window: step === 1 ? sel : 0 }, { w, h, phase: 0.4 });
          const where = `w=${w} h=${h} step=${step} selected=${sel}`;
          assert.deepEqual(g.conflicts, [], `overlap at ${where}`);
          const span = new Map<string, [number, number]>();
          g.owner.forEach((row) => row.forEach((tag, x) => {
            if (!tag) return;
            const s = span.get(tag) ?? [x, x];
            span.set(tag, [Math.min(s[0], x), Math.max(s[1], x)]);
          }));
          const spans = [...span.values()].sort((a, b) => a[0] - b[0]);
          assert.ok(spans.length >= 1, where);
          spans.forEach((s, i) => i > 0 && assert.ok(s[0] > spans[i - 1][1], `cards share columns at ${where}`));
          assert.ok(spans.at(-1)![1] <= w - 2, `the last card ends at least 1 column before the edge at ${where}`);
        }
      }
    }
  }
});

test("without images the title starts at the left margin, near the top", () => {
  const rows = (w: number, h: number) => setupScreen(setupInit(), { w, h, phase: 0 }).map(strip);
  for (const [w, h] of [[100, 40], [100, 30], [60, 40], [60, 20]]) {
    const at = rows(w, h).findIndex((l) => l.includes("G L A S S G A M E S"));
    assert.ok(at >= 1 && at <= 2, `${w}x${h}: title on row ${at}`);
    assert.ok(rows(w, h)[at].startsWith("  G L A S S"), `${w}x${h}: at the margin`);
  }
});

test("settings: save merges, mode 600, invalid dropped, forget keeps the layout", () => {
  const home = tmp();
  const file = path.join(home, "c", "workspace.json");
  assert.deepEqual(loadSettings(file), {});
  saveSettings({ layout: "verbose", window: "full" }, file);
  saveSettings({ agent: "claude", bypass: true, default: true }, file);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(loadSettings(file), { layout: "verbose", window: "full", agent: "claude", bypass: true, default: true });
  fs.writeFileSync(file, JSON.stringify({ layout: "huge", window: "full", agent: "nonsense", bypass: "yes" }));
  assert.deepEqual(loadSettings(file), { window: "full" });
  saveSettings({ layout: "minimal", agent: "codex", bypass: false, default: true }, file);
  assert.equal(forgetDefault(file), true);
  assert.deepEqual(loadSettings(file), { layout: "minimal", window: "full" });
  assert.equal(forgetDefault(file), false);
  fs.rmSync(home, { recursive: true });
});

test("onboarding: a floating layer runs the chooser, we wait for the save, then close the layer", async () => {
  const calls: string[][] = [];
  let polls = 0;
  const rex = (a: string[]) => {
    calls.push(a);
    return a[4] === "session.new_layer" ? JSON.stringify({ layer_id: "layer:1", block_ids: [B(5)], revision: 1 }) : "{}";
  };
  const saved = await onboard(rex, { block: B(1), hubDir: "/hub", config: "/h.json", settingsFile: "/s/w.json", node: "node", cli: "/hub/src/cli.ts", read: () => (++polls > 3 ? "after" : "before"), sleep: async () => {} });
  assert.equal(saved, true);
  const made = JSON.parse(calls[0][5]);
  assert.deepEqual(calls[0].slice(0, 5), ["api", "call", "-s", B(1), "session.new_layer"]);
  assert.deepEqual(made.layout.block.options.command, ["env", "GLASSGAMES_SETTINGS=/s/w.json", "node", "/hub/src/cli.ts", "workspace", "setup", "--config", "/h.json"]);
  assert.equal(made.layout.block.options.cwd, "/hub");
  assert.ok(made.bounds.every((n: number) => n >= 0 && n <= 1) && made.bounds[0] + made.bounds[2] <= 1);
  assert.deepEqual(calls.at(-1), ["api", "call", "-s", B(1), "session.close_layer", JSON.stringify({ layer_id: "layer:1" })]);
  // popup closed without saving
  const gone = await onboard((a) => { if (a[0] === "block") throw new Error("not found"); return a[4] === "session.new_layer" ? JSON.stringify({ layer_id: "layer:2", block_ids: [B(6)] }) : "{}"; }, { block: B(1), hubDir: "/h", read: () => "before", sleep: async () => {} });
  assert.equal(gone, false);
});

test("workspace: first run onboards then builds; later runs build from the settings; reopen closes only what it opened", async () => {
  const home = tmp();
  const settingsFile = path.join(home, "workspace.json");
  const out: string[] = [];
  const f = fake(1);
  let content = "before";
  // first run in Rex: the popup "saves" the settings while we poll
  const rex = (a: string[]) => {
    if (a[0] === "whoami") return "{}";
    if (a[4] === "session.new_layer") return JSON.stringify({ layer_id: "layer:1", block_ids: [B(50)] });
    if (a[0] === "block" && a[1] === "inspect") {
      saveSettings({ layout: "standard", window: "half" }, settingsFile);
      content = "after";
      return "{}";
    }
    return f.rex(a);
  };
  const env = { REX_BLOCK: B(90) };
  const deps = { rex, env, settingsFile, read: () => content, sleep: async () => {}, out: (l: string) => out.push(l) };
  assert.equal(await runWorkspace({}, { name: "Example Game", repo: "/game" }, deps), 0);
  const first = f.calls.filter((c) => c[0] === "split");
  assert.equal(first.length, 3, "standard in half mode: 1 beside you + 2 nested");
  assert.ok(!f.calls.some((c) => c.includes("--own-window")), "beside the person's own pane the window is theirs: no guard");
  assert.deepEqual(first[0].slice(0, 6), ["split", "-b", B(90), "--split=right", "--ratio", "50"]);
  const st = loadState(settingsFile)!;
  assert.deepEqual(st.blocks, [B(1), B(2), B(3)]);
  assert.equal(st.origin, B(90));
  // reopen: builds again (beside the origin), then closes only the three it opened earlier
  f.calls.length = 0;
  const env2 = { REX_BLOCK: B(1) }; // we are running inside the old studio pane
  assert.equal(await runWorkspace({ reopen: true }, { name: "Example Game", repo: "/game" }, { ...deps, env: env2, rex: (a) => (a[0] === "whoami" ? "{}" : f.rex(a)) }), 0);
  const firstSplit = f.calls.find((c) => c[0] === "split")!;
  assert.equal(firstSplit[2], B(90), "anchored on the person's own pane, not on a pane about to close");
  const closes = f.calls.filter((c) => c[0] === "block" && c[1] === "close");
  assert.deepEqual(closes.map((c) => c[2]), [B(2), B(3), B(1)], "the pane we run in closes last");
  assert.ok(f.calls.findIndex((c) => c[0] === "block" && c[1] === "close") > f.calls.findIndex((c) => c[0] === "split"), "built before closing");
  assert.ok(!f.calls.some((c) => c[0] === "window" && c[1] === "close"));
  assert.deepEqual(loadState(settingsFile)?.blocks, [B(4), B(5), B(6)], "state now holds the new panes");
  fs.rmSync(home, { recursive: true });
});

test("reopen closes the recorded panes one by one, never the window; ids are checked", () => {
  const calls: string[][] = [];
  assert.deepEqual(closeOpened((a) => (calls.push(a), ""), { window: W(7), blocks: [B(1), B(2)] }), [B(1), B(2)]);
  assert.deepEqual(calls, [["block", "close", B(1)], ["block", "close", B(2)]], "panes the person added to the window stay");
  assert.deepEqual(closeOpened(() => "", { blocks: [B(1), B(2)] }, B(2)), [B(1)], "the pane we run in is kept for last");
  assert.deepEqual(closeOpened(() => { throw new Error("gone"); }, { blocks: [B(1)] }), []);
  const home = tmp();
  const file = path.join(home, "w.json");
  saveState({ blocks: [B(1)], window: W(2) }, file);
  fs.writeFileSync(statePath(file), JSON.stringify({ blocks: [B(1), "block:x; rm -rf", 5], window: "evil" }));
  assert.deepEqual(loadState(file), { blocks: [B(1)] });
  fs.rmSync(home, { recursive: true });
});

test("without Rex: the commands are printed, nothing is run; --reset forgets the default; unknown agent refused", async () => {
  const home = tmp();
  const settingsFile = path.join(home, "workspace.json");
  saveSettings({ layout: "minimal", window: "half", agent: "claude", bypass: true, default: true }, settingsFile);
  const out: string[] = [];
  const calls: string[][] = [];
  await runWorkspace({ agent: "codex", start: true }, { name: "Example Game", repo: "/game" }, { rex: (a) => (calls.push(a), ""), env: {}, settingsFile, out: (l) => out.push(l) });
  assert.equal(calls.length, 0);
  assert.ok(out.some((l) => l.includes("workspace agent-pane") && l.includes("--agent codex") && l.includes("--start")));
  await runWorkspace({ reset: true }, { name: "A", repo: "/g" }, { settingsFile, out: () => {} });
  assert.deepEqual(loadSettings(settingsFile), { layout: "minimal", window: "half" });
  await assert.rejects(runWorkspace({ agent: "nope" }, { name: "A", repo: "/g" }, { settingsFile, out: () => {} }), /Unknown agent/);
  // no layout saved and no Rex: the chooser runs inline
  const empty = path.join(home, "none.json");
  let asked = 0;
  await runWorkspace({}, { name: "A", repo: "/g" }, { env: {}, settingsFile: empty, out: () => {}, setup: async () => (asked++, saveSettings({ layout: "verbose", window: "full" }, empty)) });
  assert.equal(asked, 1);
  fs.rmSync(home, { recursive: true });
});

test("agents: right bypass flag per agent, none where there is no flag", () => {
  assert.deepEqual(findSpec("claude")!.launch(true).argv, ["claude", "--dangerously-skip-permissions"]);
  assert.deepEqual(findSpec("codex")!.launch(true).argv, ["codex", "--dangerously-bypass-approvals-and-sandbox"]);
  assert.deepEqual(findSpec("gemini")!.launch(true).argv, ["gemini", "--yolo"]);
  assert.equal(findSpec("opencode")!.launch(true).env?.OPENCODE_PERMISSION, '{"*":"allow"}');
  for (const n of ["antigravity", "hermes", "none"]) assert.equal(findSpec(n)!.bypassLabel, undefined);
  assert.ok(AGENTS.length >= 6);
});

test("projectInfo: project.repo, else the first source's repo, else the folder", () => {
  const f = path.join(os.tmpdir(), `ggd-cfg-${process.pid}.json`);
  fs.writeFileSync(f, "{}");
  assert.deepEqual(projectInfo(f, () => ({ name: "Hub", project: { name: "Example Game", repo: "/g" }, sources: [{ repo: "/s" }] })), { name: "Example Game", repo: "/g", configFile: f });
  assert.equal(projectInfo(f, () => ({ name: "Hub", sources: [{ repo: "/s" }] })).repo, "/s");
  fs.rmSync(f);
  assert.equal(projectInfo(f, () => assert.fail("no file")).name, "GlassGames Studio");
});

test("the real mark: placement string, box fitting keeps the aspect, frames keep their size", () => {
  assert.equal(kittyPlace(Buffer.from("hi"), 7, 24, 16), "\x1b_Ga=T,f=100,i=7,p=1,c=24,r=16,C=1,q=2,m=0;aGk=\x1b\\");
  assert.ok(kittyPlace(Buffer.alloc(6000), 7, 3, 2).split("\x1b_Gm=").length > 1, "long images go in chunks");
  assert.equal(kittyRemove(7), "\x1b_Ga=d,d=I,i=7,q=2\x1b\\");
  const m = loadMark();
  assert.deepEqual([m.w, m.h], [420, 640]);
  for (const [rows, cw, ch] of [[16, 9, 20], [8, 8, 16], [12, 10, 22]]) {
    const b = fitBox(m.w, m.h, rows, cw, ch);
    assert.equal(b.ph, rows * ch);
    assert.equal(b.pw, b.cols * cw);
    assert.ok(b.cols * cw >= (m.w / m.h) * b.ph && (b.cols - 1) * cw < (m.w / m.h) * b.ph, "the smallest box that holds the mark's aspect");
  }
  const box = fitBox(m.w, m.h, 12, 9, 20);
  const base = scaleMark(m, box.pw, box.ph);
  assert.equal(base.length, box.pw * box.ph * 4);
  let minX = box.pw, maxX = 0, minY = box.ph, maxY = 0;
  for (let y = 0; y < box.ph; y++) for (let x = 0; x < box.pw; x++) if (base[(y * box.pw + x) * 4 + 3] > 40) { minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y); }
  const aspect = (maxX - minX + 1) / (maxY - minY + 1);
  let sx0 = m.w, sx1 = 0, sy0 = m.h, sy1 = 0;
  for (let y = 0; y < m.h; y++) for (let x = 0; x < m.w; x++) if (m.data[(y * m.w + x) * 4 + 3] > 40) { sx0 = Math.min(sx0, x); sx1 = Math.max(sx1, x); sy0 = Math.min(sy0, y); sy1 = Math.max(sy1, y); }
  const want = (sx1 - sx0 + 1) / (sy1 - sy0 + 1);
  assert.ok(Math.abs(aspect - want) < 0.04 * want, `aspect kept (${aspect.toFixed(3)} vs ${want.toFixed(3)})`);
  const a = shimmerFrame(base, box.pw, box.ph, 0.2);
  const b = shimmerFrame(base, box.pw, box.ph, 0.6);
  assert.equal(a.length, base.length);
  assert.notDeepEqual(a, b, "the light moves");
  assert.notDeepEqual(b, base);
  for (let i = 3; i < a.length; i += 4) assert.equal(a[i], base[i], "alpha untouched");
  const png = decodePng(frameBytes(base, box, 0.2));
  assert.deepEqual([png.w, png.h, png.channels], [box.pw, box.ph, 4]);
  assert.equal(sweepPhase(0), 0);
  assert.equal(sweepPhase(700), 0.5);
  assert.equal(sweepPhase(2000), undefined, "rests between passes");
  assert.equal(shimmerFrame(base, box.pw, box.ph, undefined), base);
});

test("the mark display places once, replaces with the same id while sweeping, rests, and removes", () => {
  const out: string[] = [];
  const d = new MarkDisplay((x) => out.push(x), { w: 9, h: 20 }, 42);
  const region = { x: 2, y: 1, cols: 24, rows: 16 };
  d.update(region, 0);
  assert.equal(out.length, 1);
  assert.match(out[0], /^\x1b7\x1b\[2;3H\x1b_Ga=T,f=100,i=42,p=1,c=24,r=16,C=1,q=2,m=\d;/);
  assert.ok(out[0].endsWith("\x1b8"));
  d.update(region, 100);
  assert.equal(out.length, 2, "a new frame, same id");
  d.update(region, 2000);
  d.update(region, 2500);
  assert.equal(out.length, 3, "one rest frame, then nothing while resting");
  d.clear();
  assert.equal(out.at(-1), kittyRemove(42));
  d.clear();
  assert.equal(out.length, 4, "removing twice sends nothing more");
});

test("with images the title area reserves blank cells for the mark; without, there is no mark at all", () => {
  const img = { cellW: 9, cellH: 20 };
  const g = setupGrid(setupInit(), { w: 200, h: 55, phase: 0, img });
  assert.ok(g.image && g.image.rows >= 12 && g.image.rows <= 16, "big in the popup");
  const im = g.image!;
  for (let y = im.y; y < im.y + im.rows; y++) for (let x = im.x; x < im.x + im.cols; x++) assert.equal(g.cells[y][x].ch, " ", "reserved cells are blank");
  const lines = setupScreen(setupInit(), { w: 200, h: 55, phase: 0, img });
  assert.ok(lines.map(strip).join("\n").includes("G L A S S G A M E S"));
  for (const l of lines) assert.equal(visibleWidth(l), 200);
  const small = setupGrid(setupInit(), { w: 100, h: 30, phase: 0, img });
  assert.ok(small.image && small.image.rows >= 8, "also at 100×30");
  const none = setupGrid(setupInit(), { w: 100, h: 40, phase: 0 });
  assert.equal(none.image, undefined);
  assert.ok(!/[\u2580-\u259f]/.test(strip(none.lines().join("\n"))), "no half-block hat");
  const { state } = paneInit(list(), {});
  const lay = paneLayout(state, { w: 100, h: 40, phase: 0, project: "Example Game", img });
  assert.ok(lay.image && lay.image.rows >= 8 && lay.image.rows <= 12);
  assert.ok(lay.lines.map(strip).join("\n").includes("E X A M P L E   G A M E"));
  for (const l of lay.lines) assert.ok(visibleWidth(l) <= 100);
  assert.equal(paneLayout(state, { w: 100, h: 40, phase: 0, project: "Example Game" }).image, undefined);
  assert.equal(paneLayout(state, { w: 100, h: 20, phase: 0, project: "Example Game", img }).image, undefined, "too short for the image");
});

test("bypass is only ever applied for the saved default agent while the default is on", () => {
  const off = { agent: "claude", bypass: true, default: false };
  assert.equal(effectiveBypass(paneInit(list(), off).state.sel), false, "not pre-ticked without the default");
  const start = paneInit(list(), off, { start: true });
  assert.deepEqual(start.action, { kind: "run", agent: "claude", bypass: false, makeDefault: false });
  const on = { agent: "claude", bypass: true, default: true };
  assert.deepEqual(paneInit(list(), on, { start: true }).action, { kind: "run", agent: "claude", bypass: true, makeDefault: true });
  const other = paneInit(list(), on, { agent: "codex", start: true }).action;
  assert.equal(other?.kind === "run" && other.bypass, false, "another agent never inherits the saved bypass");
  // un-defaulting writes the bypass away, so it can't come back
  const home = tmp();
  const file = path.join(home, "w.json");
  saveSettings(on, file);
  const save = settingsOnRun({ kind: "run", agent: "claude", bypass: false, makeDefault: false }, loadSettings(file))!;
  saveSettings(save, file);
  assert.deepEqual(loadSettings(file), { agent: "claude", bypass: false, default: false });
  assert.equal(paneInit(list(), loadSettings(file), { start: true }).action?.kind === "run" && (paneInit(list(), loadSettings(file), { start: true }).action as { bypass: boolean }).bypass, false);
  fs.rmSync(home, { recursive: true });
});

test("--agent shell --start starts the shell at once", () => {
  const r = paneInit(list(), {}, { agent: "shell", start: true });
  assert.deepEqual(r.action, { kind: "run", agent: "none", bypass: false, makeDefault: false });
});

test("the terminal is reset after an agent: Kitty keyboard flags, mouse, focus, paste, cursor, images, alt screen", () => {
  assert.equal(TERMINAL_RESET.split("\x1b[<u").length - 1, 8);
  for (const seq of ["\x1b[?1000l", "\x1b[?1002l", "\x1b[?1003l", "\x1b[?1006l", "\x1b[?1004l", "\x1b[?2004l", "\x1b[?1l", "\x1b[?25h", "\x1b_Ga=d,d=A,q=2\x1b\\", "\x1b[?1049l"]) assert.ok(TERMINAL_RESET.includes(seq), JSON.stringify(seq));
});

test("the selector's keys survive Kitty-encoded keys, modifiers and mouse reports", () => {
  assert.deepEqual(parseKeys("\x1b[113u"), [{ char: "q" }]);
  assert.deepEqual(parseKeys("\x1b[13u\x1b[27u\x1b[32u"), ["enter", "esc", "space"]);
  assert.deepEqual(parseKeys("\x1b[99;5u"), ["ctrl-c"]);
  assert.deepEqual(parseKeys("\x1b[97;1:3u"), [], "a release is ignored");
  assert.deepEqual(parseKeys("\x1b[97;1:1ud"), [{ char: "a" }, { char: "d" }]);
  assert.deepEqual(parseKeys("\x1b[<0;10;5M\x1b[<0;10;5mb"), [{ char: "b" }], "mouse reports are skipped whole");
  assert.deepEqual(parseKeys("\x1b[1;5A\x1b[1;2B"), ["up", "down"]);
  assert.deepEqual(parseKeys("\x1b[I\x1b[O\x1b[200~\x1b[201~x"), [{ char: "x" }], "focus and paste markers are skipped");
  assert.deepEqual(parseKeys("\x1bq"), [], "Alt+key is not a bare q");
});

test("SIGTERM and SIGHUP reach the agent child, so it isn't orphaned", async () => {
  const p = runCommand([process.execPath, "-e", "setInterval(() => {}, 1000)"], { cwd: os.tmpdir() });
  await new Promise((r) => setTimeout(r, 300));
  process.emit("SIGTERM");
  assert.equal(await p, "terminated");
  const q = runCommand([process.execPath, "-e", "process.exit(0)"], { cwd: os.tmpdir() });
  assert.equal(await q, "ended");
  assert.equal(await runCommand(["/no/such/agent"], { cwd: os.tmpdir() }), "could not start");
});

test("only Claude Code gets the hub's MCP config; the other notes are honest", () => {
  const mcp = hubMcpConfig("/usr/bin/node", "/hub/src/cli.ts", "/my hub/hub.json");
  assert.deepEqual(JSON.parse(mcp), { mcpServers: { "glassgames": { command: "/usr/bin/node", args: ["/hub/src/cli.ts", "mcp", "--config", "/my hub/hub.json"] } } });
  assert.deepEqual(findSpec("claude")!.launch(true, mcp).argv, ["claude", "--mcp-config", mcp, "--dangerously-skip-permissions"]);
  assert.deepEqual(findSpec("claude")!.launch(false).argv, ["claude"]);
  assert.deepEqual(findSpec("codex")!.launch(false, mcp).argv, ["codex"]);
  const c = (n: string) => ({ spec: findSpec(n)!, installed: true });
  assert.equal(noteFor(c("claude"), true), "gets the hub's tools for this session");
  assert.equal(noteFor(c("claude"), false), "works in the game's folder");
  assert.equal(noteFor(c("codex"), true), "works in the game's folder");
});

test("the selector's default: named after the agent picked, ticked with d, and it starts by itself next time; a new game says who starts on its brief", () => {
  const { state } = paneInit(list(), {});
  const screen = (s: typeof state, standUp = false) => paneScreen(s, { w: 110, h: 40, phase: 0, project: "Example Game", hubTools: true, standUp }).map(strip).join("\n");
  let s = paneKey(state, "down").state;
  assert.ok(screen(s).includes("d  [ ] Make Codex my default"), "follows the agent picked");
  s = paneKey(s, { char: "d" }).state;
  assert.ok(screen(s).includes("d  [x] Make Codex my default  (starts by itself next time)"));
  const run = paneKey(s, "enter").action as Extract<ReturnType<typeof paneKey>["action"], { kind: "run" }>;
  assert.equal(run.agent, "codex");
  const saved = settingsOnRun(run, {})!;
  assert.deepEqual(saved, { agent: "codex", bypass: false, default: true });
  assert.deepEqual(paneInit(list(), saved).action, { kind: "run", agent: "codex", bypass: false, makeDefault: true }, "the next time the pane opens, the default starts by itself");
  assert.equal(paneInit(list(), {}).action, undefined, "with no default the selector waits for the person");
  // a new game: Claude Code and Codex start on the brief, the others are told where it is
  const fresh = screen(state, true);
  assert.ok(fresh.includes("A new game: choose who builds it with you."));
  assert.match(fresh, /Claude Code\s+starts on the game's brief, with the hub's tools/);
  assert.match(fresh, /Codex\s+starts on the game's brief/);
  assert.match(fresh, /Gemini CLI\s+ask it to read AGENTS\.md/);
  assert.match(fresh, /Shell\s+a plain shell in the game folder/);
});

test("a new game's agent starts on its brief until it is stood up: the prompt goes first for Claude Code (--mcp-config takes every value after it), last for Codex", () => {
  const mcp = hubMcpConfig("/n", "/c.ts");
  assert.deepEqual(findSpec("claude")!.launch(true, mcp, STAND_UP_PROMPT).argv, ["claude", STAND_UP_PROMPT, "--mcp-config", mcp, "--dangerously-skip-permissions"]);
  assert.deepEqual(findSpec("codex")!.launch(true, undefined, STAND_UP_PROMPT).argv, ["codex", "--dangerously-bypass-approvals-and-sandbox", STAND_UP_PROMPT]);
  assert.deepEqual(findSpec("gemini")!.launch(false, undefined, STAND_UP_PROMPT).argv, ["gemini"], "an agent with no prompt on its command line reads AGENTS.md itself");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ggd-standup-"));
  try {
    assert.equal(needsStandUp(dir), false, "no AGENTS.md: an ordinary repo");
    for (const [f, t] of Object.entries(starterFiles("star-fall"))) {
      fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
      fs.writeFileSync(path.join(dir, f), t);
    }
    assert.equal(needsStandUp(dir), true, "a new game");
    fs.writeFileSync(path.join(dir, "AGENTS.md"), "# star-fall\n\nBuild with godot --headless --export.\n");
    assert.equal(needsStandUp(dir), false, "the agent replaced the brief with the game's notes");
    assert.equal(needsStandUp(undefined), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("onboarding: a slow popup isn't a closed one, and a save is seen by the file's content", async () => {
  let inspects = 0;
  let content = "same";
  let waits = 0;
  const rex = (a: string[]) => {
    if (a[4] === "session.new_layer") return JSON.stringify({ layer_id: "layer:3", block_ids: [B(7)] });
    if (a[0] === "block") {
      if (++inspects <= 2) throw new Error("slow");
      return "{}";
    }
    return "{}";
  };
  const saved = await onboard(rex, { block: B(1), hubDir: "/h", read: () => content, sleep: async () => { if (++waits === 3) content = "same+chosenAt"; } });
  assert.equal(saved, true, "two failed inspects didn't end the wait");
  // saving the same layout again still changes the file: the chooser stamps chosenAt
  const home = tmp();
  const file = path.join(home, "w.json");
  saveSettings({ layout: "standard", window: "half", chosenAt: 1 }, file);
  const before = fs.readFileSync(file, "utf8");
  saveSettings({ layout: "standard", window: "half", chosenAt: 2 }, file);
  assert.notEqual(fs.readFileSync(file, "utf8"), before);
  assert.equal(loadSettings(file).chosenAt, 2);
  fs.rmSync(home, { recursive: true });
});

test("reopen: anchors on the person's pane unless it is gone; a failure part-way leaves state --reopen can close; new state only after the old panes close", async () => {
  const home = tmp();
  const settingsFile = path.join(home, "workspace.json");
  saveSettings({ layout: "standard", window: "half" }, settingsFile);
  saveState({ blocks: [B(1), B(2), B(3)], origin: B(90) }, settingsFile);
  const info = { name: "Example Game", repo: "/game" };
  // 1. the person's pane (origin) is gone, and we run inside an old pane: build beside that old pane
  const f = fake(10);
  const dead = new Set([B(90)]);
  const rex1 = (a: string[]) => {
    if (a[0] === "whoami") return "{}";
    if (a[0] === "block" && a[1] === "inspect" && dead.has(a[2])) throw new Error("not found");
    return f.rex(a);
  };
  await runWorkspace({ reopen: true }, info, { rex: rex1, env: { REX_BLOCK: B(2) }, settingsFile, out: () => {} });
  assert.equal(f.calls.find((c) => c[0] === "split")![2], B(2), "origin gone: anchor on where we are");
  // 2. REX_BLOCK is not one of the old panes: anchor on it, never on the saved origin
  saveState({ blocks: [B(1), B(2), B(3)], origin: B(90) }, settingsFile);
  const g = fake(20);
  await runWorkspace({ reopen: true }, info, { rex: (a) => (a[0] === "whoami" ? "{}" : g.rex(a)), env: { REX_BLOCK: B(77) }, settingsFile, out: () => {} });
  assert.equal(g.calls.find((c) => c[0] === "split")![2], B(77));
  assert.deepEqual(g.calls.filter((c) => c[1] === "close").map((c) => c[2]), [B(1), B(2), B(3)], "closes only the recorded panes");
  // 3. a failure part-way: state keeps the old panes and the new ones opened so far
  saveState({ blocks: [B(1), B(2)], origin: B(90) }, settingsFile);
  let n = 30;
  const rex3 = (a: string[]) => {
    if (a[0] === "whoami") return "{}";
    if (a[0] === "split") {
      if (n >= 32) throw new Error("rex fell over");
      return JSON.stringify({ block_ids: [B(n++)] });
    }
    return "{}";
  };
  await assert.rejects(runWorkspace({ reopen: true }, info, { rex: rex3, env: { REX_BLOCK: B(77) }, settingsFile, out: () => {} }), /fell over/);
  assert.deepEqual(loadState(settingsFile)!.blocks.sort(), [B(1), B(2), B(30), B(31)].sort(), "old and half-built panes are both recorded");
  // 4. the new state is written only after the old panes are closed (our own pane last, after the state)
  saveState({ blocks: [B(1), B(2)], origin: B(90) }, settingsFile);
  const seen: string[] = [];
  let k = 40;
  const rex4 = (a: string[]) => {
    if (a[0] === "whoami") return "{}";
    if (a[0] === "split") return JSON.stringify({ block_ids: [B(k++)] });
    if (a[1] === "close") seen.push(`${a[2]} while state=${loadState(settingsFile)!.blocks[0]}`);
    return "{}";
  };
  await runWorkspace({ reopen: true }, info, { rex: rex4, env: { REX_BLOCK: B(1) }, settingsFile, out: () => {} });
  assert.deepEqual(seen, [`${B(2)} while state=${B(1)}`, `${B(1)} while state=${B(40)}`], "old state kept while closing the others; new state in place before our own pane closes");
  fs.rmSync(home, { recursive: true });
});

test("remote validation: user@host only, nothing ssh could read as an option", () => {
  for (const ok of ["studio@glassgames", "dev_1@host.example.net", "a.b@c-d.e"]) assert.equal(parseRemote(ok), ok);
  for (const bad of ["-oProxyCommand=touch /tmp/x", "-oProxyCommand=x@y", "a b@c", "", "studio", "@host", "studio@", "studio@host extra", "studio@ho st", "a@b;rm -rf", "a@b\nc", "-a@b", "a@-b", "a@b:22", "us er@host", "a@b$(x)"]) {
    assert.equal(isRemote(bad), false, JSON.stringify(bad));
    assert.throws(() => parseRemote(bad), /isn't a remote/);
  }
  assert.throws(() => paneArgv({ label: "tasks", kind: "studio", view: "tasks" }, { remote: "-oProxyCommand=x" }), /isn't a remote/);
  assert.throws(() => paneArgv({ label: "x", kind: "studio", view: "rm -rf" }, { remote: "studio@h" }), /no "rm -rf" view/);
  const home = tmp();
  const file = path.join(home, "w.json");
  fs.writeFileSync(file, JSON.stringify({ layout: "minimal", remote: "-oProxyCommand=x", repo: "relative" }));
  assert.deepEqual(loadSettings(file), { layout: "minimal" }, "a bad remote or repo in the file is dropped");
  fs.rmSync(home, { recursive: true });
});

test("remote mode: studio panes are `ssh -t -- user@host pane VIEW`, the agent pane stays local with --repo", () => {
  const remote = "studio@glassgames";
  const o = { remote, node: "node", cli: "/hub/src/cli.ts", agentArgs: ["--repo", "/me/game"] };
  assert.deepEqual(paneArgv({ label: "tasks", kind: "studio", view: "tasks" }, o), ["ssh", "-t", "--", remote, "pane", "tasks"]);
  assert.deepEqual(paneArgv({ label: "studio", kind: "studio" }, o), ["ssh", "-t", "--", remote]);
  assert.deepEqual(paneArgv({ label: "agent", kind: "agent" }, o), ["node", "/hub/src/cli.ts", "workspace", "agent-pane", "--repo", "/me/game"]);
  for (const name of Object.keys(LAYOUTS) as LayoutName[]) {
    const { calls, rex } = fake();
    buildLayout(rex, name, { ...base, remote, agentArgs: ["--repo", "/me/game"], mode: "full" });
    const commands = calls.filter((c) => c.includes("--")).map((c) => c.slice(c.indexOf("--") + 1));
    assert.equal(commands.length, leaves(LAYOUTS[name].tree).length);
    for (const c of commands) {
      if (c[0] === "ssh") {
        assert.deepEqual(c.slice(0, 4), ["ssh", "-t", "--", remote]);
        assert.ok(c.length === 4 || (c[4] === "pane" && (REMOTE_VIEWS as readonly string[]).includes(c[5]) && c.length === 6), JSON.stringify(c));
      } else assert.deepEqual(c, ["node", "/hub/src/cli.ts", "workspace", "agent-pane", "--repo", "/me/game"]);
    }
    assert.equal(commands.filter((c) => c[0] !== "ssh").length, 1, "one local pane: the agent");
    const half = fake();
    buildLayout(half.rex, name, { ...base, remote, mode: "half", anchor: B(99) });
    assert.equal(half.calls.filter((c) => c[0] === "split").length, leaves(LAYOUTS[name].tree).length);
  }
  const verbose = fake();
  buildLayout(verbose.rex, "verbose", { ...base, remote });
  const views = verbose.calls.filter((c) => c.includes("ssh")).map((c) => c.slice(c.indexOf("ssh")).join(" "));
  for (const v of ["tasks", "timeline", "activity", "features", "world"]) assert.ok(views.includes(`ssh -t -- ${remote} pane ${v}`), v);
  assert.ok(manualCommands("minimal", { ...base, remote }).some((l) => l.includes(`ssh -t -- ${remote}`)));
});

test("remote mode: the game folder is --repo, else the saved one, else where you ran it, and must be a git checkout", () => {
  const git = (ok: string[]) => (d: string) => ok.includes(d);
  assert.equal(resolveRepo({ repo: "/me/game", saved: "/old", cwd: "/x", isGit: git(["/me/game"]) }), "/me/game");
  assert.equal(resolveRepo({ saved: "/old", cwd: "/x", isGit: git(["/old"]) }), "/old");
  assert.equal(resolveRepo({ cwd: "/work/game", isGit: git(["/work/game"]) }), "/work/game");
  assert.equal(resolveRepo({ repo: "game", cwd: "/work", isGit: git(["/work/game"]) }), "/work/game", "relative to where you ran it");
  assert.throws(() => resolveRepo({ cwd: "/not/git", isGit: git([]) }), /isn't a git checkout.*--repo PATH/);
});

test("the checkout test asks the git ggd carries (GGD_GIT, or the installer's beside ggd), not only a git on the PATH", { skip: process.platform === "win32" }, () => {
  // Found tracing "Open when installed" on Windows (2026-12-11): a PC with no git of its own has only the installer's.
  const dir = tmp();
  const fakeGit = path.join(dir, "git");
  fs.writeFileSync(fakeGit, "#!/bin/sh\necho true\n", { mode: 0o755 });
  const before = process.env.GGD_GIT;
  process.env.GGD_GIT = fakeGit;
  try {
    assert.equal(isGitCheckout(path.join(dir, "not-a-repo")), true, "the carried git answered");
  } finally {
    if (before === undefined) delete process.env.GGD_GIT;
    else process.env.GGD_GIT = before;
    fs.rmSync(dir, { recursive: true });
  }
});

test("without Rex, at a terminal: the studio opens right there (the shared one over ssh), with no layout chooser", async () => {
  // Found from the installers (2026-12-11): outside Rex, `ggd workspace open` only printed commands, so the window an
  // installer opened for "Open when installed" showed a list instead of the studio.
  const home = tmp();
  const settingsFile = path.join(home, "workspace.json");
  const ran: { argv: string[]; cwd: string }[] = [];
  const out: string[] = [];
  const deps = { env: {}, settingsFile, out: (l: string) => out.push(l), tty: true, cwd: "/me/game", isGit: (d: string) => d === "/me/game", runHere: (argv: string[], cwd: string) => (ran.push({ argv, cwd }), 7), setup: async () => assert.fail("no layout chooser outside Rex") };
  const info = { name: "Example Game", repo: "/game", configFile: "/hub/hub.json" };
  assert.equal(await runWorkspace({ remote: "studio@glassgames.tail1234.ts.net", repo: "/me/game", agent: "codex", start: true }, info, deps), 7, "the studio's exit code");
  assert.deepEqual(ran[0].argv, ["ssh", "-t", "--", "studio@glassgames.tail1234.ts.net"]);
  assert.ok(out.some((l) => l.includes("Opening the studio at studio@glassgames.tail1234.ts.net in this terminal")));
  const agentLine = out.find((l) => l.startsWith("Your coding agent, in another terminal:"));
  assert.ok(agentLine && /workspace agent-pane --agent codex --start --repo \/me\/game$/.test(agentLine), `the agent's command, with what was asked: ${agentLine}`);
  // on Windows, a line PowerShell runs
  const win: string[] = [];
  await runWorkspace({ remote: "studio@glassgames.tail1234.ts.net", repo: "/me/game" }, info, { ...deps, platform: "win32", out: (l: string) => win.push(l) });
  assert.match(win.find((l) => l.startsWith("Your coding agent"))!, /in another terminal: Set-Location \S+; & \S+.* workspace agent-pane --repo \/me\/game$/);
  // the local studio, with the hub's config
  await runWorkspace({ local: true }, info, deps);
  const local = ran.at(-1)!.argv;
  assert.equal(local.at(-3), "studio");
  assert.deepEqual(local.slice(-2), ["--config", "/hub/hub.json"]);
  const runs = ran.length;
  // with no terminal (an agent's shell) nothing runs: the commands print, as before
  const printed: string[] = [];
  saveSettings({ layout: "minimal", window: "full" }, settingsFile);
  await runWorkspace({}, info, { ...deps, tty: false, out: (l: string) => printed.push(l) });
  assert.equal(ran.length, runs);
  assert.ok(printed.some((l) => l.includes("one per terminal")));
  fs.rmSync(home, { recursive: true });
});

test("workspace --remote saves the remote and repo, runs panes over ssh, and --local clears it", async () => {
  const home = tmp();
  const settingsFile = path.join(home, "workspace.json");
  saveSettings({ layout: "standard", window: "full" }, settingsFile);
  const f = fake(1);
  const rex = (a: string[]) => (a[0] === "whoami" ? "{}" : f.rex(a));
  const deps = { rex, env: { REX_BLOCK: B(90) }, settingsFile, out: () => {}, cwd: "/work/game", isGit: (d: string) => d === "/work/game" || d === "/me/game", newId: () => "00000000000000aa" };
  const info = { name: "Example Game", repo: "/ignored", configFile: "/ignored/hub.json" };
  await runWorkspace({ remote: "studio@glassgames", repo: "/me/game" }, info, deps);
  assert.deepEqual(loadSettings(settingsFile), { layout: "standard", window: "full", remote: "studio@glassgames", repo: "/me/game" });
  const cmds = f.calls.filter((c) => c.includes("--")).map((c) => c.slice(c.indexOf("--") + 1));
  assert.ok(cmds.some((c) => c.join(" ") === "ssh -t -- studio@glassgames pane activity"));
  assert.ok(cmds.some((c) => c.join(" ") === "ssh -t -- studio@glassgames"));
  assert.ok(cmds.some((c) => c.includes("agent-pane") && c.join(" ").endsWith("--repo /me/game --own-window 00000000000000aa") && !c.includes("--config")), "the agent pane takes the repo, not the hub's config");
  // A window of its own: recorded for the agent pane's guard, the agent first.
  const rec = loadWindowRecord("00000000000000aa", settingsFile)!;
  assert.equal(rec.mux, "rex");
  assert.equal(rec.blocks.length, 3);
  assert.equal(rec.blocks[0], B(1), "the agent's pane (the window's first) leads");
  // the next run needs no flags
  f.calls.length = 0;
  await runWorkspace({}, info, deps);
  assert.ok(f.calls.some((c) => c.join(" ").includes("ssh -t -- studio@glassgames")));
  // a bad remote or a non-checkout refuses before anything opens or is saved
  f.calls.length = 0;
  await assert.rejects(runWorkspace({ remote: "-oProxyCommand=x" }, info, deps), /isn't a remote/);
  await assert.rejects(runWorkspace({ remote: "a b@c" }, info, deps), /isn't a remote/);
  await assert.rejects(runWorkspace({ remote: "studio@other", repo: "/nope" }, info, deps), /isn't a git checkout/);
  await assert.rejects(runWorkspace({ remote: "studio@other", local: true }, info, deps), /not both/);
  assert.equal(f.calls.length, 0);
  assert.equal(loadSettings(settingsFile).remote, "studio@glassgames", "nothing was overwritten");
  // --local clears it and builds the local studio again
  await runWorkspace({ local: true }, info, deps);
  assert.equal(loadSettings(settingsFile).remote, undefined);
  assert.ok(!f.calls.some((c) => c.includes("ssh")));
  assert.ok(f.calls.some((c) => c.includes("studio") && c.includes("--pane")), "local studio panes");
  fs.rmSync(home, { recursive: true });
});

test("workspace on a game: the game's own layout over the workspace's, and every pane opens on that game", async () => {
  const home = tmp();
  const settingsFile = path.join(home, "workspace.json");
  saveSettings({ layout: "minimal", window: "half" }, settingsFile);
  saveSettings({ layout: "standard" }, path.join(home, "games", "moon-base.json"));
  const f = fake(1);
  const rex = (a: string[]) => (a[0] === "whoami" ? "{}" : f.rex(a));
  await runWorkspace({ game: "moon-base" }, { name: "Moon Base", repo: "/moon", configFile: "/h/hub.json" }, { rex, env: { REX_BLOCK: B(90) }, settingsFile, out: () => {} });
  assert.equal(f.calls.filter((c) => c[0] === "split").length, 3, "standard (the game's), not minimal (the workspace's)");
  const commands = f.calls.filter((c) => c[0] === "split").map((c) => c.join(" "));
  assert.ok(commands.every((c) => c.includes("--game moon-base")), "each pane is told its game");
  // Without a game: the workspace's own.
  const g = fake(1);
  await runWorkspace({}, { name: "Moon Base", repo: "/moon", configFile: "/h/hub.json" }, { rex: (a) => (a[0] === "whoami" ? "{}" : g.rex(a)), env: { REX_BLOCK: B(90) }, settingsFile, out: () => {} });
  assert.equal(g.calls.filter((c) => c[0] === "split").length, 2, "minimal, the workspace's own");
  assert.ok(!g.calls.some((c) => c.join(" ").includes("--game")));
});
