// The asset manifest (format glassgames/assets@1, see README) is printed by code in a game repo, so the hub checks
// every part of it before anyone's browser or terminal unpacks it: types, sizes, and that every packed picture
// unpacks to exactly its stated size.
import zlib from "node:zlib";

export const MANIFEST_FORMAT = "glassgames/assets@1";
/** The same format under its name before 1.0, so a game's older commits still build. */
const EARLIER_FORMATS: readonly unknown[] = ["gamedev-hub/assets@1"];

export interface Frame {
  w: number;
  h: number;
  ax: number;
  ay: number;
  px: string;
}
export interface Anim {
  id: string;
  name: string;
  secs: number;
  loop: boolean;
  frames: Frame[][];
}
export interface Group {
  id: string;
  name: string;
  variants: string[];
  anims: Anim[];
  /** The repo file that draws this set, relative to the repo (for the code browser). */
  source?: string;
}
export interface Marker {
  /** 0-based frame. */
  frame: number;
  label: string;
}
export interface Scene {
  id: string;
  name: string;
  w: number;
  h: number;
  fps: number;
  frames: number;
  loopFrom?: number;
  delta: "xor";
  pixels: string;
  source?: string;
  /** Named moments, for a walk-through of the scene. */
  markers?: Marker[];
}
export interface Manifest {
  format: typeof MANIFEST_FORMAT;
  name: string;
  clear: number;
  palette: string[];
  paletteNames?: string[];
  groups: Group[];
  scenes: Scene[];
}

const LIMITS = { groups: 64, anims: 512, variants: 16, frames: 1024, totalFrames: 20_000, side: 4096, scenes: 32, sceneFrames: 100_000, pixelBudget: 64 << 20 };

class Bad extends Error {}
const bad = (where: string, what: string): never => {
  throw new Bad(`manifest ${where}: ${what}`);
};
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
// Text from a manifest reaches browsers, terminals and agents' context: no control or invisible formatting characters.
const CONTROL = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/u;
const str = (v: unknown, where: string, max = 120): string => (typeof v === "string" && v.length <= max ? (CONTROL.test(v) && max <= 120 ? bad(where, "must not contain control characters") : v) : bad(where, `must be text of at most ${max} characters`));
const int = (v: unknown, where: string, lo: number, hi: number): number => (Number.isInteger(v) && (v as number) >= lo && (v as number) <= hi ? (v as number) : bad(where, `must be a whole number from ${lo} to ${hi}`));
const relPath = (v: unknown, where: string): string => (typeof v === "string" && /^[\w][\w./-]{0,199}$/.test(v) && !v.split("/").includes("..") ? v : bad(where, "must be a path inside the repo"));
const arr = (v: unknown, where: string, lo: number, hi: number): unknown[] => (Array.isArray(v) && v.length >= lo && v.length <= hi ? v : bad(where, `must be a list of ${lo} to ${hi}`));

/** Unpack a picture, refusing anything that unpacks to more or less than `size` bytes. */
export function unpack(b64: string, size: number, where: string): Buffer {
  let out: Buffer;
  try {
    out = zlib.inflateRawSync(Buffer.from(b64, "base64"), { maxOutputLength: size + 1 });
  } catch {
    return bad(where, "doesn't unpack, or unpacks to more than its stated size");
  }
  return out.length === size ? out : bad(where, `unpacks to ${out.length} bytes, not ${size}`);
}

