// A game's thumbnail: its hero resource (an asset or scene from the game's art) drawn large on graphite, as a PNG ggd
// renders and keeps, and draws again when the art changes. Never blank: with no hero chosen it is the first scene, else
// the first animation's first frame, else the game's initials on graphite.
import fs from "node:fs";
import path from "node:path";
import { load, type Loaded } from "./core/load.ts";
import { findAsset, shot } from "./core/shot.ts";
import type { Game } from "./games.ts";
import type { HubConfig } from "./config.ts";
import { Sources } from "./sources.ts";
import { decodePng, pngOf, type Pic } from "./view/draw.ts";
import type { Assets, Item } from "./view/model.ts";

/** The card's size in pixels: drawn for a 2x screen, so a pixel-art sprite is a whole-number multiple of itself. */
export const THUMB_W = 960;
export const THUMB_H = 540;
const BACK: [number, number, number] = [13, 15, 21];
const INK: [number, number, number] = [143, 179, 166];
const EDGE: [number, number, number] = [34, 38, 47];

export type ThumbKind = "hero" | "scene" | "animation" | "placeholder" | "picture";
export interface Thumb {
  /** The PNG's path. */
  path: string;
  kind: ThumbKind;
  /** The asset it shows, when it shows one. */
  asset?: string;
  /** What it was drawn from (the art's commit and the hero): a thumbnail with this key is current. */
  key: string;
  /** It was already drawn for the art as it is now. */
  cached: boolean;
}

/** The picture the importer kept for a game (a screenshot it captured, or the repo's own), when there is one. */
export function importedPicture(cfg: Pick<HubConfig, "dataDir">, id: string): string | undefined {
  const f = path.join(cfg.dataDir, "import", id, "picture.png");
  return fs.statSync(f, { throwIfNoEntry: false })?.isFile() ? f : undefined;
}

export const thumbsDir = (cfg: Pick<HubConfig, "dataDir">): string => path.join(cfg.dataDir, "thumbs");

// ---------- drawing ----------

/** A picture scaled into the card by nearest neighbor (a whole-number multiple when it fits at least once), centered. */
export function cardOf(p: Pic, w = THUMB_W, h = THUMB_H): Buffer {
  const rgb = new Uint8Array(w * h * 3);
  for (let i = 0; i < w * h; i++) rgb.set(BACK, i * 3);
  const fit = Math.min((w * 0.92) / p.w, (h * 0.92) / p.h);
  // Whole multiples keep every source pixel the same size; a picture bigger than the card is scaled down.
  const scale = fit >= 1 ? Math.floor(fit) : fit;
  const dw = Math.max(1, Math.round(p.w * scale));
  const dh = Math.max(1, Math.round(p.h * scale));
  const x0 = Math.floor((w - dw) / 2);
  const y0 = Math.floor((h - dh) / 2);
  for (let y = 0; y < dh; y++) {
    const sy = Math.min(p.h - 1, Math.floor(y / scale));
    for (let x = 0; x < dw; x++) {
      const sx = Math.min(p.w - 1, Math.floor(x / scale));
      const o = (sy * p.w + sx) * 3;
      rgb.set([p.rgb[o], p.rgb[o + 1], p.rgb[o + 2]], ((y0 + y) * w + x0 + x) * 3);
    }
  }
  return pngOf(w, h, 3, rgb);
}

