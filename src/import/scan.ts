// The built-in asset scanner: `ggd scan REPO` prints a valid glassgames/assets@1 manifest (docs/spec/assets-1.md) for
// the art files a game repo already has, so a game with no asset command of its own still fills the Assets tab.
//
//   images      PNG, JPEG, GIF (animated ones play), BMP, Aseprite       one sprite each; a sheet is cut into frames only when
//                                                                        its name says how (walk_32x32.png, run-strip8.png)
//   fonts       .spritefont (with the TTF it names) and .ttf              a sample line, drawn from the font's own outlines
//   audio       .wav                                                      its waveform; other formats get an icon and their size
//   models      glTF / GLB and OBJ                                        a 3/4-view thumbnail from a small software rasterizer;
//                                                                        FBX, DAE, BLEND, STL, PLY get a cube icon and their size
//   content     MonoGame Content.mgcb                                     read for the info record (its entries), the files come from the scan
//
// Build output and tool folders (bin, obj, node_modules, Library, .godot, dot folders…) are skipped. The scan is capped
// (files looked at, assets per kind, pixels in all) and says what it left out, in the manifest's name and on stderr.
// Files that haven't changed (same size and modification time) are read from a cache kept in the repo's .git folder.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { MANIFEST_FORMAT } from "../manifest.ts";
import { blank, decodeAseprite, decodeBmp, decodeGif, decodeJpeg, decodePng, fit, line, plot, pngSize, rect, text, textWidth, type Img, type RGB } from "./pix.ts";
import { parseGltf, parseObj, renderMesh, modelIcon } from "./model.ts";
import { drawLine, openFont, type Font } from "./ttf.ts";

/** Bump when what the scanner makes from a file changes: the cache and the hub's cached manifests are then not reused. */
export const SCANNER_REV = 2;

export const LIMITS = {
  /** Files looked at in all. */
  files: 30_000,
  /** Folder depth. */
  depth: 10,
  /** Assets per kind. */
  perKind: { image: 700, font: 120, audio: 300, model: 200, other: 0 } as Record<string, number>,
  /** The longest side of a picture in the manifest: bigger ones are scaled down to this. */
  side: 128,
  /** Frames in one animation. */
  frames: 96,
  /** The pixels of every frame together (the spec allows 64 MiB). */
  pixels: 32 << 20,
  /** The biggest file read for its picture. */
  fileBytes: 24 << 20,
};

export const SKIP_DIRS = new Set(["node_modules", "bin", "obj", "library", "temp", "logs", "dist", "build", "builds", "target", "packages", "pods", "deriveddata", "venv", "env", "__pycache__", "coverage", "out", "intermediate", "binaries", "saved", "usersettings", "memorycaptures", "x64", "x86", "debug", "release", "vendor", "site-packages", "bower_components", "gradle", "cmake-build-debug", "web-build"]);

const IMAGE = new Set(["png", "jpg", "jpeg", "gif", "bmp", "ase", "aseprite"]);
const FONT = new Set(["ttf", "otf", "spritefont"]);
const AUDIO = new Set(["wav", "ogg", "mp3", "flac", "m4a", "aif", "aiff", "opus", "wma"]);
const MODEL = new Set(["gltf", "glb", "obj", "fbx", "dae", "blend", "stl", "ply", "3ds"]);
export type Kind = "image" | "font" | "audio" | "model";
export const kindOf = (ext: string): Kind | undefined => (IMAGE.has(ext) ? "image" : FONT.has(ext) ? "font" : AUDIO.has(ext) ? "audio" : MODEL.has(ext) ? "model" : undefined);

export interface Entry {
  kind: Kind;
  rel: string;
  name: string;
  frames: Img[];
  secs: number;
  loop: boolean;
}

export interface ScanStats {
  files: number;
  images: number;
  sheets: number;
  animated: number;
  fonts: number;
  audio: number;
  models: number;
  /** Assets shown as an icon and their size because they couldn't be drawn. */
  listed: number;
  /** The MonoGame content pipeline's entries (Content.mgcb), when the repo has one. */
  mgcb: number;
  fromCache: number;
}

export interface ScanResult {
  manifest: Record<string, unknown>;
  stats: ScanStats;
  /** What was capped or left out, one sentence each. */
  notes: string[];
  entries: Entry[];
}

const clean = (s: string, max = 120): string => s.replace(/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/gu, " ").replace(/\s+/g, " ").trim().slice(0, max);
const slug = (s: string, max = 60): string => s.replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, max) || "x";
const safePath = (p: string): string | undefined => (/^[A-Za-z0-9_][A-Za-z0-9_./-]{0,199}$/.test(p) && !p.split("/").includes("..") ? p : undefined);
const SAGE: RGB = [143, 179, 166];
const INK: RGB = [215, 222, 230];

// ---------- walking the repo ----------

interface FoundFile {
  rel: string;
  abs: string;
  ext: string;
  size: number;
  mtime: number;
}