/** Check a parsed manifest. Throws an Error naming the first problem. */
export function validateManifest(raw: unknown): Manifest {
  if (!isObj(raw)) return bad("", "must be an object");
  if (raw.format !== MANIFEST_FORMAT && !EARLIER_FORMATS.includes(raw.format)) bad("format", `must be ${MANIFEST_FORMAT}`);
  raw.format = MANIFEST_FORMAT;
  str(raw.name, "name");
  const clear = raw.clear === undefined ? 255 : int(raw.clear, "clear", 0, 255);
  const palette = arr(raw.palette, "palette", 1, 255).map((c, i) => (typeof c === "string" && /^#[0-9a-f]{6}$/i.test(c) ? c : bad(`palette[${i}]`, "must be #rrggbb")));
  if (clear < palette.length) bad("clear", "must not be one of the palette's colors");
  if (raw.paletteNames !== undefined) arr(raw.paletteNames, "paletteNames", palette.length, palette.length).forEach((n, i) => str(n, `paletteNames[${i}]`, 64));
  let budget = LIMITS.pixelBudget;
  let framesLeft = LIMITS.totalFrames;
  // A color is fine when it's in the palette or is the clear index: one table lookup per pixel.
  const ok = new Uint8Array(256);
  ok.fill(1, 0, palette.length);
  ok[clear] = 1;
  const spend = (n: number, where: string) => {
    budget -= n;
    if (budget < 0) bad(where, "the manifest's pictures are too large in total");
  };
  const groupIds = new Set<string>();
  arr(raw.groups, "groups", 0, LIMITS.groups).forEach((g, gi) => {
    const gw = `groups[${gi}]`;
    if (!isObj(g)) return bad(gw, "must be an object");
    const gid = str(g.id, `${gw}.id`, 64);
    if (!/^[\w-]+$/.test(gid) || gid === "scene") bad(`${gw}.id`, "must be letters, digits, _ or -, and not \"scene\"");
    if (groupIds.has(gid)) bad(`${gw}.id`, `repeats "${gid}"`);
    groupIds.add(gid);
    const animIds = new Set<string>();
    str(g.name, `${gw}.name`);
    if (g.source !== undefined) relPath(g.source, `${gw}.source`);
    const variants = arr(g.variants, `${gw}.variants`, 1, LIMITS.variants);
    variants.forEach((v, vi) => str(v, `${gw}.variants[${vi}]`, 64));
    arr(g.anims, `${gw}.anims`, 1, LIMITS.anims).forEach((a, ai) => {
      const aw = `${gw}.anims[${ai}]`;
      if (!isObj(a)) return bad(aw, "must be an object");
      const aid = str(a.id, `${aw}.id`, 64);
      if (!/^[\w-]+$/.test(aid)) bad(`${aw}.id`, "must be letters, digits, _ or -");
      if (animIds.has(aid)) bad(`${aw}.id`, `repeats "${aid}"`);
      animIds.add(aid);
      str(a.name, `${aw}.name`);
      if (typeof a.secs !== "number" || !(a.secs >= 0.001 && a.secs <= 60)) bad(`${aw}.secs`, "must be 0.001 to 60 seconds");
      if (typeof a.loop !== "boolean") bad(`${aw}.loop`, "must be true or false");
      arr(a.frames, `${aw}.frames`, variants.length, variants.length).forEach((vf, vi) =>
        arr(vf, `${aw}.frames[${vi}]`, 1, LIMITS.frames).forEach((f, fi) => {
          const fw = `${aw}.frames[${vi}][${fi}]`;
          if (--framesLeft < 0) bad(fw, `the manifest has more than ${LIMITS.totalFrames} frames`);
          if (!isObj(f)) return bad(fw, "must be an object");
          const w = int(f.w, `${fw}.w`, 1, LIMITS.side);
          const h = int(f.h, `${fw}.h`, 1, LIMITS.side);
          int(f.ax, `${fw}.ax`, -4096, 8192);
          int(f.ay, `${fw}.ay`, -4096, 8192);
          spend(w * h, fw);
          const px = unpack(str(f.px, `${fw}.px`, 64 << 20), w * h, `${fw}.px`);
          for (let i = 0; i < px.length; i++) if (ok[px[i]] === 0) bad(fw, `uses color ${px[i]}, which isn't in the palette`);
        }),
      );
    });
  });
  const sceneIds = new Set<string>();
  arr(raw.scenes, "scenes", 0, LIMITS.scenes).forEach((s, si) => {
    const sw = `scenes[${si}]`;
    if (!isObj(s)) return bad(sw, "must be an object");
    const sid = str(s.id, `${sw}.id`, 64);
    if (!/^[\w-]+$/.test(sid)) bad(`${sw}.id`, "must be letters, digits, _ or -");
    if (sceneIds.has(sid)) bad(`${sw}.id`, `repeats "${sid}"`);
    sceneIds.add(sid);
    str(s.name, `${sw}.name`);
    const w = int(s.w, `${sw}.w`, 1, LIMITS.side);
    const h = int(s.h, `${sw}.h`, 1, LIMITS.side);
    int(s.fps, `${sw}.fps`, 1, 240);
    const frames = int(s.frames, `${sw}.frames`, 1, LIMITS.sceneFrames);
    if (s.loopFrom !== undefined) int(s.loopFrom, `${sw}.loopFrom`, 0, frames - 1);
    if (s.delta !== "xor") bad(`${sw}.delta`, "must be xor");
    if (s.source !== undefined) relPath(s.source, `${sw}.source`);
    if (s.markers !== undefined) {
      arr(s.markers, `${sw}.markers`, 0, 64).forEach((mk, mi) => {
        if (!isObj(mk)) return bad(`${sw}.markers[${mi}]`, "must be an object");
        int(mk.frame, `${sw}.markers[${mi}].frame`, 0, frames - 1);
        str(mk.label, `${sw}.markers[${mi}].label`, 80);
      });
    }
    spend(w * h * frames, sw);
    // Scene pixels are stored as XOR deltas, so their bytes aren't colors until decoded. Players map every byte through
    // a 256-entry table, so a byte outside the palette draws as nothing rather than reading past the palette.
    unpack(str(s.pixels, `${sw}.pixels`, 256 << 20), w * h * frames, `${sw}.pixels`);
  });
  return raw as unknown as Manifest;
}