// A 5 by 7 font for the initials: one string a row, # for a lit pixel.
export const FONT: Record<string, string[]> = {
  A: [".###.", "#...#", "#...#", "#####", "#...#", "#...#", "#...#"], B: ["####.", "#...#", "#...#", "####.", "#...#", "#...#", "####."],
  C: [".####", "#....", "#....", "#....", "#....", "#....", ".####"], D: ["####.", "#...#", "#...#", "#...#", "#...#", "#...#", "####."],
  E: ["#####", "#....", "#....", "####.", "#....", "#....", "#####"], F: ["#####", "#....", "#....", "####.", "#....", "#....", "#...."],
  G: [".####", "#....", "#....", "#.###", "#...#", "#...#", ".###."], H: ["#...#", "#...#", "#...#", "#####", "#...#", "#...#", "#...#"],
  I: ["#####", "..#..", "..#..", "..#..", "..#..", "..#..", "#####"], J: ["..###", "...#.", "...#.", "...#.", "...#.", "#..#.", ".##.."],
  K: ["#...#", "#..#.", "#.#..", "##...", "#.#..", "#..#.", "#...#"], L: ["#....", "#....", "#....", "#....", "#....", "#....", "#####"],
  M: ["#...#", "##.##", "#.#.#", "#.#.#", "#...#", "#...#", "#...#"], N: ["#...#", "##..#", "#.#.#", "#.#.#", "#..##", "#...#", "#...#"],
  O: [".###.", "#...#", "#...#", "#...#", "#...#", "#...#", ".###."], P: ["####.", "#...#", "#...#", "####.", "#....", "#....", "#...."],
  Q: [".###.", "#...#", "#...#", "#...#", "#.#.#", "#..#.", ".##.#"], R: ["####.", "#...#", "#...#", "####.", "#.#..", "#..#.", "#...#"],
  S: [".####", "#....", "#....", ".###.", "....#", "....#", "####."], T: ["#####", "..#..", "..#..", "..#..", "..#..", "..#..", "..#.."],
  U: ["#...#", "#...#", "#...#", "#...#", "#...#", "#...#", ".###."], V: ["#...#", "#...#", "#...#", "#...#", "#...#", ".#.#.", "..#.."],
  W: ["#...#", "#...#", "#...#", "#.#.#", "#.#.#", "##.##", "#...#"], X: ["#...#", "#...#", ".#.#.", "..#..", ".#.#.", "#...#", "#...#"],
  Y: ["#...#", "#...#", ".#.#.", "..#..", "..#..", "..#..", "..#.."], Z: ["#####", "....#", "...#.", "..#..", ".#...", "#....", "#####"],
  "0": [".###.", "#...#", "#..##", "#.#.#", "##..#", "#...#", ".###."], "1": ["..#..", ".##..", "..#..", "..#..", "..#..", "..#..", ".###."],
  "2": [".###.", "#...#", "....#", "...#.", "..#..", ".#...", "#####"], "3": ["####.", "....#", "....#", ".###.", "....#", "....#", "####."],
  "4": ["...#.", "..##.", ".#.#.", "#..#.", "#####", "...#.", "...#."], "5": ["#####", "#....", "####.", "....#", "....#", "#...#", ".###."],
  "6": [".###.", "#....", "#....", "####.", "#...#", "#...#", ".###."], "7": ["#####", "....#", "...#.", "..#..", ".#...", ".#...", ".#..."],
  "8": [".###.", "#...#", "#...#", ".###.", "#...#", "#...#", ".###."], "9": [".###.", "#...#", "#...#", ".####", "....#", "....#", ".###."],
};

/** The letters a game's placeholder shows: the first letters of its first two words, else its first two letters. */
export function initialsOf(name: string): string {
  const words = name.toUpperCase().replace(/[^A-Z0-9 ]+/g, " ").split(/\s+/).filter(Boolean);
  const text = words.length >= 2 ? words[0][0] + words[1][0] : (words[0] ?? "").slice(0, 2);
  return text || "GG";
}

/** The placeholder: the game's initials in sage on graphite, with a frame. Always the same for the same name. */
export function placeholderCard(name: string, w = THUMB_W, h = THUMB_H): Buffer {
  const rgb = new Uint8Array(w * h * 3);
  for (let i = 0; i < w * h; i++) rgb.set(BACK, i * 3);
  const px = (x: number, y: number, c: [number, number, number]) => {
    if (x >= 0 && y >= 0 && x < w && y < h) rgb.set(c, (y * w + x) * 3);
  };
  // A quiet dotted grid, and a frame inside the edge.
  for (let y = 16; y < h; y += 32) for (let x = 16; x < w; x += 32) for (let d = 0; d < 3; d++) for (let e = 0; e < 3; e++) px(x + d, y + e, EDGE);
  for (let t = 0; t < 4; t++) for (let x = 24; x < w - 24; x++) (px(x, 24 + t, EDGE), px(x, h - 28 + t, EDGE));
  for (let t = 0; t < 4; t++) for (let y = 24; y < h - 24; y++) (px(24 + t, y, EDGE), px(w - 28 + t, y, EDGE));
  const letters = [...initialsOf(name)];
  const scale = 22; // each font pixel is 22 card pixels
  const gap = scale * 2;
  const total = letters.length * 5 * scale + (letters.length - 1) * gap;
  let x0 = Math.floor((w - total) / 2);
  const y0 = Math.floor((h - 7 * scale) / 2);
  for (const ch of letters) {
    const glyph = FONT[ch] ?? FONT["0"];
    for (let gy = 0; gy < 7; gy++) for (let gx = 0; gx < 5; gx++) if (glyph[gy][gx] === "#") for (let dy = 0; dy < scale; dy++) for (let dx = 0; dx < scale; dx++) px(x0 + gx * scale + dx, y0 + gy * scale + dy, INK);
    x0 += 5 * scale + gap;
  }
  return pngOf(w, h, 3, rgb);
}

