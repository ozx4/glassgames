// Pictures for the importer: decoders for the formats a game's art usually comes in (PNG, GIF, baseline JPEG,
// Aseprite), and the small drawing tools the scanner uses (a box-filter resize, filled shapes, a tiny bitmap font).
// Everything is RGBA, 4 bytes a pixel, alpha 0 meaning nothing there. A file that can't be read throws; the scanner
// lists such a file with its metadata and an icon instead.
import zlib from "node:zlib";
import { FONT } from "../game_thumb.ts";

export interface Img {
  w: number;
  h: number;
  rgba: Uint8Array;
}

/** The largest picture a decoder will make (16 megapixels): a hostile or huge file can't take the machine's memory. */
export const MAX_PIXELS = 16 << 20;
/** The biggest canvas of an animated format, and the most bytes all its frames may take together. */
export const MAX_ANIM_PIXELS = 4 << 20;
export const MAX_FRAME_BYTES = 96 << 20;

export function blank(w: number, h: number, fill?: [number, number, number, number]): Img {
  if (w < 1 || h < 1 || w * h > MAX_PIXELS) throw new Error(`a ${w} by ${h} picture is out of range`);
  const rgba = new Uint8Array(w * h * 4);
  if (fill) for (let i = 0; i < w * h; i++) rgba.set(fill, i * 4);
  return { w, h, rgba };
}

// ---------- PNG ----------

export function decodePng(b: Buffer): Img {
  if (b.length < 33 || b.readUInt32BE(0) !== 0x89504e47) throw new Error("not a PNG");
  let w = 0;
  let h = 0;
  let depth = 8;
  let color = 6;
  let interlace = 0;
  let plte: Buffer | undefined;
  let trns: Buffer | undefined;
  const idat: Buffer[] = [];
  for (let at = 8; at + 8 <= b.length; ) {
    const len = b.readUInt32BE(at);
    const type = b.toString("latin1", at + 4, at + 8);
    const body = b.subarray(at + 8, at + 8 + len);
    if (type === "IHDR") {
      w = body.readUInt32BE(0);
      h = body.readUInt32BE(4);
      [depth, color, , , interlace] = [body[8], body[9], body[10], body[11], body[12]];
    } else if (type === "PLTE") plte = body;
    else if (type === "tRNS") trns = body;
    else if (type === "IDAT") idat.push(body);
    else if (type === "IEND") break;
    at += 12 + len;
  }
  if (!w || !h || w * h > MAX_PIXELS) throw new Error("PNG size out of range");
  if (interlace) throw new Error("interlaced PNG");
  const channels = ({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 } as Record<number, number>)[color];
  if (!channels || ![1, 2, 4, 8, 16].includes(depth)) throw new Error("unsupported PNG");
  const bits = channels * depth;
  const stride = Math.ceil((w * bits) / 8);
  const bpp = Math.max(1, bits >> 3);
  const raw = zlib.inflateSync(Buffer.concat(idat), { maxOutputLength: h * (stride + 1) + 1 });
  if (raw.length < h * (stride + 1)) throw new Error("short PNG data");
  const data = new Uint8Array(h * stride);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)];
    const o = y * stride;
    for (let i = 0; i < stride; i++) {
      const x = raw[y * (stride + 1) + 1 + i];
      const a = i >= bpp ? data[o + i - bpp] : 0;
      const up = y > 0 ? data[o - stride + i] : 0;
      const c = i >= bpp && y > 0 ? data[o - stride + i - bpp] : 0;
      let pred = 0;
      if (f === 1) pred = a;
      else if (f === 2) pred = up;
      else if (f === 3) pred = (a + up) >> 1;
      else if (f === 4) {
        const p = a + up - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - c);
        pred = pa <= pb && pa <= pc ? a : pb <= pc ? up : c;
      }
      data[o + i] = (x + pred) & 255;
    }
  }
  const img = blank(w, h);
  if (depth === 8 && (color === 6 || color === 2)) {
    // The usual case: a straight copy.
    if (color === 6) img.rgba.set(data);
    else for (let i = 0, o = 0; i < w * h; i++, o += 4) img.rgba.set([data[i * 3], data[i * 3 + 1], data[i * 3 + 2], 255], o);
    return img;
  }
  const max = (1 << Math.min(depth, 8)) - 1;
  const sample = (y: number, x: number, ch: number): number => {
    const idx = x * channels + ch;
    if (depth === 8) return data[y * stride + idx];
    if (depth === 16) return data[y * stride + idx * 2];
    const bit = idx * depth;
    return (data[y * stride + (bit >> 3)] >> (8 - depth - (bit & 7))) & max;
  };
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4;
      if (color === 6) img.rgba.set([sample(y, x, 0), sample(y, x, 1), sample(y, x, 2), sample(y, x, 3)], o);
      else if (color === 2) img.rgba.set([sample(y, x, 0), sample(y, x, 1), sample(y, x, 2), 255], o);
      else if (color === 4 || color === 0) {
        let g = sample(y, x, 0);
        const a = color === 4 ? sample(y, x, 1) : 255;
        if (depth < 8) g = Math.round((g * 255) / max);
        img.rgba.set([g, g, g, a], o);
      } else {
        const i = sample(y, x, 0);
        const p = plte ?? Buffer.alloc(0);
        img.rgba.set([p[i * 3] ?? 0, p[i * 3 + 1] ?? 0, p[i * 3 + 2] ?? 0, trns && i < trns.length ? trns[i] : 255], o);
      }
    }
  }
  return img;
}

