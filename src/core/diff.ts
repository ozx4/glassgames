// Art diffs: what changed between two states of a source (two commits, or a commit and the uncommitted working
// copy), frame by frame, and pictures that show it: before, after, and the change marked.
import { animPicture, guardPixels, scenePicture, type Ground, type Pic } from "../view/draw.ts";
import { animBox, sceneFrames, type Assets, type Item, type VAnim, type VFrame } from "../view/model.ts";

export interface FrameChange {
  /** 1-based frame number, and the plate (variant) index. */
  frame: number;
  variant: number;
  changedPixels: number;
}
export interface AssetChange {
  key: string;
  name: string;
  kind: "anim" | "scene";
  status: "added" | "removed" | "changed";
  changedFrames: number;
  totalFrames: number;
  /** The frames that changed most, at most a dozen. */
  top: FrameChange[];
  /** What changed besides pixels: timing, looping, plates. */
  meta: string[];
}
export interface ArtDiff {
  paletteChanged: number;
  changes: AssetChange[];
  unchanged: number;
}

const keyOf = (it: Item) => (it.kind === "anim" ? it.anim.key : it.kind === "scene" ? it.scene.key : "");
const nameOf = (it: Item) => (it.kind === "anim" ? `${it.anim.groupName} · ${it.anim.name}` : it.kind === "scene" ? it.scene.name : "");
const framesOf = (it: Item) => (it.kind === "anim" ? it.anim.frames.reduce((n, v) => n + v.length, 0) : it.kind === "scene" ? it.scene.count : 0);

/** A side's colors as numbers (-1 for clear), so pixels compare by the color shown, not the palette slot. */
export function colorsOf(palette: string[], clear: number): Int32Array {
  const c = new Int32Array(256).fill(-1);
  palette.forEach((hex, i) => i !== clear && (c[i] = parseInt(hex.slice(1), 16)));
  return c;
}

/** Pixels that differ between two frames, lined up by their anchors, compared by the colors they show. */
export function framePixelsChanged(a: VFrame, b: VFrame, ca: Int32Array, cb: Int32Array): number {
  const at = (f: VFrame, colors: Int32Array, x: number, y: number) => {
    const fx = x + f.ax;
    const fy = y + f.ay;
    return fx >= 0 && fy >= 0 && fx < f.w && fy < f.h ? colors[f.px[fy * f.w + fx]] : -1;
  };
  const x0 = Math.min(-a.ax, -b.ax);
  const y0 = Math.min(-a.ay, -b.ay);
  const x1 = Math.max(a.w - a.ax, b.w - b.ax);
  const y1 = Math.max(a.h - a.ay, b.h - b.ay);
  let n = 0;
  if ((x1 - x0) * (y1 - y0) > 64 << 20) return Math.max(a.w * a.h, b.w * b.h);
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) if (at(a, ca, x, y) !== at(b, cb, x, y)) n++;
  return n;
}

export function diffAssets(before: Assets, after: Assets, beforePalette: string[], afterPalette: string[]): ArtDiff {
  const a = new Map(before.items.filter((i) => i.kind !== "header").map((i) => [keyOf(i), i]));
  const b = new Map(after.items.filter((i) => i.kind !== "header").map((i) => [keyOf(i), i]));
  const changes: AssetChange[] = [];
  let unchanged = 0;
  const paletteChanged = Math.max(beforePalette.length, afterPalette.length) - beforePalette.filter((c, i) => afterPalette[i] === c).length;
  const ca = colorsOf(beforePalette, before.clear);
  const cb = colorsOf(afterPalette, after.clear);
  for (const [key, it] of b) {
    const old = a.get(key);
    if (!old) {
      changes.push({ key, name: nameOf(it), kind: it.kind as "anim" | "scene", status: "added", changedFrames: framesOf(it), totalFrames: framesOf(it), top: [], meta: [] });
      continue;
    }
    const frames: FrameChange[] = [];
    const meta: string[] = [];
    if (it.kind === "anim" && old.kind === "anim") {
      if (old.anim.secs !== it.anim.secs) meta.push(`timing ${Math.round(old.anim.secs * 1000)} → ${Math.round(it.anim.secs * 1000)} ms a frame`);
      if (old.anim.loop !== it.anim.loop) meta.push(it.anim.loop ? "now loops" : "now plays once");
      if (old.anim.variants.join("|") !== it.anim.variants.join("|")) meta.push(`plates ${old.anim.variants.join(", ")} → ${it.anim.variants.join(", ")}`);
      it.anim.frames.forEach((v, vi) =>
        v.forEach((f, fi) => {
          const o = old.anim.frames[vi]?.[fi];
          const n = o ? framePixelsChanged(o, f, ca, cb) : f.w * f.h;
          if (n) frames.push({ frame: fi + 1, variant: vi, changedPixels: n });
        }),
      );
      // Frames that were taken away.
      old.anim.frames.forEach((v, vi) => v.slice(it.anim.frames[vi]?.length ?? 0).forEach((f, k) => frames.push({ frame: (it.anim.frames[vi]?.length ?? 0) + k + 1, variant: vi, changedPixels: f.w * f.h })));
    } else if (it.kind === "scene" && old.kind === "scene") {
      if (old.scene.fps !== it.scene.fps) meta.push(`${old.scene.fps} → ${it.scene.fps} fps`);
      if (old.scene.loopFrom !== it.scene.loopFrom) meta.push(`loops from frame ${old.scene.loopFrom + 1} → ${it.scene.loopFrom + 1}`);
      const fa = sceneFrames(old.scene);
      const fb = sceneFrames(it.scene);
      for (let f = 0; f < Math.max(fa.length, fb.length); f++) {
        const x = fa[f];
        const y = fb[f];
        let n = 0;
        if (!x || !y || x.length !== y.length) n = (y ?? x).length;
        else for (let i = 0; i < x.length; i++) if (ca[x[i]] !== cb[y[i]]) n++;
        if (n) frames.push({ frame: f + 1, variant: 0, changedPixels: n });
      }
    }
    if (!frames.length && !meta.length) {
      unchanged++;
      continue;
    }
    changes.push({ key, name: nameOf(it), kind: it.kind as "anim" | "scene", status: "changed", changedFrames: frames.length, totalFrames: framesOf(it), top: [...frames].sort((p, q) => q.changedPixels - p.changedPixels).slice(0, 12), meta });
  }
  for (const [key, it] of a) if (!b.has(key)) changes.push({ key, name: nameOf(it), kind: it.kind as "anim" | "scene", status: "removed", changedFrames: framesOf(it), totalFrames: framesOf(it), top: [], meta: [] });
  return { paletteChanged, changes: changes.sort((p, q) => q.changedFrames / q.totalFrames - p.changedFrames / p.totalFrames), unchanged };
}

