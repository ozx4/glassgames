import assert from "node:assert/strict";
import test from "node:test";
import type { WindowRecord } from "../src/workspace/guard.ts";
import { cmuxLayout, launchWorkspace, tmuxSession, type LaunchDeps, type LaunchOpts } from "../src/workspace/launch.ts";
import { LAYOUTS } from "../src/workspace/layouts.ts";

const ID = "0123456789abcdef";
const B = (n: number) => `block:00000000-0000-0000-0000-${String(n).padStart(12, "0")}`;
const REX = "/Users/ada/Library/Application Support/com.superlogical.rex/RexServer/Versions/Current/Rex Server.app/Contents/MacOS/rex";

/** A Mac with the given terminal apps: their programs answer as the real ones do, and every call is kept. */
function mac(o: { rex?: boolean; rexClient?: boolean | "late"; cmux?: boolean; cmuxUp?: boolean; tmux?: boolean; tmuxSession?: boolean } = {}) {
  const calls: string[][] = [];
  const scripts: Record<string, string> = {};
  const records: Record<string, WindowRecord> = {};
  let block = 1;
  let pane = 1;
  let rexPolls = 0;
  const ok = (out = "") => ({ ok: true, out, err: "" });
  const bad = (err = "no") => ({ ok: false, out: "", err });
  const d: LaunchDeps = {
    exec: (cmd, args) => {
      calls.push([cmd, ...args]);
      if (cmd === REX) {
        if (args[0] === "client") {
          rexPolls++;
          const there = o.rexClient === true || (o.rexClient === "late" && rexPolls > 2);
          return ok(JSON.stringify({ clients: there ? [{ client_id: "client:app", info: { kind: "app" }, connection_state: "connected" }, { client_id: "client:cli" }] : [{ client_id: "client:cli" }] }));
        }
        if (args[0] === "new") return ok(JSON.stringify({ session_id: "session:s1", initial_windows: [{ block_ids: [B(block++)] }] }));
        if (args[0] === "-s" && args[2] === "split") return ok(JSON.stringify({ block_ids: [B(block++)] }));
        return ok("{}");
      }
      if (cmd === "/opt/homebrew/bin/cmux") return args[0] === "ping" ? (o.cmuxUp ? ok("pong") : bad("Connection refused")) : ok("workspace:2");
      if (cmd === "/opt/homebrew/bin/tmux") {
        if (args[0] === "has-session") return o.tmuxSession ? ok() : bad("can't find session");
        if (args[0] === "new-session" || args[0] === "split-window") return ok(`%${pane++}\n`);
        if (args[0] === "display-message") return ok("{\"V\":2,\"L\":{}}\n");
        return ok();
      }
      return ok();
    },
    which: (cmd, also = []) => {
      if (cmd === "rex" && o.rex) return also.length ? `${also[0]}/rex` : undefined;
      if (cmd === "cmux" && o.cmux) return "/opt/homebrew/bin/cmux";
      if (cmd === "tmux" && o.tmux) return "/opt/homebrew/bin/tmux";
      return undefined;
    },
    exists: (p) => (p === "/Applications/Rex.app" && !!o.rex) || (p === "/Applications/cmux.app" && !!o.cmux),
    sleep: async () => {},
    writeScript: (f, t) => {
      scripts[f] = t;
    },
    home: "/Users/ada",
    platform: "darwin",
    shell: "/bin/zsh",
    newId: () => ID,
    saveRecord: (id, rec) => {
      records[id] = rec;
    },
  };
  return { d, calls, scripts, records };
}

const opts: LaunchOpts = { name: "star-fall", dir: "/Users/ada/GlassGames/star-fall", layout: "minimal", config: "/Users/ada/.config/glassgames/hub.json", agentArgs: ["--agent", "claude", "--start"] };