/** The size in a PNG's header, without decoding it (for the metadata of an image too big to decode). */
export function pngSize(b: Buffer): { w: number; h: number } | undefined {
  if (b.length < 24 || b.readUInt32BE(0) !== 0x89504e47) return undefined;
  return { w: b.readUInt32BE(16), h: b.readUInt32BE(20) };
}

// ---------- GIF ----------

export interface Gif {
  frames: Img[];
  /** Seconds each frame shows. */
  delays: number[];
}

export function decodeGif(b: Buffer): Gif {
  if (b.toString("latin1", 0, 3) !== "GIF") throw new Error("not a GIF");
  const W = b.readUInt16LE(6);
  const H = b.readUInt16LE(8);
  if (!W || !H || W * H > MAX_ANIM_PIXELS) throw new Error("GIF size out of range");
  const flags = b[10];
  let at = 13;
  let global: Buffer | undefined;
  if (flags & 0x80) {
    const n = 3 * (1 << ((flags & 7) + 1));
    global = b.subarray(at, at + n);
    at += n;
  }
  const canvas = blank(W, H);
  const frames: Img[] = [];
  const delays: number[] = [];
  let delay = 0.1;
  let transparent = -1;
  let disposal = 0;
  while (at < b.length && frames.length < 256 && (frames.length + 1) * W * H * 4 <= MAX_FRAME_BYTES) {
    const t = b[at++];
    if (t === 0x3b) break;
    if (t === 0x21) {
      const label = b[at++];
      if (label === 0xf9) {
        const pf = b[at + 1];
        delay = Math.max(0.02, b.readUInt16LE(at + 2) / 100) || 0.1;
        transparent = pf & 1 ? b[at + 4] : -1;
        disposal = (pf >> 2) & 7;
      }
      while (at < b.length && b[at] !== 0) at += b[at] + 1;
      at++;
      continue;
    }
    if (t !== 0x2c) throw new Error("bad GIF");
    const x0 = b.readUInt16LE(at);
    const y0 = b.readUInt16LE(at + 2);
    const w = b.readUInt16LE(at + 4);
    const h = b.readUInt16LE(at + 6);
    const lf = b[at + 8];
    at += 9;
    let pal = global;
    if (lf & 0x80) {
      const n = 3 * (1 << ((lf & 7) + 1));
      pal = b.subarray(at, at + n);
      at += n;
    }
    const minCode = b[at++];
    const chunks: Buffer[] = [];
    while (at < b.length && b[at] !== 0) {
      chunks.push(b.subarray(at + 1, at + 1 + b[at]));
      at += b[at] + 1;
    }
    at++;
    const idx = lzw(Buffer.concat(chunks), minCode, w * h);
    const before = disposal === 3 ? Uint8Array.from(canvas.rgba) : undefined;
    const rows = lf & 0x40 ? interlaceRows(h) : undefined;
    for (let i = 0; i < w * h; i++) {
      const c = idx[i];
      if (c === transparent || !pal) continue;
      const row = rows ? rows[Math.floor(i / w)] : Math.floor(i / w);
      const X = x0 + (i % w);
      const Y = y0 + row;
      if (X < W && Y < H) canvas.rgba.set([pal[c * 3], pal[c * 3 + 1], pal[c * 3 + 2], 255], (Y * W + X) * 4);
    }
    frames.push({ w: W, h: H, rgba: Uint8Array.from(canvas.rgba) });
    delays.push(delay);
    if (disposal === 2) for (let y = y0; y < Math.min(H, y0 + h); y++) for (let x = x0; x < Math.min(W, x0 + w); x++) canvas.rgba.fill(0, (y * W + x) * 4, (y * W + x) * 4 + 4);
    else if (before) canvas.rgba.set(before);
    transparent = -1;
    disposal = 0;
  }
  if (!frames.length) throw new Error("no GIF frames");
  return { frames, delays };
}

