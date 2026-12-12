// The sprite-sheet export: every frame of every animation packed into one transparent PNG, with a JSON map in the
// layout Aseprite writes (frames by name, each with its rectangle, duration and pivot, plus tags), which most engines
// and art tools read. Frames that are pixel-for-pixel the same are stored once.
import { pngOf } from "../view/draw.ts";
import type { Assets, VFrame } from "../view/model.ts";

export interface Atlas {
  png: Buffer;
  json: {
    frames: Record<string, { frame: { x: number; y: number; w: number; h: number }; duration: number; pivot: { x: number; y: number }; plate: string }>;
    meta: { app: string; image: string; format: "RGBA8888"; size: { w: number; h: number }; frameTags: { name: string; from: number; to: number; direction: "forward" }[] };
  };
}

const PAD = 1;

export function buildAtlas(assets: Assets, image = "atlas.png", maxWidth = 1024): Atlas {
  // Every frame once, in order, with the names that point at it.
  const unique: { f: VFrame; key: string }[] = [];
  const byContent = new Map<string, number>();
  const named: { name: string; slot: number; secs: number; anchor: [number, number]; plate: string; tag: string }[] = [];
  for (const it of assets.items) {
    if (it.kind !== "anim") continue;
    const a = it.anim;
    a.frames.forEach((v, vi) =>
      v.forEach((f, fi) => {
        const content = `${f.w}x${f.h}:${Buffer.from(f.px).toString("base64")}`;
        let slot = byContent.get(content);
        if (slot === undefined) {
          slot = unique.length;
          unique.push({ f, key: content });
          byContent.set(content, slot);
        }
        const plate = a.variants[vi] ?? String(vi);
        named.push({ name: `${a.key}/${vi}/${fi}`, slot, secs: a.secs, anchor: [f.ax, f.ay], plate, tag: `${a.key}/${vi}` });
      }),
    );
  }
  // Shelf packing, tallest first.
  const order = unique.map((_, i) => i).sort((p, q) => unique[q].f.h - unique[p].f.h || unique[q].f.w - unique[p].f.w);
  const at: { x: number; y: number }[] = [];
  let x = PAD;
  let y = PAD;
  let shelf = 0;
  let width = 0;
  for (const i of order) {
    const f = unique[i].f;
    if (x + f.w + PAD > maxWidth && x > PAD) {
      x = PAD;
      y += shelf + PAD;
      shelf = 0;
    }
    at[i] = { x, y };
    x += f.w + PAD;
    width = Math.max(width, x);
    shelf = Math.max(shelf, f.h);
  }
  const W = Math.max(1, width);
  const H = Math.max(1, y + shelf + PAD);
  const rgba = new Uint8Array(W * H * 4);
  unique.forEach(({ f }, i) => {
    for (let fy = 0; fy < f.h; fy++) {
      for (let fx = 0; fx < f.w; fx++) {
        const c = f.px[fy * f.w + fx];
        if (c === assets.clear) continue;
        const o = ((at[i].y + fy) * W + at[i].x + fx) * 4;
        rgba.set([assets.rgb[c * 3], assets.rgb[c * 3 + 1], assets.rgb[c * 3 + 2], 255], o);
      }
    }
  });
  const frames: Atlas["json"]["frames"] = {};
  const tags: Atlas["json"]["meta"]["frameTags"] = [];
  named.forEach((n, i) => {
    const f = unique[n.slot].f;
    frames[n.name] = { frame: { x: at[n.slot].x, y: at[n.slot].y, w: f.w, h: f.h }, duration: Math.round(n.secs * 1000), pivot: { x: n.anchor[0], y: n.anchor[1] }, plate: n.plate };
    const last = tags[tags.length - 1];
    if (last?.name === n.tag) last.to = i;
    else tags.push({ name: n.tag, from: i, to: i, direction: "forward" });
  });
  return { png: pngOf(W, H, 4, rgba), json: { frames, meta: { app: "glassgames", image, format: "RGBA8888", size: { w: W, h: H }, frameTags: tags } } };
}
