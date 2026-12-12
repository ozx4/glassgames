// The asset viewer's model: a checked manifest (src/manifest.ts) unpacked into frames and a flat list of items to
// browse, the way an editor's project panel lists them.
import zlib from "node:zlib";
import type { Manifest } from "../manifest.ts";

export interface VFrame {
  w: number;
  h: number;
  ax: number;
  ay: number;
  px: Uint8Array;
}
export interface VAnim {
  key: string;
  groupName: string;
  /** The repo file that draws it, when the source says. */
  source?: string;
  name: string;
  secs: number;
  loop: boolean;
  variants: string[];
  frames: VFrame[][];
}
export interface VScene {
  key: string;
  name: string;
  w: number;
  h: number;
  fps: number;
  count: number;
  loopFrom: number;
  packed: string;
  decoded?: Uint8Array[];
  source?: string;
  markers: { frame: number; label: string }[];
}
export type Item = { kind: "header"; label: string } | { kind: "anim"; anim: VAnim } | { kind: "scene"; scene: VScene };

export interface Assets {
  name: string;
  clear: number;
  /** 256 colors as r,g,b triplets; unused entries are black. */
  rgb: Uint8Array;
  colorNames: string[];
  items: Item[];
}

export function loadAssets(m: Manifest): Assets {
  const rgb = new Uint8Array(256 * 3);
  m.palette.forEach((hex, i) => {
    const n = parseInt(hex.slice(1), 16);
    rgb.set([(n >> 16) & 255, (n >> 8) & 255, n & 255], i * 3);
  });
  const items: Item[] = [];
  for (const g of m.groups) {
    items.push({ kind: "header", label: g.name });
    for (const a of g.anims) {
      items.push({
        kind: "anim",
        anim: {
          key: `${g.id}/${a.id}`,
          groupName: g.name,
          ...(g.source ? { source: g.source } : {}),
          name: a.name,
          secs: a.secs,
          loop: a.loop,
          variants: g.variants,
          frames: a.frames.map((v) => v.map((f) => ({ w: f.w, h: f.h, ax: f.ax, ay: f.ay, px: new Uint8Array(zlib.inflateRawSync(Buffer.from(f.px, "base64"))) }))),
        },
      });
    }
  }
  if (m.scenes.length) items.push({ kind: "header", label: "Scenes" });
  for (const s of m.scenes) {
    const markers = [...(s.markers ?? [])].sort((p, q) => p.frame - q.frame);
    items.push({ kind: "scene", scene: { key: `scene/${s.id}`, name: s.name, w: s.w, h: s.h, fps: s.fps, count: s.frames, loopFrom: s.loopFrom ?? 0, packed: s.pixels, markers, ...(s.source ? { source: s.source } : {}) } });
  }
  return { name: m.name, clear: m.clear ?? 255, rgb, colorNames: m.paletteNames ?? [], items };
}

/** A scene's frames, unpacked from their XOR deltas the first time they're asked for. */
export function sceneFrames(s: VScene): Uint8Array[] {
  if (s.decoded) return s.decoded;
  const all = zlib.inflateRawSync(Buffer.from(s.packed, "base64"));
  const size = s.w * s.h;
  const frames: Uint8Array[] = [];
  let prev = new Uint8Array(size);
  for (let f = 0; f < s.count; f++) {
    const cur = new Uint8Array(size);
    for (let i = 0; i < size; i++) cur[i] = all[f * size + i] ^ prev[i];
    frames.push(cur);
    prev = cur;
  }
  s.decoded = frames;
  return frames;
}

/** The box every frame of an animation fits in around its anchor, the same width on both sides so facing left fits too. */
export function animBox(a: VAnim): { side: number; up: number; down: number; w: number; h: number } {
  let side = 0;
  let up = 0;
  let down = 0;
  for (const v of a.frames) {
    for (const f of v) {
      side = Math.max(side, f.ax + 1, f.w - f.ax);
      up = Math.max(up, f.ay);
      down = Math.max(down, f.h - f.ay);
    }
  }
  return { side, up, down, w: side * 2 + 4, h: up + down + 4 };
}

/** The item an `--open` value names: "group/anim" (e.g. trooper/victory), "scene/id" or "scene:id". */
export function findItem(items: Item[], open: string | undefined): number {
  const firstPick = items.findIndex((it) => it.kind !== "header");
  if (!open) return firstPick;
  const want = open.replace(/^scene:/, "scene/").toLowerCase();
  const i = items.findIndex((it) => (it.kind === "anim" ? it.anim.key : it.kind === "scene" ? it.scene.key : "").toLowerCase() === want);
  return i >= 0 ? i : firstPick;
}

export const itemKey = (it: Item | undefined): string => (it?.kind === "anim" ? it.anim.key : it?.kind === "scene" ? it.scene.key : "");