function interlaceRows(h: number): number[] {
  const order: number[] = [];
  for (const [start, step] of [[0, 8], [4, 8], [2, 4], [1, 2]]) for (let y = start; y < h; y += step) order.push(y);
  return order;
}

function lzw(data: Buffer, minCode: number, want: number): Uint8Array {
  const out = new Uint8Array(want);
  let n = 0;
  const clear = 1 << minCode;
  const end = clear + 1;
  let size = minCode + 1;
  let next = end + 1;
  const prefix = new Int32Array(4096);
  const suffix = new Uint8Array(4096);
  const stack = new Uint8Array(4097);
  let prev = -1;
  let first = 0;
  let bits = 0;
  let acc = 0;
  let pos = 0;
  while (n < want) {
    while (bits < size && pos < data.length) (acc |= data[pos++] << bits), (bits += 8);
    if (bits < size) break;
    let code = acc & ((1 << size) - 1);
    acc >>>= size;
    bits -= size;
    if (code === clear) {
      size = minCode + 1;
      next = end + 1;
      prev = -1;
      continue;
    }
    if (code === end) break;
    let sp = 0;
    const incoming = code;
    if (prev === -1) {
      out[n++] = code;
      prev = code;
      first = code;
      continue;
    }
    if (code >= next) {
      stack[sp++] = first;
      code = prev;
    }
    while (code >= clear) {
      stack[sp++] = suffix[code];
      code = prefix[code];
    }
    first = code;
    stack[sp++] = first;
    if (next < 4096) {
      prefix[next] = prev;
      suffix[next] = first;
      next++;
      if (next === 1 << size && size < 12) size++;
    }
    prev = incoming;
    while (sp > 0 && n < want) out[n++] = stack[--sp];
  }
  return out;
}

// ---------- JPEG (baseline and extended sequential; progressive and arithmetic ones throw) ----------

const ZZ = [0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21, 28, 35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51, 58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63];

interface Huff {
  lookup: Map<number, number>;
  maxLen: number;
}

function huffman(counts: number[], symbols: number[]): Huff {
  const lookup = new Map<number, number>();
  let code = 0;
  let k = 0;
  let maxLen = 0;
  for (let len = 1; len <= 16; len++) {
    for (let i = 0; i < counts[len - 1]; i++) lookup.set((len << 16) | code++, symbols[k++]);
    if (counts[len - 1]) maxLen = len;
    code <<= 1;
  }
  return { lookup, maxLen };
}

