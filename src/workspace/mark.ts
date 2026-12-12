// The real GlassWitness mark (hat over a prompt, recolored slate-green) drawn as a Kitty image, with a soft light
// sweeping across it. Pure helpers (box fitting, frames, escape strings) plus a small display that places and
// replaces the image, and removes it again.
import fs from "node:fs";
import path from "node:path";
import { readAsset } from "../self.ts";
import { decodePng, pngOf } from "../view/draw.ts";
import { probe, type Caps } from "../studio/term.ts";

export interface Mark {
  w: number;
  h: number;
  data: Uint8Array;
}

let cached: Mark | undefined;
/** assets/emblem/mark-sage.png: RGBA on a transparent ground. */
export function loadMark(file = "mark-sage.png"): Mark {
  if (cached && file.endsWith("mark-sage.png")) return cached;
  const d = decodePng((file === "mark-sage.png" ? readAsset("assets/emblem/mark-sage.png") : undefined) ?? fs.readFileSync(file));
  if (d.channels !== 4) throw new Error("the mark needs an alpha channel");
  const m = { w: d.w, h: d.h, data: d.data };
  if (file.endsWith("mark-sage.png")) cached = m;
  return m;
}

export interface Box {
  /** The box in cells. */
  cols: number;
  rows: number;
  /** The box in pixels (cols × cellW, rows × cellH). */
  pw: number;
  ph: number;
}

/** The smallest whole-cell box that holds the mark `rows` cells tall at its own aspect ratio. */
export function fitBox(markW: number, markH: number, rows: number, cellW: number, cellH: number): Box {
  const ph = rows * cellH;
  const widthPx = (markW / markH) * ph;
  const cols = Math.max(1, Math.ceil(widthPx / cellW - 1e-9));
  return { cols, rows, pw: cols * cellW, ph };
}

/** The mark scaled (area average, premultiplied alpha) to fit inside pw × ph at its own aspect, centered on a transparent canvas. */
export function scaleMark(m: Mark, pw: number, ph: number): Uint8Array {
  const scale = Math.min(pw / m.w, ph / m.h);
  const dw = Math.max(1, Math.round(m.w * scale));
  const dh = Math.max(1, Math.round(m.h * scale));
  const ox = Math.floor((pw - dw) / 2);
  const oy = Math.floor((ph - dh) / 2);
  const out = new Uint8Array(pw * ph * 4);
  for (let y = 0; y < dh; y++) {
    const y0 = (y * m.h) / dh;
    const y1 = ((y + 1) * m.h) / dh;
    for (let x = 0; x < dw; x++) {
      const x0 = (x * m.w) / dw;
      const x1 = ((x + 1) * m.w) / dw;
      let r = 0, g = 0, b = 0, a = 0, wsum = 0;
      for (let sy = Math.floor(y0); sy < Math.min(m.h, Math.ceil(y1)); sy++) {
        const wy = Math.min(sy + 1, y1) - Math.max(sy, y0);
        for (let sx = Math.floor(x0); sx < Math.min(m.w, Math.ceil(x1)); sx++) {
          const wgt = wy * (Math.min(sx + 1, x1) - Math.max(sx, x0));
          const i = (sy * m.w + sx) * 4;
          const al = m.data[i + 3] * wgt;
          r += m.data[i] * al;
          g += m.data[i + 1] * al;
          b += m.data[i + 2] * al;
          a += al;
          wsum += wgt;
        }
      }
      const o = ((y + oy) * pw + (x + ox)) * 4;
      if (a > 0) {
        out[o] = Math.round(r / a);
        out[o + 1] = Math.round(g / a);
        out[o + 2] = Math.round(b / a);
        out[o + 3] = Math.round(a / wsum);
      }
    }
  }
  return out;
}

const LIGHT = [0xe8, 0xf4, 0xee] as const;

/** The sweep's phase at a time: a pass every 3 s lasting 1.4 s; undefined while it rests (nothing to redraw). */
export const sweepPhase = (ms: number): number | undefined => {
  const t = (ms % 3000) / 1400;
  return t <= 1 ? t : undefined;
};

