import assert from "node:assert/strict";
import { test } from "node:test";
import { parseConfig } from "../src/config.ts";
import { BuildTime, combine, duration, parseEstimate } from "../src/project/buildtime.ts";
import { bar, donut } from "../src/project/charts.ts";
import { GlassWitnessCli, parseIon, tree } from "../src/project/provider.ts";
import { fit, parseKeys, visible } from "../src/studio/term.ts";

const ion = (id: string, extra: Record<string, unknown> = {}) => ({ id, title: `task ${id.slice(-2)}`, state: "ready", refs: ["repo:example-game"], updatedAt: "2026-12-10T00:00:00Z", claims: [], ...extra });
const ID = (n: number) => `ion:01M9ES4${String(n).padStart(19, "0")}`;

test("an Ion's refs give its parent, phase, files and cards; expired claims are dropped", () => {
  const i = parseIon(
    ion(ID(1), {
      refs: ["repo:example-game", `parent:${ID(2)}`, "phase:0", "file:src/A.cs", "card:aure-1", "note:term-2"],
      claims: [
        { holderId: "person:alex", expiresAt: new Date(Date.now() + 60_000).toISOString(), sessionId: "s" },
        { holderId: "agent:old", expiresAt: "2020-01-01T00:00:00Z", sessionId: "t" },
      ],
    }),
  )!;
  assert.equal(i.parent, ID(2));
  assert.equal(i.phase, "0");
  assert.deepEqual(i.files, ["src/A.cs"]);
  assert.deepEqual(i.cards, ["aure-1", "term-2"]);
  assert.deepEqual(i.holders.map((h) => h.holder), ["person:alex"]);
  assert.equal(parseIon({ id: "not-an-ion", title: "x" }), undefined);
});

test("sub-tasks hang under their parents, at any depth", () => {
  const a = parseIon(ion(ID(1)))!;
  const b = parseIon(ion(ID(2), { refs: ["repo:example-game", `parent:${ID(1)}`] }))!;
  const c = parseIon(ion(ID(3), { refs: ["repo:example-game", `parent:${ID(2)}`], state: "active" }))!;
  const roots = tree([c, b, a]);
  assert.equal(roots.length, 1);
  assert.equal(roots[0].children[0].id, ID(2));
  assert.equal(roots[0].children[0].children[0].id, ID(3));
});

test("claims, moves and new sub-tasks go to GlassWitness with the right arguments, and bad input never does", async () => {
  const calls: string[][] = [];
  const cli = new GlassWitnessCli(async (args) => {
    calls.push(args);
    if (args[1] === "list") return JSON.stringify({ ions: [ion(ID(1)), ion(ID(2), { refs: ["repo:example-game", `parent:${ID(1)}`] })] });
    if (args[1] === "open") return JSON.stringify({ ion: { id: ID(9) } });
    return "{}";
  }, "alex");
  assert.equal(cli.holder, "person:alex");
  const roots = await cli.list(["repo:example-game"]);
  assert.equal(roots[0].children.length, 1);
  await cli.claim(ID(1), 30);
  assert.deepEqual(calls.at(-1), ["ions", "claim", "--id", ID(1), "--holder", "person:alex", "--session", "studio:alex", "--ttl", "1800", "--json"]);
  await cli.move(ID(1), "active", "start on the window");
  assert.deepEqual(calls.at(-1)?.slice(0, 6), ["ions", "move", "--id", ID(1), "--state", "active"]);
  assert.equal(await cli.open("Window \u202etexture", ["repo:example-game", `parent:${ID(1)}`, "phase:0"]), ID(9));
  assert.ok(calls.at(-1)?.includes("Window  texture"), "invisible formatting characters are taken out of titles");
  await assert.rejects(cli.claim("--everything"), /not an Ion id/);
  await assert.rejects(cli.move(ID(1), "gone" as never), /not an Ion id or state/);
  await assert.rejects(cli.open("x", ["--ref=evil"]), /not a ref/);
  await assert.rejects(cli.list(["repo:example-game --all"]), /not a ref/);
});

test("BuildTime's answer is read, combined across phases, worded, and remembered", async () => {
  const raw = { estimate: { p25_seconds: 600, p50_seconds: 1800, p80_seconds: 5400, p95_seconds: 9000, wall_p50_seconds: 3600, wall_p80_seconds: 9000, confidence: "medium", reference_count: 8, phases: [{ title: "A", p50_seconds: 900, p80_seconds: 2000 }] } };
  const e = parseEstimate(raw);
  assert.equal(e.p50, 1800);
  assert.deepEqual(e.parts, [{ title: "A", p50: 900, p80: 2000 }]);
  const both = combine([e, e]);
  assert.equal(both.p50, 3600);
  assert.ok(Math.abs(both.p80 - (3600 + Math.sqrt(2) * 3600)) < 1e-6, "the spreads add as root-sum-square");
  assert.equal(duration(45 * 60), "45 min");
  assert.equal(duration(2.5 * 3600), "2.5 h");
  assert.match(duration(40 * 3600), /working days/);
  let asked = 0;
  const bt = new BuildTime({}, async () => (asked++, JSON.stringify(raw)));
  await bt.estimate({ title: "t", parts: ["a"] });
  await bt.estimate({ title: "t", parts: ["a"] });
  assert.equal(asked, 1);
  await bt.estimate({ title: "t", parts: ["a"] }, true);
  assert.equal(asked, 2);
});

test("donuts and bars show each state's share", () => {
  const p = donut([{ value: 1, color: "#FF0000" }, { value: 1, color: "#00FF00" }], 40);
  const at = (x: number, y: number) => [...p.rgb.subarray((y * 40 + x) * 3, (y * 40 + x) * 3 + 3)];
  assert.deepEqual(at(20, 20), [13, 15, 21], "the hole is background");
  assert.deepEqual(at(30, 5), [255, 0, 0], "the first half is the first slice (clockwise from twelve)");
  assert.deepEqual(at(10, 35), [0, 255, 0]);
  assert.equal(visible(bar({ done: 1, ready: 3 }, 20)), 20);
});

test("the studio reads keys, and never lets a line overflow its box", () => {
  assert.deepEqual(parseKeys("\x1b[A\x1b[1;2C\x1b[5~\r\t\x1b[Zq"), [{ name: "up", shift: false }, { name: "right", shift: true }, { name: "pgup" }, { name: "enter" }, { name: "tab" }, { name: "backtab", shift: false }, { name: "char", ch: "q" }]);
  assert.deepEqual(parseKeys("\x03")[0], { name: "char", ch: "c", ctrl: true });
  const s = fit("\x1b[1mhello world\x1b[0m", 6);
  assert.equal(visible(s), 6);
  assert.ok(s.includes("…"));
  assert.equal(visible(fit("ab", 5)), 5);
});

test("the project overview keeps its tasks in the hub unless told otherwise; the owner's own memory needs localOwner", () => {
  assert.equal(parseConfig({ project: { refs: ["repo:example-game"], phases: [] } }, ".").work, undefined);
  assert.throws(() => parseConfig({ project: { refs: ["repo:example-game"], phases: [] }, work: { kind: "glasswitness-local", refs: ["repo:example-game"] } }, "."), /needs localOwner/);
  const cfg = parseConfig({ localOwner: true, project: { name: "Example Game", refs: ["repo:example-game"], phases: [{ id: "0", name: "Foundations" }], buildtime: { repo: "../example-game", language: "csharp" } } }, "/x/hub");
  assert.equal(cfg.project?.phases[0].name, "Foundations");
  assert.equal(cfg.project?.buildtime?.repo, "/x/example-game");
});