export function decodeJpeg(b: Buffer): Img {
  if (b[0] !== 0xff || b[1] !== 0xd8) throw new Error("not a JPEG");
  let result = undefined as Img | undefined;
  const quant: Uint16Array[] = [];
  const dcT: Huff[] = [];
  const acT: Huff[] = [];
  let comps: { id: number; h: number; v: number; tq: number; dc: number; ac: number; pred: number; blocks?: Float32Array; bw: number; bh: number }[] = [];
  let W = 0;
  let H = 0;
  let restart = 0;
  let adobe = -1;
  let at = 2;
  while (at < b.length) {
    if (b[at] !== 0xff) {
      at++;
      continue;
    }
    const m = b[at + 1];
    at += 2;
    if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7) || m === 0xff) {
      if (m === 0xff) at--;
      continue;
    }
    if (m === 0xd9) break;
    const len = b.readUInt16BE(at);
    const seg = b.subarray(at + 2, at + len);
    if (m === 0xdb) {
      for (let p = 0; p < seg.length; ) {
        const pq = seg[p] >> 4;
        const t = seg[p] & 15;
        p++;
        const q = new Uint16Array(64);
        for (let i = 0; i < 64; i++) (q[ZZ[i]] = pq ? seg.readUInt16BE(p) : seg[p]), (p += pq ? 2 : 1);
        quant[t] = q;
      }
    } else if (m === 0xc4) {
      for (let p = 0; p < seg.length; ) {
        const tc = seg[p] >> 4;
        const th = seg[p] & 15;
        const counts = [...seg.subarray(p + 1, p + 17)];
        const total = counts.reduce((x, y) => x + y, 0);
        const symbols = [...seg.subarray(p + 17, p + 17 + total)];
        (tc ? acT : dcT)[th] = huffman(counts, symbols);
        p += 17 + total;
      }
    } else if (m === 0xc0 || m === 0xc1) {
      H = seg.readUInt16BE(1);
      W = seg.readUInt16BE(3);
      if (seg[0] !== 8 || !W || !H || W * H > 4 << 20 || seg[5] < 1 || seg[5] > 4) throw new Error("JPEG size out of range");
      comps = [];
      for (let i = 0; i < seg[5]; i++) if (!(seg[7 + i * 3] >> 4) || (seg[7 + i * 3] >> 4) > 4 || !(seg[7 + i * 3] & 15) || (seg[7 + i * 3] & 15) > 4) throw new Error("bad JPEG sampling");
      for (let i = 0; i < seg[5]; i++) comps.push({ id: seg[6 + i * 3], h: seg[7 + i * 3] >> 4, v: seg[7 + i * 3] & 15, tq: seg[8 + i * 3], dc: 0, ac: 0, pred: 0, bw: 0, bh: 0 });
    } else if (m === 0xc2 || (m >= 0xc3 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc)) throw new Error("progressive or arithmetic JPEG");
    else if (m === 0xdd) restart = seg.readUInt16BE(0);
    else if (m === 0xee && seg.toString("latin1", 0, 5) === "Adobe") adobe = seg[11];
    else if (m === 0xda) {
      if (!comps.length) throw new Error("JPEG scan before frame");
      for (let i = 0; i < seg[0]; i++) {
        const c = comps.find((x) => x.id === seg[1 + i * 2]);
        if (c) (c.dc = seg[2 + i * 2] >> 4), (c.ac = seg[2 + i * 2] & 15);
      }
      at += len;
      decodeScan();
      break;
    }
    at += len;
  }
  function decodeScan() {
    const hmax = Math.max(...comps.map((c) => c.h));
    const vmax = Math.max(...comps.map((c) => c.v));
    const mcuW = Math.ceil(W / (8 * hmax));
    const mcuH = Math.ceil(H / (8 * vmax));
    for (const c of comps) {
      c.bw = mcuW * c.h;
      c.bh = mcuH * c.v;
      c.blocks = new Float32Array(c.bw * 8 * c.bh * 8);
    }
    let bitBuf = 0;
    let bitCnt = 0;
    const bit = (): number => {
      if (bitCnt === 0) {
        let byte = b[at++] ?? 0;
        if (byte === 0xff) {
          const nx = b[at];
          if (nx === 0) at++;
          else {
            at--;
            byte = 0;
          }
        }
        bitBuf = byte;
        bitCnt = 8;
      }
      bitCnt--;
      return (bitBuf >> bitCnt) & 1;
    };
    const receive = (n: number): number => {
      let v = 0;
      while (n--) v = (v << 1) | bit();
      return v;
    };
    const extend = (v: number, n: number): number => (n === 0 ? 0 : v < 1 << (n - 1) ? v - (1 << n) + 1 : v);
    const decodeHuff = (t: Huff): number => {
      let code = 0;
      for (let len = 1; len <= t.maxLen; len++) {
        code = (code << 1) | bit();
        const s = t.lookup.get((len << 16) | code);
        if (s !== undefined) return s;
      }
      throw new Error("bad JPEG data");
    };
    const block = new Float32Array(64);
    const tmp = new Float32Array(64);
    const cosT: number[][] = Array.from({ length: 8 }, (_, x) => Array.from({ length: 8 }, (_, u) => (u === 0 ? Math.SQRT1_2 : 1) * Math.cos(((2 * x + 1) * u * Math.PI) / 16) * 0.5));
    let n = 0;
    for (let my = 0; my < mcuH; my++) {
      for (let mx = 0; mx < mcuW; mx++) {
        if (restart && n && n % restart === 0) {
          bitCnt = 0;
          while (at < b.length && !(b[at] === 0xff && b[at + 1] >= 0xd0 && b[at + 1] <= 0xd7)) at++;
          at += 2;
          for (const c of comps) c.pred = 0;
        }
        n++;
        for (const c of comps) {
          const q = quant[c.tq];
          const dcT1 = dcT[c.dc];
          const acT1 = acT[c.ac];
          if (!q || !dcT1 || !acT1) throw new Error("JPEG tables missing");
          for (let v = 0; v < c.v; v++) {
            for (let h = 0; h < c.h; h++) {
              block.fill(0);
              const s = decodeHuff(dcT1);
              c.pred += extend(receive(s), s);
              block[0] = c.pred * q[0];
              for (let k = 1; k < 64; ) {
                const rs = decodeHuff(acT1);
                const r = rs >> 4;
                const sz = rs & 15;
                if (sz === 0) {
                  if (r === 15) k += 16;
                  else break;
                } else {
                  k += r;
                  if (k > 63) break;
                  block[ZZ[k]] = extend(receive(sz), sz) * q[ZZ[k]];
                  k++;
                }
              }
              // Inverse DCT, rows then columns.
              for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) { let sum = 0; for (let u = 0; u < 8; u++) sum += cosT[x][u] * block[y * 8 + u]; tmp[y * 8 + x] = sum; }
              const bx = (mx * c.h + h) * 8;
              const by = (my * c.v + v) * 8;
              for (let x = 0; x < 8; x++) for (let y = 0; y < 8; y++) { let sum = 0; for (let u = 0; u < 8; u++) sum += cosT[y][u] * tmp[u * 8 + x]; c.blocks![(by + y) * c.bw * 8 + bx + x] = sum + 128; }
            }
          }
        }
      }
    }
    const img = blank(W, H);
    const clamp = (v: number) => (v < 0 ? 0 : v > 255 ? 255 : Math.round(v));
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const val = comps.map((c) => c.blocks![Math.floor((y * c.v) / vmax) * c.bw * 8 + Math.floor((x * c.h) / hmax)]);
        let r: number, g: number, bl: number;
        if (comps.length === 1) r = g = bl = val[0];
        else if (adobe === 0) [r, g, bl] = val;
        else {
          const Y = val[0];
          const cb = val[1] - 128;
          const cr = val[2] - 128;
          r = Y + 1.402 * cr;
          g = Y - 0.344136 * cb - 0.714136 * cr;
          bl = Y + 1.772 * cb;
        }
        img.rgba.set([clamp(r), clamp(g), clamp(bl), 255], (y * W + x) * 4);
      }
    }
    result = img;
  }
  if (!result) throw new Error("no JPEG picture found");
  return result;
}