test("Rex first: a session of the game's own, the agent beside the studio, shown in the Rex app", async () => {
  const m = mac({ rex: true, rexClient: true, cmux: true, cmuxUp: true, tmux: true });
  const r = await launchWorkspace(opts, m.d);
  assert.equal(r.opened, "rex");
  const rex = m.calls.filter((c) => c[0] === REX).map((c) => c.slice(1));
  const made = rex.find((c) => c[0] === "new")!;
  assert.deepEqual(made.slice(0, 7), ["new", "star-fall", "-c", opts.dir, "--window", "star-fall", "--json"]);
  assert.ok(made.includes("agent-pane") && made.includes("--agent") && made.includes("--start"), "the minimal layout's first pane is the agent");
  const split = rex.find((c) => c[2] === "split")!;
  assert.deepEqual(split.slice(0, 2), ["-s", "session:s1"], "every later command names the new session (found live)");
  assert.ok(split.includes(B(1)) && split.includes("--split=right") && split.includes("studio") && split.includes(opts.config!), split.join(" "));
  assert.ok(rex.filter((c) => c[0] !== "client" && c[0] !== "new" && c[0] !== "-C").every((c) => c[0] === "-s"), rex.map((c) => c.join(" ")).join(" | "));
  assert.deepEqual(rex.find((c) => c[0] === "-C"), ["-C", "client:app", "do", "session.select", "session_id=session:s1"]);
  assert.ok(m.calls.some((c) => c.join(" ") === "open -b com.superlogical.rex"), "the app comes forward");
  assert.ok(!m.calls.some((c) => c[0].endsWith("cmux") || c[0].endsWith("tmux")), "nothing else is tried");
  // The window is the game's: the agent pane is told its id, and the panes laid out are recorded under it, agent first.
  assert.deepEqual(made.slice(made.indexOf("--own-window"), made.indexOf("--own-window") + 2), ["--own-window", ID]);
  assert.ok(!split.includes("--own-window"), "only the agent pane guards");
  assert.deepEqual(m.records[ID], { mux: "rex", bin: REX, blocks: [B(1), B(2)] });
  assert.ok(m.calls.findIndex((c) => c[1] === "-C") > m.calls.findIndex((c) => c[2] === "split"), "recorded once laid out, before it is shown");
});

test("the window record puts the agent first even when the layout starts elsewhere; a failed record still opens the window", async () => {
  const m = mac({ rex: true, rexClient: true });
  assert.equal((await launchWorkspace({ ...opts, layout: "verbose" }, m.d)).opened, "rex");
  const rec = m.records[ID];
  assert.equal(rec.blocks.length, 6);
  const agentSplit = m.calls.find((c) => c[0] === REX && c[3] === "split" && c.includes("agent-pane"))!;
  assert.ok(agentSplit.includes("--own-window"), "the verbose agent pane is a split, and it is the one told");
  const firstOpened = m.calls.find((c) => c[0] === REX && c[1] === "new")!;
  assert.ok(!firstOpened.includes("--own-window"), "the tasks pane it starts with is not");
  assert.notEqual(rec.blocks[0], B(1), "the agent's block leads the record, not the first one opened");
  const failing = mac({ rex: true, rexClient: true });
  failing.d.saveRecord = () => {
    throw new Error("disk full");
  };
  assert.equal((await launchWorkspace(opts, failing.d)).opened, "rex");
});

test("Rex installed but not running: started, then used once its app connects; --quiet lays it out without showing it", async () => {
  const m = mac({ rex: true, rexClient: "late" });
  assert.equal((await launchWorkspace({ ...opts, quiet: true }, m.d)).opened, "rex");
  assert.ok(m.calls.some((c) => c.join(" ") === "open -g -b com.superlogical.rex"), "started in the background");
  assert.ok(!m.calls.some((c) => c[1] === "-C"), "--quiet: not selected in the app");
  // An app that never connects: on to the next one, with the reason kept.
  const never = mac({ rex: true, rexClient: false, tmux: true });
  const r = await launchWorkspace(opts, never.d);
  assert.equal(r.opened, "tmux");
  assert.deepEqual(r.notes, ["Rex: the Rex app didn't start"]);
});