/** A folder's entries, sorted, but at most `max` of them read: a folder with millions of files can't stall the scan. */
export function readDirCapped(dir: string, max = 5000): fs.Dirent[] {
  const out: fs.Dirent[] = [];
  const d = fs.opendirSync(dir);
  try {
    for (let e = d.readSync(); e && out.length < max; e = d.readSync()) out.push(e);
  } finally {
    d.closeSync();
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

export function walk(root: string, notes: string[], deadline = Infinity): { files: FoundFile[]; seen: number } {
  const out: FoundFile[] = [];
  let seen = 0;
  let stopped = false;
  const go = (dir: string, depth: number) => {
    if (stopped || depth > LIMITS.depth) return;
    if (Date.now() > deadline) {
      if (!stopped) notes.push("stopped looking through folders: out of time");
      stopped = true;
      return;
    }
    let entries: fs.Dirent[];
    try {
      entries = readDirCapped(dir);
    } catch {
      return;
    }
    for (const e of entries) {
      if (stopped) return;
      if (e.name.startsWith(".")) continue;
      const abs = path.join(dir, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name.toLowerCase())) go(abs, depth + 1);
        continue;
      }
      if (!e.isFile()) continue;
      if (++seen > LIMITS.files) {
        stopped = true;
        notes.push(`stopped after ${LIMITS.files.toLocaleString("en-US")} files`);
        return;
      }
      const ext = path.extname(e.name).slice(1).toLowerCase();
      if (!kindOf(ext)) continue;
      try {
        const st = fs.statSync(abs);
        out.push({ rel: path.relative(root, abs).split(path.sep).join("/"), abs, ext, size: st.size, mtime: Math.round(st.mtimeMs) });
      } catch {
        // gone
      }
    }
  };
  go(root, 0);
  return { files: out, seen };
}

// ---------- sheets ----------

/** How a sprite sheet is cut, when its file name says so: `hero_32x32.png` (cells), `run-strip8.png` or `walk_8f.png` (a row of frames). */
export function sheetOf(name: string, w: number, h: number): { fw: number; fh: number; count: number } | undefined {
  const base = name.replace(/\.[^.]+$/, "");
  const cell = /(?:^|[^0-9])(\d{1,3})x(\d{1,3})(?:[^0-9]|$)/i.exec(base);
  if (cell) {
    const fw = Number(cell[1]);
    const fh = Number(cell[2]);
    if (fw >= 4 && fh >= 4 && w % fw === 0 && h % fh === 0 && (w / fw) * (h / fh) >= 2 && (w / fw) * (h / fh) <= 256 && (fw < w || fh < h)) return { fw, fh, count: (w / fw) * (h / fh) };
  }
  const strip = /strip[_-]?(\d{1,3})(?:[^0-9]|$)/i.exec(base) ?? /[_-](\d{1,3})[_-]?f(?:rames?)?(?:[^a-z0-9]|$)/i.exec(base) ?? /[_-](\d{1,3})frames?(?:[^a-z0-9]|$)/i.exec(base);
  if (strip) {
    const n = Number(strip[1]);
    if (n >= 2 && n <= 128 && w % n === 0 && w / n >= 4) return { fw: w / n, fh: h, count: n };
  }
  return undefined;
}

function slice(img: Img, s: { fw: number; fh: number; count: number }): Img[] {
  const out: Img[] = [];
  const cols = img.w / s.fw;
  for (let i = 0; i < s.count; i++) {
    const f = blank(s.fw, s.fh);
    const x0 = (i % cols) * s.fw;
    const y0 = Math.floor(i / cols) * s.fh;
    for (let y = 0; y < s.fh; y++) f.rgba.set(img.rgba.subarray(((y0 + y) * img.w + x0) * 4, ((y0 + y) * img.w + x0 + s.fw) * 4), y * s.fw * 4);
    out.push(f);
  }
  // A grid's empty last cells aren't frames.
  while (out.length > 1 && out[out.length - 1].rgba.every((v, i) => i % 4 !== 3 || v === 0)) out.pop();
  return out;
}

// ---------- icons and samples ----------

function badge(label: string, glyph: "audio" | "model" | "file", note: string): Img {
  const img = blank(112, 112);
  const c = SAGE;
  for (let t = 0; t < 2; t++) {
    for (let x = 6; x < 106; x++) (plot(img, x, 6 + t, c), plot(img, x, 105 - t, c));
    for (let y = 6; y < 106; y++) (plot(img, 6 + t, y, c), plot(img, 105 - t, y, c));
  }
  if (glyph === "audio") {
    rect(img, 30, 38, 12, 20, c);
    for (let i = 0; i < 16; i++) rect(img, 42 + i, 38 - i, 1, 20 + i * 2, c);
    for (const r of [14, 22]) for (let a = -0.9; a <= 0.9; a += 0.02) (plot(img, 60 + Math.cos(a) * r, 48 + Math.sin(a) * r, c), plot(img, 61 + Math.cos(a) * r, 48 + Math.sin(a) * r, c));
  } else if (glyph === "model") {
    const cube = modelIcon();
    for (let y = 0; y < 96; y++) for (let x = 0; x < 96; x++) if (cube.rgba[(y * 96 + x) * 4 + 3]) plot(img, x + 8 - 4, y - 14, c);
  }
  const l = label.slice(0, 5).toUpperCase();
  text(img, l, Math.round((112 - textWidth(l, 3)) / 2), 74, INK, 3);
  const n = note.slice(0, 14);
  text(img, n, Math.round((112 - textWidth(n, 1)) / 2), 98, c, 1);
  return img;
}