// ---------- Aseprite ----------

export interface Ase {
  frames: Img[];
  delays: number[];
}

/** Aseprite's .ase / .aseprite files: every frame, with the visible layers laid over each other (RGBA and indexed colors). */
export function decodeAseprite(b: Buffer): Ase {
  if (b.length < 128 || b.readUInt16LE(4) !== 0xa5e0) throw new Error("not an Aseprite file");
  const nFrames = b.readUInt16LE(6);
  const W = b.readUInt16LE(8);
  const H = b.readUInt16LE(10);
  const depth = b.readUInt16LE(12);
  const transparentIndex = b[28];
  if (!W || !H || W * H > MAX_ANIM_PIXELS || (depth !== 32 && depth !== 8 && depth !== 16)) throw new Error("unsupported Aseprite file");
  const pal = new Uint8Array(256 * 4);
  const layers: { visible: boolean; opacity: number }[] = [];
  const frames: Img[] = [];
  const delays: number[] = [];
  let at = 128;
  const maxFrames = Math.max(1, Math.min(512, Math.floor(MAX_FRAME_BYTES / (W * H * 4))));
  for (let f = 0; f < Math.min(nFrames, maxFrames); f++) {
    if (at + 16 > b.length) break;
    const size = b.readUInt32LE(at);
    if (size < 16) break;
    const chunks = Math.min(4096, b.readUInt16LE(at + 6) || b.readUInt32LE(at + 12));
    delays.push((b.readUInt16LE(at + 8) || 100) / 1000);
    let c = at + 16;
    const img = blank(W, H);
    for (let i = 0; i < chunks && c + 6 <= at + size; i++) {
      if (c + 6 > b.length) break;
      const clen = b.readUInt32LE(c);
      if (clen < 6 || c + clen > b.length) break;
      const type = b.readUInt16LE(c + 4);
      const body = b.subarray(c + 6, c + clen);
      if (type === 0x2004) layers.push({ visible: (body.readUInt16LE(0) & 1) === 1, opacity: body[10] ?? 255 });
      else if (type === 0x2019) {
        const first = body.readUInt32LE(4);
        const last = body.readUInt32LE(8);
        for (let k = first, p = 20; k <= last && k < 256; k++) {
          const flags = body.readUInt16LE(p);
          pal.set([body[p + 2], body[p + 3], body[p + 4], body[p + 5]], k * 4);
          p += 6 + (flags & 1 ? 2 + body.readUInt16LE(p + 6) : 0);
        }
      } else if (type === 0x2005) {
        const layer = body.readUInt16LE(0);
        const x = body.readInt16LE(2);
        const y = body.readInt16LE(4);
        const opacity = body[6];
        const ctype = body.readUInt16LE(7);
        if (ctype === 0 || ctype === 2) {
          const w = body.readUInt16LE(16);
          const h = body.readUInt16LE(18);
          const bpp: number = depth / 8;
          const need = w * h * bpp;
          const px = ctype === 2 ? zlib.inflateSync(body.subarray(20), { maxOutputLength: need + 1 }) : body.subarray(20);
          const L = layers[layer] ?? { visible: true, opacity: 255 };
          if (px.length >= need && L.visible && w * h <= MAX_PIXELS)
            for (let yy = 0; yy < h; yy++)
              for (let xx = 0; xx < w; xx++) {
                const X = x + xx;
                const Y = y + yy;
                if (X < 0 || Y < 0 || X >= W || Y >= H) continue;
                const o = (yy * w + xx) * bpp;
                let r = 0, g = 0, bl = 0, a = 0;
                if (depth === 32) [r, g, bl, a] = [px[o], px[o + 1], px[o + 2], px[o + 3]];
                else if (depth === 16) [r, g, bl, a] = [px[o], px[o], px[o], px[o + 1]];
                else if (px[o] !== transparentIndex) [r, g, bl, a] = [pal[px[o] * 4], pal[px[o] * 4 + 1], pal[px[o] * 4 + 2], pal[px[o] * 4 + 3] || 255];
                a = Math.round((a * opacity * L.opacity) / 65025);
                if (!a) continue;
                const d = (Y * W + X) * 4;
                const da = img.rgba[d + 3];
                const oa = a + (da * (255 - a)) / 255;
                for (let k = 0; k < 3; k++) img.rgba[d + k] = Math.round(([r, g, bl][k] * a + (img.rgba[d + k] * da * (255 - a)) / 255) / oa);
                img.rgba[d + 3] = Math.round(oa);
              }
        }
      }
      c += clen;
    }
    frames.push(img);
    at += size;
  }
  if (!frames.length) throw new Error("no Aseprite frames");
  return { frames, delays };
}

