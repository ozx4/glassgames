import assert from "node:assert/strict";
import { test } from "node:test";
import zlib from "node:zlib";
import { validateManifest, MANIFEST_FORMAT } from "../src/manifest.ts";
import { animPicture, halfBlocks, kittyShow, png, scenePicture } from "../src/view/draw.ts";
import { animBox, findItem, loadAssets, sceneFrames } from "../src/view/model.ts";

const pack = (b: number[]) => zlib.deflateRawSync(Buffer.from(b)).toString("base64");
// A 2x1 sprite anchored on its left pixel: red, then green. A 2-frame scene of 2x1.
const manifest = validateManifest({
  format: MANIFEST_FORMAT,
  name: "t",
  palette: ["#ff0000", "#00ff00"],
  groups: [{ id: "g", name: "G", variants: ["a"], anims: [{ id: "x", name: "x", secs: 0.1, loop: true, frames: [[{ w: 2, h: 1, ax: 0, ay: 0, px: pack([0, 1]) }]] }] }],
  scenes: [{ id: "s", name: "S", w: 2, h: 1, fps: 20, frames: 2, delta: "xor", pixels: pack([0, 1, 1, 1]) }],
});
const assets = loadAssets(manifest);
const anim = (assets.items[1] as { anim: Parameters<typeof animBox>[0] }).anim;
const rgbAt = (p: { w: number; rgb: Uint8Array }, x: number, y: number) => [...p.rgb.subarray((y * p.w + x) * 3, (y * p.w + x) * 3 + 3)];

test("items list the sets, then the scenes, and --open finds either", () => {
  assert.deepEqual(assets.items.map((i) => i.kind), ["header", "anim", "header", "scene"]);
  assert.equal(findItem(assets.items, "g/x"), 1);
  assert.equal(findItem(assets.items, "scene:s"), 3);
  assert.equal(findItem(assets.items, "scene/s"), 3);
  assert.equal(findItem(assets.items, "nope"), 1, "an unknown name opens the first asset");
});

test("a frame stands on its anchor, and facing left mirrors it around the anchor", () => {
  const box = animBox(anim);
  const base = { variant: 0, frame: 0, zoom: 1, onion: false, ground: "dark" as const };
  const right = animPicture(assets, anim, { ...base, mirror: false });
  const left = animPicture(assets, anim, { ...base, mirror: true });
  const ax = 2 + box.side;
  const ay = 2 + box.up;
  assert.deepEqual(rgbAt(right, ax, ay), [255, 0, 0]);
  assert.deepEqual(rgbAt(right, ax + 1, ay), [0, 255, 0]);
  assert.deepEqual(rgbAt(left, ax, ay), [255, 0, 0]);
  assert.deepEqual(rgbAt(left, ax - 1, ay), [0, 255, 0]);
});

test("zoom scales every pixel to a square block", () => {
  const p = animPicture(assets, anim, { variant: 0, frame: 0, zoom: 3, mirror: false, onion: false, ground: "dark" });
  const box = animBox(anim);
  assert.equal(p.w, box.w * 3);
  const ax = (2 + box.side) * 3;
  const ay = (2 + box.up) * 3;
  for (let dy = 0; dy < 3; dy++) for (let dx = 0; dx < 3; dx++) assert.deepEqual(rgbAt(p, ax + dx, ay + dy), [255, 0, 0]);
});

test("scene frames unpack from their XOR deltas", () => {
  const scene = (assets.items[3] as { scene: Parameters<typeof sceneFrames>[0] }).scene;
  const [a, b] = sceneFrames(scene);
  assert.deepEqual([...a], [0, 1]);
  assert.deepEqual([...b], [1, 0]);
  const p = scenePicture(assets, b, 2, 1, 2);
  assert.deepEqual(rgbAt(p, 0, 0), [0, 255, 0]);
  assert.deepEqual(rgbAt(p, 3, 1), [255, 0, 0]);
});

test("the PNG is well formed and unpacks to the picture", () => {
  const p = scenePicture(assets, new Uint8Array([0, 1]), 2, 1, 4);
  const bytes = png(p);
  assert.deepEqual([...bytes.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  const idatAt = bytes.indexOf("IDAT");
  const len = bytes.readUInt32BE(idatAt - 4);
  const raw = zlib.inflateSync(bytes.subarray(idatAt + 4, idatAt + 4 + len));
  assert.equal(raw.length, p.h * (1 + p.w * 3));
});

test("a Kitty image replaces the last one and is sent in chunks of at most 4096", () => {
  const big = Buffer.alloc(10_000, 7);
  const s = kittyShow(big, 42);
  assert.ok(s.startsWith("\x1b_Ga=d,d=I,i=42,q=2\x1b\\"));
  const parts = [...s.matchAll(/\x1b_G([^;]*);([^\x1b]*)\x1b\\/g)];
  assert.ok(parts.length >= 4);
  assert.ok(parts.every((m) => m[2].length <= 4096));
  assert.match(parts[0][1], /a=T,f=100,i=42/);
  assert.match(parts.at(-1)![1], /m=0/);
});

test("half blocks carry two pixel rows per line", () => {
  const p = scenePicture(assets, new Uint8Array([0, 1]), 2, 1, 2);
  const lines = halfBlocks(p);
  assert.equal(lines.length, 1);
  assert.equal([...lines[0].matchAll(/▀/g)].length, 4);
});

test("the MCP server answers a malformed message with an error, and keeps running", async () => {
  const { spawn } = await import("node:child_process");
  const path = await import("node:path");
  const child = spawn(process.execPath, [path.join(import.meta.dirname, "../src/cli.ts"), "mcp", "--config", path.join(import.meta.dirname, "../hub.example.json")], { stdio: ["pipe", "pipe", "ignore"] });
  let out = "";
  child.stdout.on("data", (b) => (out += b));
  child.stdin.write("null\n[1,2]\n" + JSON.stringify({ jsonrpc: "2.0", id: 7, method: "ping" }) + "\n");
  child.stdin.end();
  await new Promise((r) => child.on("close", r));
  const lines = out.trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(lines.filter((l) => l.error?.code === -32600).length, 2);
  assert.deepEqual(lines.find((l) => l.id === 7)?.result, {});
});

test("the studio reads its own PNGs back, the emblem's image among them", async () => {
  const { decodePng, pngOf } = await import("../src/view/draw.ts");
  const fs = await import("node:fs");
  const data = new Uint8Array(5 * 3 * 4).map((_, i) => (i * 37) % 256);
  const back = decodePng(pngOf(5, 3, 4, data));
  assert.deepEqual([back.w, back.h, back.channels], [5, 3, 4]);
  assert.deepEqual([...back.data], [...data]);
  const mark = decodePng(fs.readFileSync(new URL("../assets/emblem/mark-sage.png", import.meta.url)));
  assert.equal(mark.channels, 4);
  assert.ok(mark.w >= 200 && mark.h >= 300, `${mark.w}x${mark.h}`);
  assert.throws(() => decodePng(Buffer.from("not a png at all, really not one")));
});
