// Draws a line of text in a TrueType font (the .ttf of a game's fonts, or an .otf with TrueType outlines) so the
// scanner can show a font as a sample. It reads the glyph outlines directly: cmap (format 4 and 12), loca, glyf (simple
// and composite glyphs), hmtx. CFF outlines (most .otf) aren't read: the caller shows a plain label for those.
import { blank, plot, type Img, type RGB } from "./pix.ts";

interface Pt {
  x: number;
  y: number;
  on: boolean;
}

export interface Font {
  upm: number;
  glyphCount: number;
  glyphOf: (cp: number) => number;
  advance: (g: number) => number;
  outline: (g: number, depth?: number) => Pt[][];
  /** The family name in the font's own name table, when it has one. */
  name?: string;
  ascent: number;
  descent: number;
}

export function openFont(b: Buffer): Font {
  if (b.length < 12) throw new Error("not a font");
  let base = 0;
  if (b.toString("latin1", 0, 4) === "ttcf") base = b.readUInt32BE(12);
  const tag = b.readUInt32BE(base);
  if (tag === 0x4f54544f) throw new Error("CFF outlines (OpenType)");
  if (tag !== 0x00010000 && tag !== 0x74727565) throw new Error("not a TrueType font");
  const n = b.readUInt16BE(base + 4);
  const tables = new Map<string, { off: number; len: number }>();
  for (let i = 0; i < n; i++) {
    const o = base + 12 + i * 16;
    tables.set(b.toString("latin1", o, o + 4), { off: b.readUInt32BE(o + 8), len: b.readUInt32BE(o + 12) });
  }
  const need = (t: string) => {
    const x = tables.get(t);
    if (!x || x.off + x.len > b.length) throw new Error(`font has no ${t} table`);
    return x.off;
  };
  const head = need("head");
  const upm = b.readUInt16BE(head + 18) || 1000;
  const locFormat = b.readInt16BE(head + 50);
  const maxp = need("maxp");
  const glyphCount = b.readUInt16BE(maxp + 4);
  const hhea = need("hhea");
  const ascent = b.readInt16BE(hhea + 4);
  const descent = b.readInt16BE(hhea + 6);
  const nHM = b.readUInt16BE(hhea + 34);
  const hmtx = need("hmtx");
  const loca = need("loca");
  const glyf = need("glyf");
  const cmap = need("cmap");

  // cmap: the best Unicode subtable.
  let fmt4: number | undefined;
  let fmt12: number | undefined;
  const nSub = b.readUInt16BE(cmap + 2);
  for (let i = 0; i < nSub; i++) {
    const plat = b.readUInt16BE(cmap + 4 + i * 8);
    const enc = b.readUInt16BE(cmap + 6 + i * 8);
    const off = cmap + b.readUInt32BE(cmap + 8 + i * 8);
    const fmt = b.readUInt16BE(off);
    if (fmt === 4 && (plat === 0 || (plat === 3 && (enc === 1 || enc === 0)))) fmt4 ??= off;
    if (fmt === 12 && (plat === 0 || (plat === 3 && enc === 10))) fmt12 ??= off;
  }
  const glyphOf = (cp: number): number => {
    if (fmt12 !== undefined) {
      const groups = b.readUInt32BE(fmt12 + 12);
      for (let g = 0; g < Math.min(groups, 20000); g++) {
        const o = fmt12 + 16 + g * 12;
        const s = b.readUInt32BE(o);
        const e = b.readUInt32BE(o + 4);
        if (cp >= s && cp <= e) return b.readUInt32BE(o + 8) + (cp - s);
      }
      return 0;
    }
    if (fmt4 === undefined) return 0;
    const segX2 = b.readUInt16BE(fmt4 + 6);
    const ends = fmt4 + 14;
    const starts = ends + segX2 + 2;
    const deltas = starts + segX2;
    const ranges = deltas + segX2;
    for (let s = 0; s < segX2; s += 2) {
      if (cp > b.readUInt16BE(ends + s)) continue;
      const start = b.readUInt16BE(starts + s);
      if (cp < start) return 0;
      const delta = b.readInt16BE(deltas + s);
      const ro = b.readUInt16BE(ranges + s);
      if (ro === 0) return (cp + delta) & 0xffff;
      const g = b.readUInt16BE(ranges + s + ro + (cp - start) * 2);
      return g === 0 ? 0 : (g + delta) & 0xffff;
    }
    return 0;
  };
  const advance = (g: number): number => b.readUInt16BE(hmtx + Math.min(g, nHM - 1) * 4);
  const locOf = (g: number): [number, number] => (locFormat === 0 ? [b.readUInt16BE(loca + g * 2) * 2, b.readUInt16BE(loca + g * 2 + 2) * 2] : [b.readUInt32BE(loca + g * 4), b.readUInt32BE(loca + g * 4 + 4)]);

  // A composite glyph can name other composites: all the parts one glyph pulls in together are counted.
  let parts = 0;
  const outline = (g: number, depth = 0): Pt[][] => {
    if (depth === 0) parts = 0;
    if (g < 0 || g >= glyphCount || depth > 4) return [];
    const [s, e] = locOf(g);
    if (e <= s) return [];
    const o = glyf + s;
    const nc = b.readInt16BE(o);
    if (nc >= 0) {
      let p = o + 10;
      const ends: number[] = [];
      for (let i = 0; i < nc; i++, p += 2) ends.push(b.readUInt16BE(p));
      const total = nc ? ends[nc - 1] + 1 : 0;
      p += 2 + b.readUInt16BE(p);
      const flags: number[] = [];
      while (flags.length < total) {
        const f = b[p++];
        flags.push(f);
        if (f & 8) for (let r = b[p++]; r > 0 && flags.length < total; r--) flags.push(f);
      }
      const xs: number[] = [];
      const ys: number[] = [];
      let v = 0;
      for (let i = 0; i < total; i++) {
        const f = flags[i];
        if (f & 2) v += f & 16 ? b[p++] : -b[p++];
        else if (!(f & 16)) (v += b.readInt16BE(p)), (p += 2);
        xs.push(v);
      }
      v = 0;
      for (let i = 0; i < total; i++) {
        const f = flags[i];
        if (f & 4) v += f & 32 ? b[p++] : -b[p++];
        else if (!(f & 32)) (v += b.readInt16BE(p)), (p += 2);
        ys.push(v);
      }
      const out: Pt[][] = [];
      let from = 0;
      for (const end of ends) {
        const c: Pt[] = [];
        for (let i = from; i <= end; i++) c.push({ x: xs[i], y: ys[i], on: (flags[i] & 1) === 1 });
        if (c.length) out.push(c);
        from = end + 1;
      }
      return out;
    }
    // A composite glyph: parts placed by an offset and an optional scale.
    const out: Pt[][] = [];
    let p = o + 10;
    for (let guard = 0; guard < 32 && ++parts <= 200; guard++) {
      const flags = b.readUInt16BE(p);
      const gi = b.readUInt16BE(p + 2);
      p += 4;
      let dx = 0;
      let dy = 0;
      if (flags & 1) (dx = b.readInt16BE(p)), (dy = b.readInt16BE(p + 2)), (p += 4);
      else (dx = b.readInt8(p)), (dy = b.readInt8(p + 1)), (p += 2);
      if (!(flags & 2)) dx = dy = 0; // point matching isn't supported: placed at the origin
      let [a, bb, c, d] = [1, 0, 0, 1];
      if (flags & 8) (a = d = b.readInt16BE(p) / 16384), (p += 2);
      else if (flags & 0x40) (a = b.readInt16BE(p) / 16384), (d = b.readInt16BE(p + 2) / 16384), (p += 4);
      else if (flags & 0x80) ((a = b.readInt16BE(p) / 16384), (bb = b.readInt16BE(p + 2) / 16384), (c = b.readInt16BE(p + 4) / 16384), (d = b.readInt16BE(p + 6) / 16384), (p += 8));
      for (const cont of outline(gi, depth + 1)) out.push(cont.map((q) => ({ x: a * q.x + c * q.y + dx, y: bb * q.x + d * q.y + dy, on: q.on })));
      if (!(flags & 0x20)) break;
    }
    return out;
  };

  // The family name (name id 1), from a Windows or Mac Roman record.
  let name: string | undefined;
  try {
    const nm = tables.get("name");
    if (nm) {
      const count = b.readUInt16BE(nm.off + 2);
      const str = nm.off + b.readUInt16BE(nm.off + 4);
      for (let i = 0; i < count && !name; i++) {
        const r = nm.off + 6 + i * 12;
        if (b.readUInt16BE(r + 6) !== 1) continue;
        const len = b.readUInt16BE(r + 8);
        const off = str + b.readUInt16BE(r + 10);
        name = b.readUInt16BE(r) === 3 ? Buffer.from(b.subarray(off, off + len)).swap16().toString("utf16le") : b.toString("latin1", off, off + len);
      }
    }
  } catch {
    // no readable name
  }
  return { upm, glyphCount, glyphOf, advance, outline, ascent, descent, ...(name ? { name } : {}) };
}