// ---------- drawing ----------

/** A picture scaled to fit in `max` pixels on its longest side by a box filter (premultiplied, so edges stay clean). Smaller ones are returned as they are. */
export function fit(img: Img, max: number): Img {
  const k = Math.max(img.w, img.h) / max;
  if (k <= 1) return img;
  const w = Math.max(1, Math.round(img.w / k));
  const h = Math.max(1, Math.round(img.h / k));
  const out = blank(w, h);
  for (let y = 0; y < h; y++) {
    const y0 = Math.floor((y * img.h) / h);
    const y1 = Math.max(y0 + 1, Math.floor(((y + 1) * img.h) / h));
    for (let x = 0; x < w; x++) {
      const x0 = Math.floor((x * img.w) / w);
      const x1 = Math.max(x0 + 1, Math.floor(((x + 1) * img.w) / w));
      let r = 0, g = 0, b = 0, a = 0, n = 0;
      for (let yy = y0; yy < y1; yy++)
        for (let xx = x0; xx < x1; xx++) {
          const o = (yy * img.w + xx) * 4;
          const al = img.rgba[o + 3];
          r += img.rgba[o] * al;
          g += img.rgba[o + 1] * al;
          b += img.rgba[o + 2] * al;
          a += al;
          n++;
        }
      const o = (y * w + x) * 4;
      if (a) out.rgba.set([Math.round(r / a), Math.round(g / a), Math.round(b / a), Math.round(a / n)], o);
    }
  }
  return out;
}