test("cmux next: a workspace made with the layout in one call, each pane's command quoted for its shell", async () => {
  const m = mac({ cmux: true, cmuxUp: true, tmux: true });
  assert.equal((await launchWorkspace(opts, m.d)).opened, "cmux");
  const call = m.calls.find((c) => c[1] === "new-workspace")!;
  assert.deepEqual(call.slice(0, 6), ["/opt/homebrew/bin/cmux", "new-workspace", "--name", "star-fall", "--cwd", opts.dir]);
  const layout = JSON.parse(call[call.indexOf("--layout") + 1]);
  assert.equal(layout.direction, "horizontal");
  assert.equal(layout.split, 0.55);
  assert.match(layout.children[0].pane.surfaces[0].command, /workspace agent-pane --config \/Users\/ada\/\.config\/glassgames\/hub\.json --agent claude --start$/);
  assert.match(layout.children[1].pane.surfaces[0].command, / studio --config /);
  assert.ok(m.calls.some((c) => c.join(" ") === "open -b com.cmuxterm.app"));
  assert.ok(!call.join(" ").includes("--own-window") && !Object.keys(m.records).length, "cmux windows are not guarded yet");
  // The tree as cmux's JSON: nested splits for a bigger layout, below as vertical.
  const nested = cmuxLayout(LAYOUTS.standard.tree, (p) => p.label) as { children: { direction?: string }[] };
  assert.equal(nested.children[0].direction, "vertical");
});

test("tmux last: its own session in the game's folder, each pane in the login shell, shown in a Terminal window; found again next time", async () => {
  const m = mac({ tmux: true });
  assert.equal((await launchWorkspace(opts, m.d)).opened, "tmux");
  const tmux = m.calls.filter((c) => c[0] === "/opt/homebrew/bin/tmux").map((c) => c.slice(1));
  const made = tmux.find((c) => c[0] === "new-session")!;
  assert.deepEqual(made.slice(0, 5), ["new-session", "-d", "-s", "glassgames-star-fall", "-c"]);
  assert.match(made.at(-1)!, /^exec \/bin\/zsh -lc 'exec .*workspace agent-pane/);
  const split = tmux.find((c) => c[0] === "split-window")!;
  assert.deepEqual(split.slice(0, 6), ["split-window", "-t", "%1", "-h", "-l", "45%"]);
  assert.deepEqual(tmux.find((c) => c[0] === "select-pane"), ["select-pane", "-t", "%1"], "the agent has focus");
  const [file, text] = Object.entries(m.scripts)[0];
  assert.match(file, /Library\/Caches\/dev\.glassgames\.setup\/star-fall \(tmux\)\.command$/);
  assert.match(text, /exec \/opt\/homebrew\/bin\/tmux attach -t =glassgames-star-fall/);
  assert.ok(m.calls.some((c) => c[0] === "open" && c[1] === file));
  assert.match(made.at(-1)!, new RegExp(`--own-window ${ID}'$`));
  assert.deepEqual(m.records[ID], { mux: "tmux", bin: "/opt/homebrew/bin/tmux", blocks: ["%1", "%2"], layout: '{"V":2,"L":{}}' }, "with the layout to put back");
  assert.deepEqual(tmux.find((c) => c[0] === "display-message"), ["display-message", "-p", "-t", "%1", "#{window_layout}"]);
  const again = mac({ tmux: true, tmuxSession: true });
  await launchWorkspace(opts, again.d);
  assert.ok(!again.calls.some((c) => c[1] === "new-session"), "a session that is there is shown, not made twice");
  assert.deepEqual(again.records, {}, "and its panes keep the record they were made with");
  assert.equal(tmuxSession("Star Fall!"), "glassgames-star-fall");
});

test("none of them here: nothing opened, and the caller opens its own windows; --terminal names one", async () => {
  const none = mac();
  assert.deepEqual(await launchWorkspace(opts, none.d), { notes: [] });
  const m = mac({ rex: true, rexClient: true, tmux: true });
  assert.equal((await launchWorkspace({ ...opts, only: "tmux" }, m.d)).opened, "tmux");
  assert.ok(!m.calls.some((c) => c[0] === REX));
  const linux = mac({ tmux: true });
  linux.d.platform = "linux";
  assert.equal((await launchWorkspace(opts, linux.d)).opened, undefined, "elsewhere ggd open runs in the person's own terminal");
});