/** A contour's points as straight edges (quadratic curves cut into short lines). */
function flatten(contour: Pt[]): [number, number][] {
  const pts: [number, number][] = [];
  const n = contour.length;
  if (n < 2) return pts;
  // Start on an on-curve point; between two off-curve points there is an implied on-curve one.
  const full: Pt[] = [];
  for (let i = 0; i < n; i++) {
    const a = contour[i];
    const nx = contour[(i + 1) % n];
    full.push(a);
    if (!a.on && !nx.on) full.push({ x: (a.x + nx.x) / 2, y: (a.y + nx.y) / 2, on: true });
  }
  let start = full.findIndex((p) => p.on);
  if (start < 0) return pts;
  const ring = [...full.slice(start), ...full.slice(0, start)];
  let cur = ring[0];
  pts.push([cur.x, cur.y]);
  for (let i = 1; i <= ring.length; i++) {
    const p = ring[i % ring.length];
    if (p.on) {
      pts.push([p.x, p.y]);
      cur = p;
    } else {
      const end = ring[(i + 1) % ring.length];
      for (let t = 1; t <= 6; t++) {
        const u = t / 6;
        pts.push([(1 - u) * (1 - u) * cur.x + 2 * (1 - u) * u * p.x + u * u * end.x, (1 - u) * (1 - u) * cur.y + 2 * (1 - u) * u * p.y + u * u * end.y]);
      }
      cur = end;
      i++;
    }
  }
  return pts;
}