export type RGB = [number, number, number];

export function plot(img: Img, x: number, y: number, c: RGB, a = 255): void {
  x = Math.round(x);
  y = Math.round(y);
  if (x < 0 || y < 0 || x >= img.w || y >= img.h) return;
  const o = (y * img.w + x) * 4;
  if (a >= 255 || img.rgba[o + 3] === 0) return void img.rgba.set([c[0], c[1], c[2], a], o);
  const da = img.rgba[o + 3];
  const oa = a + (da * (255 - a)) / 255;
  for (let k = 0; k < 3; k++) img.rgba[o + k] = Math.round((c[k] * a + (img.rgba[o + k] * da * (255 - a)) / 255) / oa);
  img.rgba[o + 3] = Math.round(oa);
}

export function rect(img: Img, x: number, y: number, w: number, h: number, c: RGB, a = 255): void {
  for (let yy = 0; yy < h; yy++) for (let xx = 0; xx < w; xx++) plot(img, x + xx, y + yy, c, a);
}

export function line(img: Img, x0: number, y0: number, x1: number, y1: number, c: RGB): void {
  const n = Math.max(1, Math.ceil(Math.hypot(x1 - x0, y1 - y0)));
  for (let i = 0; i <= n; i++) plot(img, x0 + ((x1 - x0) * i) / n, y0 + ((y1 - y0) * i) / n, c);
}

