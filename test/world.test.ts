// The World tab's arena: movement on the grid, jumping onto crates, crouching, shooting and using things.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Assets, VAnim } from "../src/view/model.ts";
import { findCharacter, NO_INPUT, World, type Input } from "../src/studio/world.ts";

const run = (w: World, seconds: number, input: Partial<Input>) => {
  for (let t = 0; t < seconds; t += 1 / 60) w.step(1 / 60, { ...NO_INPUT, ...input });
};

test("the same seed builds the same arena, walled in, with crates, targets and terminals", () => {
  const a = new World(7);
  const b = new World(7);
  assert.deepEqual(a.things.map((t) => [t.kind, t.x, t.y]), b.things.map((t) => [t.kind, t.x, t.y]));
  for (const kind of ["crate", "target", "terminal"]) assert.ok(a.things.some((t) => t.kind === kind), kind);
  assert.equal(a.at(0, 5)?.kind, "wall");
  assert.notDeepEqual(new World(8).things.filter((t) => t.kind === "crate").map((t) => [t.x, t.y]), a.things.filter((t) => t.kind === "crate").map((t) => [t.x, t.y]));
});

test("keys move in screen directions and turn the character to face the way it walks", () => {
  const w = new World(7);
  const { x, y } = w.player;
  run(w, 0.3, { right: true });
  assert.equal(w.player.face, 6, "facing E");
  assert.ok(w.player.x > x && w.player.y < y, "screen-right is +x and -y on the grid");
  run(w, 0.1, { up: true, left: true });
  assert.equal(w.player.face, 3, "facing NW");
  run(w, 0.1, { down: true });
  assert.equal(w.player.face, 0, "facing S, toward the viewer");
});

test("walls stop the character; crouching halves the pace", () => {
  const w = new World(7);
  run(w, 8, { up: true });
  assert.ok(w.player.x > 1 && w.player.y > 1, "never into the wall");
  const a = new World(7);
  const b = new World(7);
  run(a, 0.5, { down: true });
  run(b, 0.5, { down: true, crouch: true });
  const da = Math.hypot(a.player.x - 9.5, a.player.y - 9.5);
  const db = Math.hypot(b.player.x - 9.5, b.player.y - 9.5);
  assert.ok(db < da * 0.6, `${db} vs ${da}`);
});

test("a jump rises and lands; a crate is low enough to stand on, a wall isn't", () => {
  const w = new World(7);
  w.step(1 / 60, { ...NO_INPUT, jump: true });
  run(w, 0.15, {});
  assert.ok(w.player.z > 0.4, `up to ${w.player.z}`);
  run(w, 1, {});
  assert.equal(w.player.z, 0);
  const crate = w.things.find((t) => t.kind === "crate")!;
  assert.equal(w.ground(crate.x + 0.5, crate.y + 0.5), 0.55);
  assert.equal(w.blocked(crate.x + 0.5, crate.y + 0.5, 0), true, "on the floor it's in the way");
  assert.equal(w.blocked(crate.x + 0.5, crate.y + 0.5, 0.6), false, "above it, it's ground");
  const wall = w.things.find((t) => t.kind === "wall")!;
  assert.equal(w.blocked(wall.x + 0.5, wall.y + 0.5, 0.9), true);
});

test("three hits down a target, which drops an artifact; using it adds a schematic", () => {
  const w = new World(7);
  const target = w.things.find((t) => t.kind === "target")!;
  // Stand 1.5 tiles from it on the line facing east fires along (east on screen is +x and -y on the grid), and fire.
  Object.assign(w.player, { x: target.x + 0.5 - 1.5 * Math.SQRT1_2, y: target.y + 0.5 + 1.5 * Math.SQRT1_2, face: 6 });
  for (let shot = 0; shot < 3; shot++) {
    w.step(1 / 60, { ...NO_INPUT, shoot: true });
    run(w, 0.5, {});
  }
  assert.ok(!w.things.includes(target), "the target is down");
  const art = w.at(target.x, target.y);
  assert.equal(art?.kind, "artifact");
  Object.assign(w.player, { x: target.x - 0.3, y: target.y + 0.5 });
  assert.match(w.hint(), /pick up/);
  w.step(1 / 60, { ...NO_INPUT, use: true });
  assert.equal(w.loot.length, 1);
  assert.match(w.loot[0], /schematic/);
  assert.equal(w.at(target.x, target.y), undefined);
});

test("using a crate opens it to an artifact; terminals say what the studio gave them", () => {
  const w = new World(7, 18, ["Idea from the Feature Dump: a loot system (+2)."]);
  const crate = w.things.find((t) => t.kind === "crate")!;
  Object.assign(w.player, { x: crate.x - 0.3, y: crate.y + 0.5 });
  w.step(1 / 60, { ...NO_INPUT, use: true });
  assert.equal(w.at(crate.x, crate.y)?.kind, "artifact");
  const term = w.things.find((t) => t.kind === "terminal")!;
  // Beside the terminal, on a side where it's the nearest thing.
  const spot = [[-0.3, 0.5], [1.3, 0.5], [0.5, -0.3], [0.5, 1.3]].find(([dx, dy]) => (Object.assign(w.player, { x: term.x + dx, y: term.y + dy }), w.nearest() === term));
  assert.ok(spot, "somewhere beside it");
  w.step(1 / 60, { ...NO_INPUT, use: true });
  assert.match(w.message, /loot system/);
});

test("the character comes from art drawn in 8 directions with idle and walk, and the arena draws with or without it", () => {
  const frame = { w: 2, h: 3, ax: 1, ay: 2, px: new Uint8Array([1, 1, 1, 1, 1, 1]) };
  const anim = (id: string): VAnim => ({ key: `hero/${id}`, name: id, secs: 0.1, loop: true, variants: ["facing S", "facing SW", "facing W", "facing NW", "facing N", "facing NE", "facing E", "facing SE"], frames: Array.from({ length: 8 }, () => [frame, frame]) }) as VAnim;
  const rgb = new Uint8Array(256 * 3);
  rgb.set([200, 10, 10], 3);
  const assets = { name: "t", clear: 255, rgb, colorNames: [], items: [{ kind: "anim", anim: anim("idle") }, { kind: "anim", anim: anim("walk") }] } as unknown as Assets;
  const sprites = findCharacter(assets)!;
  assert.equal(sprites.idle.key, "hero/idle");
  assert.equal(findCharacter({ ...assets, items: [{ kind: "anim", anim: { ...anim("idle"), variants: ["a"] } }] } as unknown as Assets), undefined);
  const w = new World(7);
  const withArt = w.render(160, 100, sprites);
  assert.equal(withArt.rgb.length, 160 * 100 * 3);
  // The character's red is on screen near the middle.
  let red = 0;
  for (let i = 0; i < withArt.rgb.length; i += 3) if (withArt.rgb[i] === 200 && withArt.rgb[i + 1] === 10) red++;
  assert.ok(red >= 4, `${red} red pixels`);
  assert.equal(w.render(160, 100).rgb.length, 160 * 100 * 3);
});
