// Asset checks: the mistakes that slip past a person reading code, found without anyone having to look. Each check
// names the asset and frames it's about, so an agent can go straight to them.
import type { Assets, VAnim, VFrame } from "../view/model.ts";

export type Level = "error" | "warn" | "info";
export interface Finding {
  level: Level;
  rule: string;
  asset: string;
  message: string;
  /** Frame numbers from 1, as people count them. */
  frames?: number[];
}

const same = (a: VFrame, b: VFrame) => a.w === b.w && a.h === b.h && a.ax === b.ax && a.ay === b.ay && a.px.every((c, i) => c === b.px[i]);
const opaque = (f: VFrame, clear: number) => f.px.some((c) => c !== clear);

/** Where the frame's lowest drawn pixel is, relative to its anchor: its feet, for a character. */
function bottom(f: VFrame, clear: number): number {
  for (let y = f.h - 1; y >= 0; y--) for (let x = 0; x < f.w; x++) if (f.px[y * f.w + x] !== clear) return y - f.ay;
  return 0;
}

/** Pixels drawn in one frame but not the other, the two lined up by their anchors: where their outlines differ. */
function outlineDiff(a: VFrame, b: VFrame, clear: number): number {
  const x0 = Math.min(-a.ax, -b.ax);
  const y0 = Math.min(-a.ay, -b.ay);
  const x1 = Math.max(a.w - a.ax, b.w - b.ax);
  const y1 = Math.max(a.h - a.ay, b.h - b.ay);
  if ((x1 - x0) * (y1 - y0) > 16 << 20) return 1;
  const drawn = (f: VFrame, x: number, y: number) => {
    const fx = x + f.ax;
    const fy = y + f.ay;
    return fx >= 0 && fy >= 0 && fx < f.w && fy < f.h && f.px[fy * f.w + fx] !== clear;
  };
  let n = 0;
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) if (drawn(a, x, y) !== drawn(b, x, y)) n++;
  return n;
}

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

function lintAnim(a: VAnim, clear: number, out: Finding[]): void {
  const at = (level: Level, rule: string, message: string, frames?: number[]) => out.push({ level, rule, asset: a.key, message, ...(frames?.length ? { frames } : {}) });
  const counts = a.frames.map((v) => v.length);
  if (new Set(counts).size > 1) at("error", "plates-out-of-step", `the plates have different frame counts (${a.variants.map((n, i) => `${n}: ${counts[i]}`).join(", ")}), so they'd play out of step`);
  if (a.secs * 60 < 0.95) at("warn", "faster-than-a-tick", `each frame lasts ${Math.round(a.secs * 1000)} ms, shorter than one 60-a-second tick, so some frames would never show`);
  if (a.secs > 1) at("info", "slow-frames", `each frame lasts ${a.secs} s`);
  const v0 = a.frames[0];
  const empty = v0.map((f, i) => (opaque(f, clear) ? -1 : i + 1)).filter((i) => i > 0);
  if (empty.length) at("warn", "empty-frame", `nothing is drawn in ${empty.length === 1 ? "this frame" : "these frames"}`, empty);
  const repeats = v0.map((f, i) => (i > 0 && same(f, v0[i - 1]) ? i + 1 : -1)).filter((i) => i > 0);
  if (repeats.length && v0.length > 1) at("info", "repeated-frame", `${repeats.length === 1 ? "this frame repeats" : "these frames repeat"} the one before (a hold, or a frame to remove)`, repeats);
  if (a.loop && v0.length > 2 && same(v0[0], v0[v0.length - 1])) at("warn", "loop-seam", "the last frame repeats the first, so the loop shows that pose twice in a row", [1, v0.length]);
  // Feet: in an animation that keeps its feet on the ground, the lowest drawn pixel shouldn't wander from the anchor.
  const bottoms = v0.map((f) => bottom(f, clear));
  const mid = median(bottoms);
  const slid = bottoms.map((b, i) => (Math.abs(b - mid) > 2 ? i + 1 : -1)).filter((i) => i > 0);
  if (slid.length && slid.length < v0.length / 2) at("info", "feet-move", `the lowest drawn pixel moves more than 2 px from the rest of the animation's (a jump, or a slip off the anchor)`, slid);
  // Plates are recolors: each should have the same silhouette as the first, frame for frame.
  for (let v = 1; v < a.frames.length; v++) {
    const off: number[] = [];
    a.frames[v].forEach((f, i) => {
      const base = v0[i];
      if (base && outlineDiff(base, f, clear) > 0) off.push(i + 1);
    });
    if (off.length) at("warn", "plate-silhouette", `the ${a.variants[v]} plate's outline differs from ${a.variants[0]}'s, though plates should only change colors`, off);
  }
}

export function lintAssets(assets: Assets, palette: string[]): Finding[] {
  const out: Finding[] = [];
  const used = new Uint8Array(256);
  for (const it of assets.items) {
    if (it.kind !== "anim") continue;
    lintAnim(it.anim, assets.clear, out);
    for (const v of it.anim.frames) for (const f of v) for (const c of f.px) used[c] = 1;
  }
  const unused = palette.map((_, i) => i).filter((i) => !used[i]);
  if (unused.length) {
    const names = unused.slice(0, 8).map((i) => assets.colorNames[i] || `#${i}`);
    out.push({ level: "info", rule: "unused-colors", asset: "palette", message: `${unused.length} of ${palette.length} colors aren't used by any sprite (scenes may use them): ${names.join(", ")}${unused.length > 8 ? ", …" : ""}` });
  }
  const order: Record<Level, number> = { error: 0, warn: 1, info: 2 };
  return out.sort((a, b) => order[a.level] - order[b.level] || a.asset.localeCompare(b.asset));
}