const kb = (n: number): string => (n < 1024 ? `${n} B` : n < 1 << 20 ? `${Math.round(n / 1024)} KB` : `${(n / (1 << 20)).toFixed(1)} MB`);

function waveform(samples: Float32Array, perCol: number, cols: number): Img {
  const H = 96;
  const img = blank(cols, H);
  const mid = H / 2;
  for (let x = 0; x < cols; x++) {
    let lo = 0;
    let hi = 0;
    for (let i = x * perCol; i < Math.min(samples.length, (x + 1) * perCol); i++) (lo = Math.min(lo, samples[i])), (hi = Math.max(hi, samples[i]));
    rect(img, x, Math.round(mid - hi * (mid - 3)), 1, Math.max(1, Math.round((hi - lo) * (mid - 3))), SAGE);
  }
  for (let x = 0; x < cols; x++) plot(img, x, mid, [90, 110, 104], 120);
  return img;
}

/** A WAV's first channel as floats, with its rate; undefined when it isn't a PCM or float WAV. */
export function readWav(b: Buffer): { samples: Float32Array; rate: number; channels: number } | undefined {
  if (b.length < 44 || b.toString("latin1", 0, 4) !== "RIFF" || b.toString("latin1", 8, 12) !== "WAVE") return undefined;
  let fmt: { tag: number; ch: number; rate: number; bits: number } | undefined;
  for (let at = 12; at + 8 <= b.length; ) {
    const id = b.toString("latin1", at, at + 4);
    const len = b.readUInt32LE(at + 4);
    if (id === "fmt ") {
      let tag = b.readUInt16LE(at + 8);
      if (tag === 0xfffe && len >= 26) tag = b.readUInt16LE(at + 8 + 24);
      fmt = { tag, ch: b.readUInt16LE(at + 10), rate: b.readUInt32LE(at + 12), bits: b.readUInt16LE(at + 22) };
    } else if (id === "data" && fmt) {
      const { tag, ch, bits } = fmt;
      const bytes = bits / 8;
      if (!ch || ![1, 2, 3, 4].includes(bytes) || (tag !== 1 && tag !== 3)) return undefined;
      const n = Math.floor(Math.min(len, b.length - at - 8) / (bytes * ch));
      const out = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        const o = at + 8 + i * bytes * ch;
        out[i] = tag === 3 ? (bytes === 4 ? b.readFloatLE(o) : 0) : bytes === 1 ? (b[o] - 128) / 128 : bytes === 2 ? b.readInt16LE(o) / 32768 : bytes === 3 ? b.readIntLE(o, 3) / 8388608 : b.readInt32LE(o) / 2147483648;
      }
      return { samples: out, rate: fmt.rate, channels: ch };
    }
    at += 8 + len + (len & 1);
  }
  return undefined;
}

// ---------- fonts ----------

const SAMPLE_1 = "The quick brown fox jumps over the lazy dog";
const SAMPLE_2 = "ABCDEFGHIJKLM 0123456789 !?&";

function fontSample(f: Font | undefined, label: string, size: number): Img {
  if (f) {
    const a = drawLine(f, SAMPLE_1, Math.min(26, Math.max(16, size)), INK, 440);
    const b = drawLine(f, SAMPLE_2, Math.min(22, Math.max(14, size - 4)), SAGE, 440);
    const img = blank(Math.max(a.w, b.w), a.h + b.h);
    for (const [src, y] of [[a, 0], [b, a.h]] as const) for (let yy = 0; yy < src.h; yy++) img.rgba.set(src.rgba.subarray(yy * src.w * 4, (yy + 1) * src.w * 4), ((y + yy) * img.w) * 4);
    return img;
  }
  const img = blank(Math.max(240, textWidth(label, 3) + 20), 64);
  text(img, label, 10, 10, INK, 3);
  text(img, "NO SAMPLE: FONT FILE NOT READ", 10, 46, SAGE, 1);
  return img;
}

const SYSTEM_FONT_DIRS = ["/System/Library/Fonts", "/System/Library/Fonts/Supplemental", "/Library/Fonts", path.join(os.homedir(), "Library/Fonts"), "/usr/share/fonts", "/usr/share/fonts/truetype", "/usr/local/share/fonts", "C:\\Windows\\Fonts"];

function findSystemFont(name: string): string | undefined {
  const wants = [name, `${name}.ttf`, `${name.replace(/\s+/g, "")}.ttf`, `${name.replace(/\s+/g, "")}.ttc`].map((n) => n.toLowerCase());
  for (const d of SYSTEM_FONT_DIRS) {
    try {
      for (const f of fs.readdirSync(d)) if (wants.includes(f.toLowerCase())) return path.join(d, f);
    } catch {
      // no such folder
    }
  }
  return undefined;
}