// ---------- choosing and keeping ----------

/** The asset a game's thumbnail shows: the hero when it is in the art, else the first scene, else the first animation. */
export function pickHero(assets: Assets, hero?: string): { key: string; kind: "hero" | "scene" | "animation" } | undefined {
  if (hero) {
    try {
      const it = findAsset(assets, hero);
      return { key: it.kind === "anim" ? it.anim.key : it.kind === "scene" ? it.scene.key : hero, kind: "hero" };
    } catch {
      // Gone from the art: the default stands in.
    }
  }
  const scene = assets.items.find((i): i is Extract<Item, { kind: "scene" }> => i.kind === "scene");
  if (scene) return { key: scene.scene.key, kind: "scene" };
  const anim = assets.items.find((i): i is Extract<Item, { kind: "anim" }> => i.kind === "anim");
  return anim ? { key: anim.anim.key, kind: "animation" } : undefined;
}

/** The picture of one asset for a card: a scene a third of the way in (where it has something to show), an animation's first frame. */
export function assetPic(assets: Assets, key: string): Pic {
  const it = findAsset(assets, key);
  if (it.kind === "scene") return shot(assets, key, { frame: Math.max(1, Math.round(it.scene.count * 0.3)), zoom: 1 }).pic;
  return shot(assets, key, { frame: 1, zoom: 1 }).pic;
}

interface Meta {
  key: string;
  kind: ThumbKind;
  asset?: string;
}

const readMeta = (file: string): Meta | undefined => {
  try {
    const m = JSON.parse(fs.readFileSync(file, "utf8")) as Meta;
    return typeof m.key === "string" && typeof m.kind === "string" ? m : undefined;
  } catch {
    return undefined;
  }
};

export interface ThumbDeps {
  /** The game's art as it is now (default: build and read its first source). */
  loadArt?: (cfg: HubConfig, sourceId: string) => Promise<Loaded>;
}

const realLoad = (cfg: HubConfig, sourceId: string): Promise<Loaded> => load(new Sources(cfg), sourceId, undefined, { build: true });

const write = (file: string, bytes: Buffer | string): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, bytes);
  fs.renameSync(tmp, file);
};

/** Where a game's thumbnail is kept, and what it was drawn from (null until one is drawn). */
export const thumbFile = (cfg: Pick<HubConfig, "dataDir">, id: string): string => path.join(thumbsDir(cfg), `${id}.png`);
export function thumbNow(cfg: Pick<HubConfig, "dataDir">, id: string): Thumb | undefined {
  const m = readMeta(path.join(thumbsDir(cfg), `${id}.json`));
  return m && fs.existsSync(thumbFile(cfg, id)) ? { path: thumbFile(cfg, id), kind: m.kind, ...(m.asset ? { asset: m.asset } : {}), key: m.key, cached: true } : undefined;
}

/**
 * Draw (or find) a game's thumbnail. `cfg` is the studio's config; the game's own art is read through withGame. With
 * `build: false` the art isn't built: what is kept stands, else the placeholder (so a list of games answers at once).
 * A game whose art fails to build gets the placeholder, never an error.
 */