/** `s` drawn at `px` pixels tall in `color` on transparent, with room around it. Characters the font lacks are skipped. */
export function drawLine(f: Font, s: string, px: number, color: RGB, maxW = 900): Img {
  const k = px / f.upm;
  const glyphs: { g: number; x: number }[] = [];
  let pen = 0;
  for (const ch of s) {
    const g = f.glyphOf(ch.codePointAt(0)!);
    if (g === 0 && ch !== " ") continue;
    const adv = f.advance(g) * k;
    if (pen + adv > maxW - 8) {
      // Cut at the last word, not in the middle of one.
      const sp = glyphs.map((q) => q.g).lastIndexOf(f.glyphOf(32));
      if (sp > 0) glyphs.length = sp;
      break;
    }
    glyphs.push({ g, x: pen });
    pen += adv;
  }
  pen = glyphs.length ? glyphs[glyphs.length - 1].x + f.advance(glyphs[glyphs.length - 1].g) * k : 0;
  const asc = Math.ceil(Math.max(f.ascent, f.upm * 0.8) * k);
  const desc = Math.ceil(Math.max(-f.descent, f.upm * 0.2) * k);
  const img = blank(Math.max(8, Math.ceil(pen) + 8), asc + desc + 6);
  const SS = 4;
  const W = img.w * SS;
  for (const { g, x } of glyphs) {
    // Edges in subpixel units, y down.
    const edges: { x0: number; y0: number; x1: number; y1: number }[] = [];
    for (const c of f.outline(g)) {
      const poly = flatten(c).map(([px2, py2]) => [(x + px2 * k + 4) * SS, (3 + asc - py2 * k) * SS] as [number, number]);
      for (let i = 0; i < poly.length; i++) {
        const a = poly[i];
        const bb = poly[(i + 1) % poly.length];
        if (a[1] !== bb[1]) edges.push({ x0: a[0], y0: a[1], x1: bb[0], y1: bb[1] });
      }
    }
    if (!edges.length) continue;
    const top = Math.max(0, Math.floor(Math.min(...edges.map((e) => Math.min(e.y0, e.y1))) / SS));
    const bottom = Math.min(img.h - 1, Math.ceil(Math.max(...edges.map((e) => Math.max(e.y0, e.y1))) / SS));
    for (let y = top; y <= bottom; y++) {
      const cover = new Float32Array(img.w);
      for (let sub = 0; sub < SS; sub++) {
        const sy = (y * SS + sub + 0.5);
        const xs: { x: number; d: number }[] = [];
        for (const e of edges) {
          if ((sy >= e.y0) !== (sy >= e.y1)) xs.push({ x: e.x0 + ((sy - e.y0) * (e.x1 - e.x0)) / (e.y1 - e.y0), d: e.y1 > e.y0 ? 1 : -1 });
        }
        xs.sort((p, q) => p.x - q.x);
        let wind = 0;
        for (let i = 0; i < xs.length - 1; i++) {
          wind += xs[i].d;
          if (wind === 0) continue;
          // The span between this crossing and the next, as coverage of each pixel it touches.
          const a = Math.max(0, xs[i].x);
          const bb = Math.min(W, xs[i + 1].x);
          for (let px2 = Math.floor(a / SS); px2 <= Math.floor((bb - 1e-9) / SS) && px2 < img.w; px2++) cover[px2] += Math.max(0, Math.min(bb, (px2 + 1) * SS) - Math.max(a, px2 * SS)) / (SS * SS);
        }
      }
      for (let px2 = 0; px2 < img.w; px2++) if (cover[px2] > 0.02) plot(img, px2, y, color, Math.min(255, Math.round(cover[px2] * 255)));
    }
  }
  return img;
}