/** The text of the first `<name>…</name>` in an XML document, found with plain searches (a pattern with `\s*` around a lazy group is slow on long runs of spaces). */
export function tagText(xml: string, name: string): string | undefined {
  const low = xml.slice(0, 200_000).toLowerCase();
  const open = low.indexOf(`<${name.toLowerCase()}>`);
  if (open < 0) return undefined;
  const from = open + name.length + 2;
  const close = low.indexOf(`</${name.toLowerCase()}>`, from);
  return close < 0 ? undefined : xml.slice(from, close).trim();
}

export function parseSpriteFont(xml: string): { fontName: string; size: number; style: string } | undefined {
  const get = (t: string) => tagText(xml, t);
  const fontName = get("FontName");
  if (!fontName) return undefined;
  return { fontName: clean(fontName, 80), size: Number(get("Size")) || 12, style: clean(get("Style") ?? "Regular", 30) };
}

/** The entries of a MonoGame Content.mgcb: the file each `#begin` names, with its importer and processor. */
export function parseMgcb(text: string): { file: string; importer?: string; processor?: string }[] {
  const out: { file: string; importer?: string; processor?: string }[] = [];
  let cur: { file: string; importer?: string; processor?: string } | undefined;
  for (const l of text.slice(0, 2_000_000).split(/\r?\n/, 20_000)) {
    const b = l.startsWith("#begin") ? l.slice(6).trim() : "";
    if (b) out.push((cur = { file: b.slice(0, 300) }));
    else if (cur && l.startsWith("/importer:")) cur.importer = l.slice(10).trim();
    else if (cur && l.startsWith("/processor:")) cur.processor = l.slice(11).trim();
  }
  return out;
}

// ---------- reading one file into an entry ----------

type CachedFrame = { w: number; h: number; z: string };
interface CacheEntry {
  sig: string;
  kind: Kind;
  name: string;
  secs: number;
  loop: boolean;
  frames: CachedFrame[];
  stat: "image" | "sheet" | "animated" | "font" | "audio" | "model" | "listed";
}

const zip = (img: Img): CachedFrame => ({ w: img.w, h: img.h, z: zlib.deflateSync(img.rgba, { level: 1 }).toString("base64") });
const unzip = (c: CachedFrame): Img => ({ w: c.w, h: c.h, rgba: new Uint8Array(zlib.inflateSync(Buffer.from(c.z, "base64"))) });

const dims = (img: Img): string => `${img.w}x${img.h}`;

function scaled(frames: Img[]): Img[] {
  return frames.map((f) => fit(f, LIMITS.side));
}

