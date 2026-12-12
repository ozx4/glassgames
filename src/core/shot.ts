// A picture of one asset: a frame, a whole animation as a strip, or a moment of a scene. What an agent attaches to a
// pull request, or looks at itself.
import { animPicture, guardPixels, scenePicture, type Ground, type Pic } from "../view/draw.ts";
import { animBox, sceneFrames, type Assets, type Item } from "../view/model.ts";

export interface ShotOptions {
  /** 1-based frame; for a scene, overrides `time`. */
  frame?: number;
  /** Plate: an index, or part of its name ("crimson"). */
  plate?: number | string;
  zoom?: number;
  mirror?: boolean;
  ground?: Ground;
  /** Every frame of the animation side by side. */
  strip?: boolean;
  /** Seconds into a scene. */
  time?: number;
}

export const assetKeys = (assets: Assets): string[] => assets.items.flatMap((i) => (i.kind === "anim" ? [i.anim.key] : i.kind === "scene" ? [i.scene.key] : []));

export function findAsset(assets: Assets, key: string): Item {
  const want = key.replace(/^scene:/, "scene/").toLowerCase();
  const it = assets.items.find((i) => (i.kind === "anim" ? i.anim.key : i.kind === "scene" ? i.scene.key : "").toLowerCase() === want);
  if (it) return it;
  const near = assetKeys(assets).filter((k) => k.includes(want.split("/").pop() ?? want)).slice(0, 6);
  throw new Error(`No asset "${key}".${near.length ? ` Did you mean ${near.join(", ")}?` : " List them with: list"}`);
}

function plateIndex(variants: string[], plate: number | string | undefined): number {
  if (plate === undefined) return 0;
  if (typeof plate === "number" || /^\d+$/.test(plate)) {
    const i = Number(plate);
    if (i < 0 || i >= variants.length) throw new Error(`Plate ${i} is out of range: there are ${variants.length} (${variants.join(", ")}), counted from 0.`);
    return i;
  }
  const i = variants.findIndex((v) => v.toLowerCase().includes(plate.toLowerCase()));
  if (i < 0) throw new Error(`No plate like "${plate}": ${variants.join(", ")}.`);
  return i;
}

/** The picture, and a line saying what it shows. */
export function shot(assets: Assets, key: string, o: ShotOptions = {}): { pic: Pic; label: string } {
  const it = findAsset(assets, key);
  const ground = o.ground ?? "dark";
  if (it.kind === "anim") {
    const a = it.anim;
    const variant = plateIndex(a.variants, o.plate);
    const frames = a.frames[variant];
    const zoom = Math.max(1, Math.min(8, Math.floor(o.zoom ?? 4)));
    const box = animBox(a);
    const draw = (f: number) => animPicture(assets, a, { variant, frame: f, zoom, mirror: !!o.mirror, onion: false, ground }, box);
    const timing = `${Math.round(a.secs * 1000)} ms a frame${a.loop ? ", looping" : ", played once"}`;
    if (o.strip) {
      guardPixels((box.w * zoom + zoom * 2) * frames.length, box.h * zoom);
      const pics = frames.map((_, f) => draw(f));
      const gap = zoom * 2;
      const w = pics.reduce((n, p) => n + p.w, 0) + gap * (pics.length - 1);
      const h = pics[0].h;
      const out: Pic = { w, h, rgb: new Uint8Array(w * h * 3).fill(48) };
      let x0 = 0;
      for (const p of pics) {
        for (let y = 0; y < h; y++) out.rgb.set(p.rgb.subarray(y * p.w * 3, (y + 1) * p.w * 3), (y * w + x0) * 3);
        x0 += p.w + gap;
      }
      return { pic: out, label: `${a.groupName} · ${a.name}, all ${frames.length} frames, plate ${a.variants[variant]}, ${timing}, ${zoom}×` };
    }
    const frame = Math.max(1, Math.min(frames.length, Math.floor(o.frame ?? 1)));
    return { pic: draw(frame - 1), label: `${a.groupName} · ${a.name}, frame ${frame} of ${frames.length}, plate ${a.variants[variant]}${o.mirror ? ", facing left" : ""}, ${timing}, ${zoom}×` };
  }
  if (it.kind === "scene") {
    const s = it.scene;
    const zoom = Math.max(1, Math.min(8, Math.floor(o.zoom ?? 2)));
    const frame = Math.max(1, Math.min(s.count, Math.floor(o.frame ?? Math.floor((o.time ?? 0) * s.fps) + 1)));
    return { pic: scenePicture(assets, sceneFrames(s)[frame - 1], s.w, s.h, zoom), label: `${s.name} at ${((frame - 1) / s.fps).toFixed(2)} s (frame ${frame} of ${s.count}), ${zoom}×` };
  }
  throw new Error(`"${key}" is a heading, not an asset.`);
}