/** Text in the 5 by 7 pixel font (capitals, digits, and a few marks; other characters are skipped), `scale` pixels per dot. Returns the width drawn. */
export function text(img: Img, s: string, x: number, y: number, c: RGB, scale = 1): number {
  const extra: Record<string, string[]> = {
    " ": [".....", ".....", ".....", ".....", ".....", ".....", "....."],
    ".": [".....", ".....", ".....", ".....", ".....", ".##..", ".##.."],
    "-": [".....", ".....", ".....", "#####", ".....", ".....", "....."],
    "_": [".....", ".....", ".....", ".....", ".....", ".....", "#####"],
    ",": [".....", ".....", ".....", ".....", ".##..", "..#..", ".#..."],
    ":": [".....", ".##..", ".##..", ".....", ".##..", ".##..", "....."],
    "/": ["....#", "....#", "...#.", "..#..", ".#...", "#....", "#...."],
    "(": ["...#.", "..#..", ".#...", ".#...", ".#...", "..#..", "...#."],
    ")": [".#...", "..#..", "...#.", "...#.", "...#.", "..#..", ".#..."],
    "+": [".....", "..#..", "..#..", "#####", "..#..", "..#..", "....."],
    "'": ["..#..", "..#..", ".#...", ".....", ".....", ".....", "....."],
  };
  let cx = x;
  for (const ch of s.toUpperCase()) {
    const g = FONT[ch] ?? extra[ch];
    if (!g) continue;
    for (let gy = 0; gy < 7; gy++) for (let gx = 0; gx < 5; gx++) if (g[gy][gx] === "#") rect(img, cx + gx * scale, y + gy * scale, scale, scale, c);
    cx += 6 * scale;
  }
  return cx - x;
}

/** How wide `text` draws. */
export const textWidth = (s: string, scale = 1): number => [...s.toUpperCase()].filter((ch) => FONT[ch] || " .-_,:/()+'".includes(ch)).length * 6 * scale;

// ---------- BMP (uncompressed 8, 24 and 32 bits) ----------

export function decodeBmp(b: Buffer): Img {
  if (b.length < 54 || b.toString("latin1", 0, 2) !== "BM") throw new Error("not a BMP");
  const off = b.readUInt32LE(10);
  const w = b.readInt32LE(18);
  const hRaw = b.readInt32LE(22);
  const h = Math.abs(hRaw);
  const bits = b.readUInt16LE(28);
  const comp = b.readUInt32LE(30);
  if (comp !== 0 && comp !== 3) throw new Error("compressed BMP");
  if (![8, 24, 32].includes(bits) || w < 1 || h < 1 || w * h > MAX_PIXELS) throw new Error("unsupported BMP");
  const img = blank(w, h);
  const stride = Math.ceil((w * bits) / 32) * 4;
  const palAt = 14 + b.readUInt32LE(14);
  for (let y = 0; y < h; y++) {
    const row = off + (hRaw > 0 ? h - 1 - y : y) * stride;
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4;
      if (bits === 8) {
        const p = palAt + b[row + x] * 4;
        img.rgba.set([b[p + 2], b[p + 1], b[p], 255], o);
      } else img.rgba.set([b[row + x * (bits / 8) + 2], b[row + x * (bits / 8) + 1], b[row + x * (bits / 8)], bits === 32 ? b[row + x * 4 + 3] || 255 : 255], o);
    }
  }
  return img;
}