function readEntry(f: FoundFile, ctx: { fonts: Map<string, FoundFile>; root: string }): { entry: Omit<Entry, "rel">; stat: CacheEntry["stat"] } {
  const base = path.basename(f.rel);
  const bytes = (): Buffer => {
    if (f.size > LIMITS.fileBytes) throw new Error("file too big to read");
    return fs.readFileSync(f.abs);
  };
  const listed = (kind: Kind, glyph: "audio" | "model" | "file", why: string) => ({ entry: { kind, name: clean(`${base} · ${kb(f.size)}${why ? ` · ${why}` : ""}`), frames: [badge(f.ext, glyph, kb(f.size))], secs: 0.1, loop: true }, stat: "listed" as const });
  if (f.ext === "png" || f.ext === "jpg" || f.ext === "jpeg" || f.ext === "gif" || f.ext === "bmp" || f.ext === "ase" || f.ext === "aseprite") {
    try {
      if (f.ext === "gif") {
        const g = decodeGif(bytes());
        if (g.frames.length > 1) return { entry: { kind: "image", name: clean(`${base} · ${g.frames.length} frames`), frames: scaled(g.frames.slice(0, LIMITS.frames)), secs: Math.max(0.02, g.delays.reduce((a, b) => a + b, 0) / g.delays.length), loop: true }, stat: "animated" };
        return { entry: { kind: "image", name: clean(`${base} · ${dims(g.frames[0])}`), frames: scaled(g.frames), secs: 0.1, loop: true }, stat: "image" };
      }
      if (f.ext === "ase" || f.ext === "aseprite") {
        const a = decodeAseprite(bytes());
        const many = a.frames.length > 1;
        return { entry: { kind: "image", name: clean(`${base} · ${many ? `${a.frames.length} frames · ` : ""}${dims(a.frames[0])}`), frames: scaled(a.frames.slice(0, LIMITS.frames)), secs: Math.max(0.02, a.delays.reduce((x, y) => x + y, 0) / a.delays.length), loop: true }, stat: many ? "animated" : "image" };
      }
      const img = f.ext === "png" ? decodePng(bytes()) : f.ext === "bmp" ? decodeBmp(bytes()) : decodeJpeg(bytes());
      const cut = sheetOf(base, img.w, img.h);
      if (cut) {
        const frames = slice(img, cut);
        if (frames.length > 1) return { entry: { kind: "image", name: clean(`${base} · ${frames.length} frames of ${cut.fw}x${cut.fh}`), frames: scaled(frames.slice(0, LIMITS.frames)), secs: 0.1, loop: true }, stat: "sheet" };
      }
      return { entry: { kind: "image", name: clean(`${base} · ${dims(img)}${Math.max(img.w, img.h) > LIMITS.side ? ", scaled down" : ""}`), frames: scaled([img]), secs: 0.1, loop: true }, stat: "image" };
    } catch (e) {
      const size = f.ext === "png" ? pngSize(fs.readFileSync(f.abs).subarray(0, 32)) : undefined;
      return listed("image", "file", size ? `${size.w}x${size.h}` : (e as Error).message.slice(0, 30));
    }
  }
  if (f.ext === "spritefont") {
    let sf: ReturnType<typeof parseSpriteFont>;
    try {
      sf = parseSpriteFont(fs.readFileSync(f.abs, "utf8"));
    } catch {
      sf = undefined;
    }
    if (!sf) return listed("font", "file", "no FontName");
    let font: Font | undefined;
    const names = [sf.fontName, `${sf.fontName}.ttf`, `${sf.fontName}.otf`];
    const dir = path.posix.dirname(f.rel);
    const own = names.map((n) => path.posix.join(dir, n).toLowerCase()).map((r) => [...ctx.fonts.values()].find((x) => x.rel.toLowerCase() === r)).find(Boolean) ?? names.map((n) => ctx.fonts.get(path.basename(n).toLowerCase())).find(Boolean);
    const path2 = own?.abs ?? findSystemFont(sf.fontName);
    try {
      if (path2) font = openFont(fs.readFileSync(path2));
    } catch {
      font = undefined;
    }
    return { entry: { kind: "font", name: clean(`${base} · ${sf.fontName} ${sf.size}${sf.style !== "Regular" ? ` ${sf.style}` : ""}${font ? "" : " (not found)"}`), frames: [fontSample(font, sf.fontName, sf.size)], secs: 0.1, loop: true }, stat: "font" };
  }
  if (f.ext === "ttf" || f.ext === "otf") {
    try {
      const font = openFont(bytes());
      return { entry: { kind: "font", name: clean(`${base} · ${font.name ?? "font"}`), frames: [fontSample(font, base, 22)], secs: 0.1, loop: true }, stat: "font" };
    } catch (e) {
      return listed("font", "file", (e as Error).message.slice(0, 30));
    }
  }
  if (AUDIO.has(f.ext)) {
    if (f.ext === "wav" && f.size <= 48 << 20) {
      try {
        const w = readWav(fs.readFileSync(f.abs));
        if (w && w.samples.length) {
          const cols = 480;
          const secs = w.samples.length / w.rate;
          return { entry: { kind: "audio", name: clean(`${base} · ${secs < 10 ? secs.toFixed(2) : secs.toFixed(1)} s · ${w.channels === 1 ? "mono" : `${w.channels} ch`}`), frames: [waveform(w.samples, Math.max(1, Math.ceil(w.samples.length / cols)), cols)], secs: 0.1, loop: true }, stat: "audio" };
        }
      } catch {
        // falls through to the icon
      }
    }
    return { ...listed("audio", "audio", ""), stat: "audio" };
  }
  // models
  if (f.ext === "gltf" || f.ext === "glb" || f.ext === "obj") {
    try {
      if (f.size > LIMITS.fileBytes) throw new Error("file too big to read");
      const raw = fs.readFileSync(f.abs);
      const mesh = f.ext === "obj" ? parseObj(raw.toString("utf8")) : parseGltf(f.abs, raw, { root: ctx.root, maxBytes: LIMITS.fileBytes });
      const img = renderMesh(mesh, 128);
      if (img) return { entry: { kind: "model", name: clean(`${base} · ${mesh.colors.length.toLocaleString("en-US")} triangles`), frames: [img], secs: 0.1, loop: true }, stat: "model" };
    } catch {
      // falls through to the icon
    }
  }
  return { ...listed("model", "model", ""), stat: "model" };
}

// ---------- the manifest ----------

interface Palette {
  rgb: [number, number, number][];
}

/** Median cut over a histogram of 5-bit colors: at most 255 colors that stand for what the frames use. */
export function makePalette(hist: Map<number, { n: number; r: number; g: number; b: number }>): Palette {
  type Box = { keys: number[]; n: number };
  const cols = (k: number) => hist.get(k)!;
  let boxes: Box[] = [{ keys: [...hist.keys()], n: [...hist.values()].reduce((a, c) => a + c.n, 0) }];
  const mean = (k: number, ch: "r" | "g" | "b") => cols(k)[ch] / cols(k).n;
  while (boxes.length < 255) {
    // Split the box with the most pixels (that can still be split) along its widest channel at the weighted median.
    boxes.sort((a, b) => b.n - a.n);
    const i = boxes.findIndex((b) => b.keys.length > 1);
    if (i < 0) break;
    const box = boxes.splice(i, 1)[0];
    const range = (ch: "r" | "g" | "b") => Math.max(...box.keys.map((k) => mean(k, ch))) - Math.min(...box.keys.map((k) => mean(k, ch)));
    const ch = (["r", "g", "b"] as const).reduce((best, c) => (range(c) > range(best) ? c : best), "r");
    box.keys.sort((a, b) => mean(a, ch) - mean(b, ch));
    let acc = 0;
    let cut = 1;
    for (let j = 0; j < box.keys.length - 1; j++) {
      acc += cols(box.keys[j]).n;
      cut = j + 1;
      if (acc >= box.n / 2) break;
    }
    const left = box.keys.slice(0, cut);
    const right = box.keys.slice(cut);
    const sum = (ks: number[]) => ks.reduce((a, k) => a + cols(k).n, 0);
    boxes.push({ keys: left, n: sum(left) }, { keys: right, n: sum(right) });
  }
  const rgb = boxes.map((b) => {
    let n = 0, r = 0, g = 0, bl = 0;
    for (const k of b.keys) (n += cols(k).n), (r += cols(k).r), (g += cols(k).g), (bl += cols(k).b);
    return [Math.round(r / n), Math.round(g / n), Math.round(bl / n)] as [number, number, number];
  });
  return { rgb: rgb.length ? rgb : [[0, 0, 0]] };
}