export async function ensureThumb(cfg: HubConfig, game: Game, o: { hero?: string; build?: boolean; force?: boolean } = {}, deps: ThumbDeps = {}): Promise<Thumb> {
  const file = thumbFile(cfg, game.id);
  const metaFile = path.join(thumbsDir(cfg), `${game.id}.json`);
  const have = thumbNow(cfg, game.id);
  const placeholder = (): Thumb => {
    const key = `placeholder|${game.name}`;
    if (!(have && have.key === key && !o.force)) {
      write(file, placeholderCard(game.name));
      write(metaFile, `${JSON.stringify({ key, kind: "placeholder" })}\n`);
    }
    return { path: file, kind: "placeholder", key, cached: !!(have && have.key === key && !o.force) };
  };
  // A picture the importer found or captured (src/import) is the thumbnail unless the person chose a hero.
  const picFile = importedPicture(cfg, game.id);
  if (!o.hero && picFile) {
    const key = `picture|${fs.statSync(picFile).mtimeMs}|1`;
    if (have && have.key === key && !o.force) return have;
    try {
      const p = decodePng(fs.readFileSync(picFile));
      const rgb = new Uint8Array(p.w * p.h * 3);
      for (let i = 0; i < p.w * p.h; i++) {
        const a = p.channels === 4 ? p.data[i * 4 + 3] / 255 : 1;
        for (let k = 0; k < 3; k++) rgb[i * 3 + k] = Math.round(p.data[i * p.channels + k] * a + BACK[k] * (1 - a));
      }
      write(file, cardOf({ w: p.w, h: p.h, rgb }));
      write(metaFile, `${JSON.stringify({ key, kind: "picture", asset: "picture.png" })}\n`);
      return { path: file, kind: "picture", asset: "picture.png", key, cached: false };
    } catch {
      // not a picture the studio can read: the art, or the placeholder
    }
  }
  const sourceId = game.sources[0];
  if (o.build === false || !sourceId) return have && o.build === false ? have : placeholder();
  let loaded: Loaded;
  try {
    loaded = await (deps.loadArt ?? realLoad)(sub(cfg, game), sourceId);
  } catch {
    return have && have.kind !== "placeholder" ? have : placeholder();
  }
  const pick = pickHero(loaded.assets, o.hero);
  if (!pick) return placeholder();
  const key = `${loaded.built.commit}|${pick.key}|${pick.kind}|1`;
  if (have && have.key === key && !o.force) return have;
  write(file, cardOf(assetPic(loaded.assets, pick.key)));
  write(metaFile, `${JSON.stringify({ key, kind: pick.kind, asset: pick.key })}\n`);
  return { path: file, kind: pick.kind, asset: pick.key, key, cached: false };
}

/** The config as this game's sources see it (its art only). */
function sub(cfg: HubConfig, game: Game): HubConfig {
  return { ...cfg, sources: cfg.sources.filter((s) => game.sources.includes(s.id)) };
}

// ---------- the hero picker's small thumbnails ----------

export interface AssetThumb {
  key: string;
  kind: "scene" | "animation";
  name: string;
  /** The small PNG's path. */
  path: string;
}

/** Small (128 px) pictures of a game's assets, for choosing a hero. Kept by the art's commit: the folder is cleared when it changes. */
export async function assetThumbs(cfg: HubConfig, game: Game, o: { limit?: number } = {}, deps: ThumbDeps = {}): Promise<AssetThumb[]> {
  const sourceId = game.sources[0];
  if (!sourceId) return [];
  let loaded: Loaded;
  try {
    loaded = await (deps.loadArt ?? realLoad)(sub(cfg, game), sourceId);
  } catch {
    return [];
  }
  const dir = path.join(thumbsDir(cfg), `${game.id}-assets`);
  const stamp = path.join(dir, "commit");
  let stampOk = false;
  try {
    stampOk = fs.readFileSync(stamp, "utf8") === loaded.built.commit;
  } catch {
    // none yet
  }
  if (!stampOk) {
    fs.rmSync(dir, { recursive: true, force: true });
    write(stamp, loaded.built.commit);
  }
  const out: AssetThumb[] = [];
  for (const it of loaded.assets.items) {
    if (it.kind === "header") continue;
    if (out.length >= (o.limit ?? 60)) break;
    const key = it.kind === "anim" ? it.anim.key : it.scene.key;
    const file = path.join(dir, `${key.replace(/[^\w.-]+/g, "_")}.png`);
    if (!fs.existsSync(file)) {
      try {
        write(file, cardOf(assetPic(loaded.assets, key), 128, 128));
      } catch {
        continue;
      }
    }
    out.push({ key, kind: it.kind === "scene" ? "scene" : "animation", name: it.kind === "anim" ? `${it.anim.groupName} · ${it.anim.name}` : it.scene.name, path: file });
  }
  return out;
}