/** A frame of the scaled mark with a soft diagonal band of light at `phase` (0..1), weighted by each pixel's alpha. */
export function shimmerFrame(base: Uint8Array, pw: number, ph: number, phase: number | undefined): Uint8Array {
  if (phase === undefined) return base;
  const out = new Uint8Array(base);
  const center = -0.2 + phase * 1.4;
  for (let y = 0; y < ph; y++) {
    for (let x = 0; x < pw; x++) {
      const i = (y * pw + x) * 4;
      if (base[i + 3] === 0) continue;
      const u = (x / pw + (y / ph) * 0.55) / 1.55; // along the diagonal
      const d = Math.abs(u - center);
      const f = d > 0.16 ? 0 : (1 - d / 0.16) ** 2 * 0.8 * (base[i + 3] / 255);
      if (f <= 0) continue;
      for (let k = 0; k < 3; k++) out[i + k] = Math.round(base[i + k] + (LIGHT[k] - base[i + k]) * f);
    }
  }
  return out;
}

export const frameBytes = (base: Uint8Array, box: Box, phase: number | undefined): Buffer => pngOf(box.pw, box.ph, 4, shimmerFrame(base, box.pw, box.ph, phase));

/** Place (or replace, with the same id) a PNG at the cursor, scaled by the terminal to exactly cols × rows cells; the cursor doesn't move. */
export function kittyPlace(bytes: Buffer, id: number, cols: number, rows: number): string {
  const b64 = bytes.toString("base64");
  let out = "";
  for (let at = 0; at < b64.length; at += 4096) {
    const part = b64.slice(at, at + 4096);
    const more = at + 4096 < b64.length ? 1 : 0;
    out += at === 0 ? `\x1b_Ga=T,f=100,i=${id},p=1,c=${cols},r=${rows},C=1,q=2,m=${more};${part}\x1b\\` : `\x1b_Gm=${more};${part}\x1b\\`;
  }
  return out;
}
export const kittyRemove = (id: number): string => `\x1b_Ga=d,d=I,i=${id},q=2\x1b\\`;

export interface Region {
  x: number;
  y: number;
  cols: number;
  rows: number;
}

/** Puts the mark on the screen and keeps it shimmering; only sends what changed. */
export class MarkDisplay {
  #id: number;
  #write: (s: string) => void;
  #cell: { w: number; h: number };
  #at = "";
  #lastPhase: number | undefined | null = null;
  #base?: Uint8Array;
  constructor(write: (s: string) => void, cell: { w: number; h: number }, id = 4711) {
    this.#write = write;
    this.#cell = cell;
    this.#id = id;
  }
  /** Draw the mark in `region` (or remove it when there is none) for time `ms`. */
  update(region: Region | undefined, ms: number): void {
    if (!region) return this.clear();
    const box = fitBox(loadMark().w, loadMark().h, region.rows, this.#cell.w, this.#cell.h);
    const key = `${region.x},${region.y},${region.cols},${region.rows}`;
    const moved = key !== this.#at;
    const phase = sweepPhase(ms);
    if (!moved && phase === this.#lastPhase) return;
    if (moved) {
      this.clear();
      this.#base = scaleMark(loadMark(), box.pw, box.ph);
      this.#at = key;
    }
    this.#lastPhase = phase;
    const bytes = frameBytes(this.#base!, box, phase);
    this.#write(`\x1b7\x1b[${region.y + 1};${region.x + 1}H${kittyPlace(bytes, this.#id, box.cols, box.rows)}\x1b8`);
  }
  clear(): void {
    if (this.#at) this.#write(kittyRemove(this.#id));
    this.#at = "";
    this.#lastPhase = null;
  }
}

/** Does this terminal draw Kitty images, and how big is a cell? Needs stdin in raw mode. GDH_NO_IMAGES=1 turns images off. */
export async function probeImages(): Promise<(Caps & { kitty: boolean }) | undefined> {
  if (process.env.GDH_NO_IMAGES === "1" || !process.stdin.isTTY || !process.stdout.isTTY) return undefined;
  const caps = await probe();
  return caps.kitty ? caps : undefined;
}