const key15 = (r: number, g: number, b: number): number => ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);

export function buildManifest(name: string, entries: Entry[], notes: string[]): Record<string, unknown> {
  // One palette for the whole manifest, from every opaque pixel.
  const hist = new Map<number, { n: number; r: number; g: number; b: number }>();
  for (const e of entries)
    for (const f of e.frames)
      for (let i = 0; i < f.w * f.h; i++) {
        const o = i * 4;
        if (f.rgba[o + 3] < 128) continue;
        const k = key15(f.rgba[o], f.rgba[o + 1], f.rgba[o + 2]);
        const h = hist.get(k);
        if (h) (h.n++, (h.r += f.rgba[o]), (h.g += f.rgba[o + 1]), (h.b += f.rgba[o + 2]));
        else hist.set(k, { n: 1, r: f.rgba[o], g: f.rgba[o + 1], b: f.rgba[o + 2] });
      }
  const pal = makePalette(hist).rgb;
  const nearest = new Map<number, number>();
  const indexOf = (r: number, g: number, b: number): number => {
    const k = key15(r, g, b);
    const hit = nearest.get(k);
    if (hit !== undefined) return hit;
    // The colour at the middle of the 5-bit bucket.
    const cr = (r & 0xf8) | 4, cg = (g & 0xf8) | 4, cb = (b & 0xf8) | 4;
    let best = 0;
    let bd = Infinity;
    for (let i = 0; i < pal.length; i++) {
      const d = (pal[i][0] - cr) ** 2 + (pal[i][1] - cg) ** 2 + (pal[i][2] - cb) ** 2;
      if (d < bd) (bd = d), (best = i);
    }
    nearest.set(k, best);
    return best;
  };
  const pack = (f: Img): string => {
    const px = new Uint8Array(f.w * f.h);
    for (let i = 0; i < px.length; i++) {
      const o = i * 4;
      px[i] = f.rgba[o + 3] < 128 ? 255 : indexOf(f.rgba[o], f.rgba[o + 1], f.rgba[o + 2]);
    }
    return zlib.deflateRawSync(px).toString("base64");
  };

  // Groups: a kind and a folder. Folders are merged upward until the groups fit the format's 64.
  const KIND_NAME: Record<Kind, string> = { image: "Images", font: "Fonts", audio: "Audio", model: "Models" };
  const order: Kind[] = ["image", "model", "font", "audio"];
  const folder = (e: Entry, depth: number) => path.posix.dirname(e.rel).split("/").filter((x) => x !== ".").slice(0, depth).join("/");
  let depth = 4;
  const groupsAt = (d: number) => {
    const m = new Map<string, Entry[]>();
    for (const e of entries) {
      const k = `${e.kind}|${folder(e, d)}`;
      m.set(k, [...(m.get(k) ?? []), e]);
    }
    // 512 animations at most in a group.
    const out: [string, Entry[]][] = [];
    for (const [k, list] of m) for (let i = 0; i < list.length; i += 512) out.push([i ? `${k}|${i / 512 + 1}` : k, list.slice(i, i + 512)]);
    return out;
  };
  let groups = groupsAt(depth);
  while (groups.length > 64 && depth > 0) groups = groupsAt(--depth);
  if (groups.length > 64) {
    notes.push(`kept ${groups.slice(0, 64).reduce((a, [, l]) => a + l.length, 0)} of ${entries.length} assets (the format holds 64 groups)`);
    groups = groups.slice(0, 64);
  }
  groups.sort(([a], [b]) => order.indexOf(a.split("|")[0] as Kind) - order.indexOf(b.split("|")[0] as Kind) || a.localeCompare(b));
  const used = new Set<string>();
  const outGroups = groups.map(([k, list]) => {
    const [kind, dir, part] = k.split("|");
    let id = slug(`${kind}-${dir || "top"}${part ? `-${part}` : ""}`, 60);
    for (let n = 2; used.has(id); n++) id = `${id.slice(0, 56)}-${n}`;
    used.add(id);
    const ids = new Set<string>();
    return {
      id,
      name: clean(`${KIND_NAME[kind as Kind]}${dir ? ` · ${dir}` : ""}${part ? ` (${part})` : ""}`),
      variants: ["default"],
      anims: list.map((e) => {
        let aid = slug(path.posix.basename(e.rel), 60);
        for (let n = 2; ids.has(aid); n++) aid = `${aid.slice(0, 56)}-${n}`;
        ids.add(aid);
        return {
          id: aid,
          name: e.name,
          secs: Math.min(60, Math.max(0.001, e.secs)),
          loop: e.loop,
          frames: [e.frames.map((f) => ({ w: f.w, h: f.h, ax: Math.floor(f.w / 2), ay: f.h - 1, px: pack(f) }))],
        };
      }),
    };
  });
  const title = notes.length ? `${name} (scanned: ${notes.join("; ")})` : name;
  return { format: MANIFEST_FORMAT, name: clean(title), clear: 255, palette: pal.map(([r, g, b]) => `#${[r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("")}`), groups: outGroups, scenes: [] };
}

