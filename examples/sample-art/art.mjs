// A small sample of what a game's art code prints for the hub: procedural sprites drawn from palette.json, written as
// an assets@1 manifest (glassgames/assets@1) on stdout. A slime with an idle animation in two colors, and a crate.
//
//   node examples/sample-art/art.mjs
//
// Nothing here needs a game: copy this folder into a repo, point a source in hub.json at it, and the hub shows it.
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const CLEAR = 255;
const palette = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "palette.json"), "utf8")).colors;
/** A color's index in the palette, by its name. */
const c = (name) => {
  const i = palette.findIndex((p) => p.name === name);
  if (i < 0) throw new Error(`no color named ${name}`);
  return i;
};

class Pix {
  constructor(w, h) {
    this.w = w;
    this.h = h;
    this.px = new Uint8Array(w * h).fill(CLEAR);
  }
  set(x, y, color) {
    if (x >= 0 && y >= 0 && x < this.w && y < this.h) this.px[y * this.w + x] = color;
  }
  rect(x, y, w, h, color) {
    for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) this.set(x + i, y + j, color);
  }
}

/** A picture cut down to its drawn pixels, with its anchor moved to match, packed the way the manifest wants. */
function frame(p, ax, ay) {
  let x0 = p.w;
  let y0 = p.h;
  let x1 = -1;
  let y1 = -1;
  for (let y = 0; y < p.h; y++) {
    for (let x = 0; x < p.w; x++) {
      if (p.px[y * p.w + x] === CLEAR) continue;
      x0 = Math.min(x0, x);
      x1 = Math.max(x1, x);
      y0 = Math.min(y0, y);
      y1 = Math.max(y1, y);
    }
  }
  const w = x1 - x0 + 1;
  const h = y1 - y0 + 1;
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) out.set(p.px.subarray((y0 + y) * p.w + x0, (y0 + y) * p.w + x1 + 1), y * w);
  return { w, h, ax: ax - x0, ay: ay - y0, px: zlib.deflateRawSync(out, { level: 9 }).toString("base64") };
}

// ---- the slime: a blob that squashes and stretches, in two colors ----
const SLIME_COLORS = { green: ["slime-green lo", "slime-green mid", "slime-green hi"], blue: ["slime-blue lo", "slime-blue mid", "slime-blue hi"] };

function slime(ramp, width, height) {
  const [lo, mid, hi] = ramp.map(c);
  const p = new Pix(16, 16);
  const cx = 7.5;
  const rx = width / 2;
  for (let y = 0; y < height; y++) {
    // Wider toward the bottom, like a drop sitting on the ground.
    const t = y / (height - 1);
    const half = rx * Math.sqrt(1 - (1 - t) ** 2.2);
    for (let x = 0; x < 16; x++) {
      const d = Math.abs(x - cx);
      if (d > half) continue;
      const edge = d > half - 1 || y === height - 1;
      p.set(x, 15 - height + 1 + y, edge ? c("outline") : y > height * 0.7 ? lo : mid);
    }
  }
  const top = 15 - height + 1;
  p.set(5, top + 3, hi);
  p.set(6, top + 3, hi);
  p.set(5, top + 4, hi);
  // Two eyes: white, with a dark pupil.
  for (const x of [5, 9]) {
    p.rect(x, top + Math.floor(height / 2), 2, 2, c("eye"));
    p.set(x + 1, top + Math.floor(height / 2) + 1, c("outline"));
  }
  return frame(p, 8, 15);
}
// Squash, rest, stretch, rest: width and height trade off.
const IDLE = [[14, 10], [13, 11], [12, 12], [13, 11]];

// ---- the crate: planks, iron corners, and a small shake ----
function crate(dx) {
  const p = new Pix(18, 16);
  const x = 1 + dx;
  p.rect(x, 2, 14, 14, c("wood mid"));
  p.rect(x, 2, 14, 1, c("wood hi"));
  p.rect(x, 15, 14, 1, c("outline"));
  for (const y of [6, 10]) p.rect(x, y, 14, 1, c("wood lo"));
  for (const [cx, cy] of [[x, 2], [x + 12, 2], [x, 13], [x + 12, 13]]) p.rect(cx, cy, 2, 2, c("iron"));
  p.rect(x, 1, 14, 1, c("outline"));
  return frame(p, 9, 15);
}

const groups = [
  {
    id: "slime",
    name: "Slime",
    variants: Object.keys(SLIME_COLORS),
    source: "examples/sample-art/art.mjs",
    anims: [{ id: "idle", name: "idle", secs: 0.18, loop: true, frames: Object.values(SLIME_COLORS).map((ramp) => IDLE.map(([w, h]) => slime(ramp, w, h))) }],
  },
  {
    id: "crate",
    name: "Crate",
    variants: ["wood"],
    source: "examples/sample-art/art.mjs",
    anims: [
      { id: "still", name: "still", secs: 0.1, loop: false, frames: [[crate(0)]] },
      { id: "shake", name: "shake", secs: 0.06, loop: false, frames: [[crate(0), crate(1), crate(-1), crate(1), crate(0)]] },
    ],
  },
];

process.stdout.write(JSON.stringify({ format: "glassgames/assets@1", name: "Sample art", clear: CLEAR, palette: palette.map((p) => p.hex), paletteNames: palette.map((p) => p.name), groups, scenes: [] }));