const MARK: [number, number, number] = [255, 0, 214];

/** Before, after and the change marked (unchanged pixels dimmed), side by side with a gap. */
export function diffPicture(before: Assets, after: Assets, key: string, frame: number, variant: number, zoom: number, ground: Ground = "dark"): Pic | undefined {
  const find = (as: Assets) => as.items.find((i) => keyOf(i) === key);
  const a = find(before);
  const b = find(after);
  let pa: Pic | undefined;
  let pb: Pic | undefined;
  if ((a?.kind ?? b?.kind) === "anim") {
    const aa = a?.kind === "anim" ? a.anim : undefined;
    const ab = b?.kind === "anim" ? b.anim : undefined;
    // One box for both sides, so a frame that grew lines up with the one before.
    const shared: VAnim | undefined = aa && ab ? { ...ab, frames: [...ab.frames, ...aa.frames] } : (ab ?? aa);
    if (!shared) return undefined;
    const box = animBox(shared);
    const draw = (as: Assets, an: VAnim | undefined) =>
      an && an.frames[variant]?.[frame - 1] ? animPicture(as, an, { variant, frame: frame - 1, zoom, mirror: false, onion: false, ground }, box) : blank(box.w * zoom, box.h * zoom);
    pa = draw(before, aa);
    pb = draw(after, ab);
  } else {
    const sa = a?.kind === "scene" ? a.scene : undefined;
    const sb = b?.kind === "scene" ? b.scene : undefined;
    const s = sb ?? sa;
    if (!s) return undefined;
    const fa = sa ? sceneFrames(sa)[frame - 1] : undefined;
    const fb = sb ? sceneFrames(sb)[frame - 1] : undefined;
    pa = fa && sa ? scenePicture(before, fa, sa.w, sa.h, zoom) : blank(s.w * zoom, s.h * zoom);
    pb = fb && sb ? scenePicture(after, fb, sb.w, sb.h, zoom) : blank(s.w * zoom, s.h * zoom);
  }
  const w = Math.max(pa.w, pb.w);
  const h = Math.max(pa.h, pb.h);
  const gap = Math.max(4, zoom * 2);
  guardPixels(w * 3 + gap * 2, h);
  const out: Pic = { w: w * 3 + gap * 2, h, rgb: new Uint8Array((w * 3 + gap * 2) * h * 3).fill(30) };
  const put = (p: Pic, x0: number) => {
    for (let y = 0; y < p.h; y++) out.rgb.set(p.rgb.subarray(y * p.w * 3, (y + 1) * p.w * 3), (y * out.w + x0) * 3);
  };
  put(pa, 0);
  put(pb, w + gap);
  const x0 = (w + gap) * 2;
  for (let y = 0; y < pb.h; y++) {
    for (let x = 0; x < pb.w; x++) {
      const o = (y * pb.w + x) * 3;
      const q = (y * pa.w + x) * 3;
      const d = (y * out.w + x0 + x) * 3;
      const changed = x >= pa.w || y >= pa.h || pa.rgb[q] !== pb.rgb[o] || pa.rgb[q + 1] !== pb.rgb[o + 1] || pa.rgb[q + 2] !== pb.rgb[o + 2];
      if (changed) out.rgb.set(MARK, d);
      else for (let k = 0; k < 3; k++) out.rgb[d + k] = Math.round(pb.rgb[o + k] * 0.35);
    }
  }
  return out;
}

function blank(w: number, h: number): Pic {
  return { w, h, rgb: new Uint8Array(w * h * 3).fill(20) };
}