// ---------- the scan ----------

export interface ScanOptions {
  /** A picture to put first, as a "Screenshots" asset (the importer's capture or the picture it found). */
  shot?: string;
  /** Skip the on-disk cache. */
  noCache?: boolean;
  /** How long the scan may take in all (ms); what isn't read by then is left out and said so. */
  budgetMs?: number;
}

export function scanRepo(root: string, opts: ScanOptions = {}): ScanResult {
  const notes: string[] = [];
  const deadline = Date.now() + (opts.budgetMs ?? 40_000);
  const { files, seen } = walk(root, notes, deadline);
  const stats: ScanStats = { files: seen, images: 0, sheets: 0, animated: 0, fonts: 0, audio: 0, models: 0, listed: 0, mgcb: 0, fromCache: 0 };

  // The font files, by file name, so a .spritefont finds the TTF it names; those TTFs are shown with their spritefont.
  const fonts = new Map<string, FoundFile>();
  for (const f of files) if (f.ext === "ttf" || f.ext === "otf") fonts.set(path.basename(f.rel).toLowerCase(), f);
  const covered = new Set<string>();
  for (const f of files) {
    if (f.ext !== "spritefont") continue;
    try {
      const sf = parseSpriteFont(fs.readFileSync(f.abs, "utf8"));
      if (!sf) continue;
      const hit = [sf.fontName, `${sf.fontName}.ttf`, `${sf.fontName}.otf`].map((n) => fonts.get(path.basename(n).toLowerCase())).find(Boolean);
      if (hit) covered.add(hit.rel);
    } catch {
      // unreadable: listed on its own
    }
  }
  // Content.mgcb isn't one of the kinds above: it is looked for on its own.
  const mgcb = findFiles(root, "content.mgcb");
  stats.mgcb = 0;
  for (const m of mgcb) {
    try {
      stats.mgcb += parseMgcb(fs.readFileSync(m, "utf8")).length;
    } catch {
      // unreadable
    }
  }

  const gitDir = path.join(root, ".git");
  const cachePath = !opts.noCache && fs.lstatSync(gitDir, { throwIfNoEntry: false })?.isDirectory() && !fs.lstatSync(path.join(gitDir, "ggd-scan-cache.json"), { throwIfNoEntry: false })?.isSymbolicLink() ? path.join(gitDir, "ggd-scan-cache.json") : undefined;
  let cache: { rev: number; files: Record<string, CacheEntry> } = { rev: SCANNER_REV, files: {} };
  try {
    if (cachePath) {
      if (fs.statSync(cachePath).size < 64 << 20) {
        const c = JSON.parse(fs.readFileSync(cachePath, "utf8")) as typeof cache;
        if (c && c.rev === SCANNER_REV && c.files && typeof c.files === "object" && !Array.isArray(c.files)) cache = c;
      }
    }
  } catch {
    // no cache yet
  }
  const nextCache: typeof cache = { rev: SCANNER_REV, files: Object.create(null) };

  const counts: Record<string, number> = { image: 0, font: 0, audio: 0, model: 0 };
  const over: Record<string, number> = { image: 0, font: 0, audio: 0, model: 0 };
  const entries: Entry[] = [];
  let pixels = 0;
  let pixelsCut = 0;
  const ctx = { fonts, root };
  let timedOut = 0;
  for (const f of files) {
    if (covered.has(f.rel)) continue;
    if (Date.now() > deadline) {
      timedOut++;
      continue;
    }
    const kind = kindOf(f.ext)!;
    if (counts[kind] >= LIMITS.perKind[kind]) {
      over[kind]++;
      continue;
    }
    const sig = `${f.size}:${f.mtime}`;
    // A cache entry that isn't what the scanner wrote (a damaged or planted file) is ignored.
    let hit: CacheEntry | undefined = Object.hasOwn(cache.files, f.rel) ? cache.files[f.rel] : undefined;
    let entry: Omit<Entry, "rel"> | undefined;
    let stat: CacheEntry["stat"] = "image";
    if (hit && hit.sig === sig && hit.kind === kind && Array.isArray(hit.frames) && typeof hit.name === "string") {
      try {
        entry = { kind, name: clean(hit.name), frames: hit.frames.map(unzip), secs: Number(hit.secs) || 0.1, loop: hit.loop !== false };
        if (!entry.frames.length || entry.frames.some((fr) => !(fr.w > 0 && fr.h > 0 && fr.rgba.length === fr.w * fr.h * 4))) throw new Error("bad entry");
        stat = hit.stat;
        stats.fromCache++;
      } catch {
        entry = undefined;
        hit = undefined;
      }
    } else hit = undefined;
    if (!entry) {
      ({ entry, stat } = readEntry(f, ctx));
      // A spritefont's picture depends on another file (its TTF), so it is drawn again each time (cheap).
      if (stat !== "font" || f.ext !== "spritefont") nextCache.files[f.rel] = { sig, kind: entry.kind, name: entry.name, secs: entry.secs, loop: entry.loop, frames: entry.frames.map(zip), stat };
    }
    if (hit && hit.sig === sig && hit.kind === kind) nextCache.files[f.rel] = hit;
    const px = entry.frames.reduce((a, fr) => a + fr.w * fr.h, 0);
    if (pixels + px > LIMITS.pixels) {
      pixelsCut++;
      continue;
    }
    pixels += px;
    counts[kind]++;
    entries.push({ ...entry, rel: f.rel });
    if (stat === "image") stats.images++;
    else if (stat === "sheet") (stats.images++, stats.sheets++);
    else if (stat === "animated") (stats.images++, stats.animated++);
    else if (stat === "font") stats.fonts++;
    else if (stat === "audio") stats.audio++;
    else if (stat === "model") stats.models++;
    if (stat === "listed") {
      stats.listed++;
      if (kind === "model") stats.models++;
      else if (kind === "image") stats.images++;
      else if (kind === "font") stats.fonts++;
      else stats.audio++;
    }
  }
  if (timedOut) notes.push(`${timedOut} files not read: out of time`);
  for (const k of ["image", "font", "audio", "model"] as const) if (over[k]) notes.push(`${over[k]} more ${k === "audio" ? "audio files" : k === "model" ? "models" : `${k}s`} not shown (cap ${LIMITS.perKind[k]})`);
  if (pixelsCut) notes.push(`${pixelsCut} more assets not shown (picture budget)`);

  if (opts.shot) {
    try {
      const img = fit(decodePng(fs.readFileSync(opts.shot)), 160);
      entries.unshift({ kind: "image", rel: "screenshot.png", name: clean(`screenshot.png · ${img.w}x${img.h}`), frames: [img], secs: 0.1, loop: true });
    } catch {
      // not a readable picture: left out
    }
  }

  if (cachePath && !opts.noCache) {
    try {
      const text2 = JSON.stringify(nextCache);
      if (text2.length < 48 << 20) {
        // A new file renamed into place, so a reader never sees half of it.
        const tmp = `${cachePath}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, text2, { mode: 0o600 });
        fs.renameSync(tmp, cachePath);
      }
    } catch {
      // a read-only repo: no cache
    }
  }
  const manifest = buildManifest(path.basename(root), entries, notes);
  return { manifest, stats, notes, entries };
}

/** Files with this lower-case name under root, by the same walk rules as the scan (a few levels, no build output). */
function findFiles(root: string, lower: string): string[] {
  const out: string[] = [];
  const go = (dir: string, depth: number) => {
    if (depth > 6 || out.length > 20) return;
    let list: fs.Dirent[];
    try {
      list = readDirCapped(dir);
    } catch {
      return;
    }
    for (const e of list) {
      if (e.name.startsWith(".") || e.isSymbolicLink()) continue;
      if (e.isDirectory() && !SKIP_DIRS.has(e.name.toLowerCase())) go(path.join(dir, e.name), depth + 1);
      else if (e.isFile() && e.name.toLowerCase() === lower) out.push(path.join(dir, e.name));
    }
  };
  go(root, 0);
  return out;
}

/** `ggd scan REPO [--shot FILE] [--no-cache] [--stats]`: the manifest on stdout (or, with --stats, what was found, as JSON). */
export function scanCommand(pos: string[], opt: Record<string, string | true>, say: (s: string) => void, warn: (s: string) => void = () => undefined): number {
  const repo = pos[0];
  if (!repo) throw new Error("ggd scan REPO [--shot FILE] [--no-cache] [--stats]");
  const root = path.resolve(repo);
  if (!fs.statSync(root, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`${root} isn't a folder`);
  const r = scanRepo(root, { ...(typeof opt.shot === "string" ? { shot: opt.shot } : {}), noCache: opt["no-cache"] === true });
  for (const n of r.notes) warn(`ggd scan: ${n}`);
  say(opt.stats === true ? JSON.stringify({ stats: r.stats, notes: r.notes, assets: r.entries.length }) : JSON.stringify(r.manifest));
  return 0;
}

/** The command a source runs to scan a repo, for the running ggd (the shape containerCommand in host_core.ts knows). */
export const scanArgs = (extra: string[] = []): string[] => ["scan", "{repo}", "--rev", String(SCANNER_REV), ...extra];

