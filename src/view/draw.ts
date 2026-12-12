// Drawing for the asset viewer: pictures composed at a whole-number zoom, then sent to the terminal either as a PNG
// through the Kitty graphics protocol (real pixels, in Rex, Ghostty, Kitty or WezTerm) or as half-block characters
// (two pixels per cell) anywhere else.
import zlib from "node:zlib";
import { animBox, type Assets, type VAnim } from "./model.ts";

export type Ground = "dark" | "light" | "checker";
export const GROUNDS: readonly Ground[] = ["dark", "light", "checker"];

/** The most pixels any one picture may have (about 4096 × 4096): a bigger ask is refused, not allocated. */
export const MAX_PIXELS = 16 << 20;
export class PictureTooBig extends Error {}
export function guardPixels(w: number, h: number): void {
  if (!(w > 0 && h > 0) || w * h > MAX_PIXELS) throw new PictureTooBig(`That picture would be ${w} × ${h} px, more than ${MAX_PIXELS} pixels. Use a smaller zoom, or one frame instead of a strip.`);
}

export interface Pic {
  w: number;
  h: number;
  rgb: Uint8Array;
}

const GROUND_RGB: Record<Ground, [number, number, number][]> = {
  dark: [[13, 15, 21]],
  light: [[217, 222, 232]],
  checker: [
    [42, 46, 56],
    [56, 61, 72],
  ],
};

function fillGround(p: Pic, ground: Ground, square: number): void {
  const colors = GROUND_RGB[ground];
  for (let y = 0; y < p.h; y++) {
    for (let x = 0; x < p.w; x++) {
      const c = colors[(Math.floor(x / square) + Math.floor(y / square)) % colors.length];
      p.rgb.set(c, (y * p.w + x) * 3);
    }
  }
}

export interface AnimView {
  variant: number;
  frame: number;
  zoom: number;
  mirror: boolean;
  onion: boolean;
  ground: Ground;
}

/** An animation's frame on its ground, at a whole-number zoom, standing on its anchor. */
export function animPicture(assets: Assets, a: VAnim, v: AnimView, box = animBox(a)): Pic {
  const z = v.zoom;
  guardPixels(box.w * z, box.h * z);
  const p: Pic = { w: box.w * z, h: box.h * z, rgb: new Uint8Array(box.w * z * box.h * z * 3) };
  fillGround(p, v.ground, 4 * z);
  const frames = a.frames[Math.min(v.variant, a.frames.length - 1)];
  const n = frames.length;
  const anchorX = 2 + box.side;
  const anchorY = 2 + box.up;
  const draw = (f: (typeof frames)[number], alpha: number) => {
    for (let y = 0; y < f.h; y++) {
      for (let x = 0; x < f.w; x++) {
        const c = f.px[y * f.w + x];
        if (c === assets.clear) continue;
        const dx = anchorX + (v.mirror ? f.ax - x : x - f.ax);
        const dy = anchorY + (y - f.ay);
        for (let sy = 0; sy < z; sy++) {
          for (let sx = 0; sx < z; sx++) {
            const o = ((dy * z + sy) * p.w + dx * z + sx) * 3;
            for (let k = 0; k < 3; k++) p.rgb[o + k] = Math.round(p.rgb[o + k] * (1 - alpha) + assets.rgb[c * 3 + k] * alpha);
          }
        }
      }
    }
  };
  if (v.onion && n > 1) draw(frames[(v.frame - 1 + n) % n], 0.35);
  draw(frames[v.frame % n], 1);
  return p;
}

/** One scene frame at a whole-number zoom. */
export function scenePicture(assets: Assets, px: Uint8Array, w: number, h: number, zoom: number): Pic {
  guardPixels(w * zoom, h * zoom);
  const p: Pic = { w: w * zoom, h: h * zoom, rgb: new Uint8Array(w * zoom * h * zoom * 3) };
  for (let y = 0; y < p.h; y++) {
    const row = Math.floor(y / zoom) * w;
    for (let x = 0; x < p.w; x++) {
      const c = px[row + Math.floor(x / zoom)];
      p.rgb.set(c === assets.clear ? [0, 0, 0] : assets.rgb.subarray(c * 3, c * 3 + 3), (y * p.w + x) * 3);
    }
  }
  return p;
}

// ---------- PNG ----------

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf: Uint8Array): number {
  let c = ~0;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 255] ^ (c >>> 8);
  return ~c >>> 0;
}
function chunk(type: string, data: Uint8Array): Buffer {
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body), body.length + 4);
  return out;
}

/** A truecolor PNG of a picture. Pixel art at a whole zoom packs very small. */
export function png(p: Pic): Buffer {
  return pngOf(p.w, p.h, 3, p.rgb);
}

/** A PNG of raw pixels: 3 channels (RGB) or 4 (RGBA, for sprite sheets with transparency). */
export function pngOf(w: number, h: number, channels: 3 | 4, data: Uint8Array): Buffer {
  const stride = w * channels;
  const raw = Buffer.alloc(h * (1 + stride));
  for (let y = 0; y < h; y++) {
    const row = y * (1 + stride);
    // Filter "up" (2): rows of zoomed pixel art repeat, so most bytes become zero.
    raw[row] = 2;
    for (let i = 0; i < stride; i++) raw[row + 1 + i] = (data[y * stride + i] - (y > 0 ? data[(y - 1) * stride + i] : 0)) & 255;
  }
  const head = Buffer.alloc(13);
  head.writeUInt32BE(w, 0);
  head.writeUInt32BE(h, 4);
  head.set([8, channels === 4 ? 6 : 2, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", head), chunk("IDAT", zlib.deflateSync(raw, { level: 6 })), chunk("IEND", new Uint8Array(0))]);
}

// ---------- Kitty graphics ----------

/** Replace image `id` with this PNG, placed at the cursor without moving it. Sent in chunks of 4096 base64 bytes. */
export function kittyShow(pngBytes: Buffer, id: number): string {
  const b64 = pngBytes.toString("base64");
  let out = `\x1b_Ga=d,d=I,i=${id},q=2\x1b\\`;
  for (let at = 0; at < b64.length; at += 4096) {
    const part = b64.slice(at, at + 4096);
    const more = at + 4096 < b64.length ? 1 : 0;
    out += at === 0 ? `\x1b_Ga=T,f=100,i=${id},p=1,q=2,C=1,m=${more};${part}\x1b\\` : `\x1b_Gm=${more};${part}\x1b\\`;
  }
  return out;
}
export const kittyDelete = (id: number): string => `\x1b_Ga=d,d=I,i=${id},q=2\x1b\\`;
export const kittyDeleteAll = (): string => "\x1b_Ga=d,d=A,q=2\x1b\\";

// ---------- half blocks ----------

/** The picture as lines of cells, each cell one pixel wide and two tall (▀: top in the foreground color). */
export function halfBlocks(p: Pic): string[] {
  const lines: string[] = [];
  for (let y = 0; y < p.h; y += 2) {
    let line = "";
    let fg = "";
    let bg = "";
    for (let x = 0; x < p.w; x++) {
      const t = (y * p.w + x) * 3;
      const b = y + 1 < p.h ? ((y + 1) * p.w + x) * 3 : t;
      const f = `${p.rgb[t]};${p.rgb[t + 1]};${p.rgb[t + 2]}`;
      const k = `${p.rgb[b]};${p.rgb[b + 1]};${p.rgb[b + 2]}`;
      if (f !== fg) line += `\x1b[38;2;${(fg = f)}m`;
      if (k !== bg) line += `\x1b[48;2;${(bg = k)}m`;
      line += "▀";
    }
    lines.push(`${line}\x1b[0m`);
  }
  return lines;
}

/**
 * Part of a scene frame, for a camera that walks through it: the window of `vw` × `vh` scene pixels starting at
 * (x0, y0), each drawn `zoom` times. Only what's visible is drawn, however big the scene.
 */
export function sceneRegion(assets: Assets, px: Uint8Array, w: number, h: number, x0: number, y0: number, vw: number, vh: number, zoom: number): Pic {
  const W = Math.max(1, vw * zoom);
  const H = Math.max(1, vh * zoom);
  guardPixels(W, H);
  const p: Pic = { w: W, h: H, rgb: new Uint8Array(W * H * 3) };
  for (let y = 0; y < H; y++) {
    const sy = y0 + Math.floor(y / zoom);
    if (sy < 0 || sy >= h) continue;
    for (let x = 0; x < W; x++) {
      const sx = x0 + Math.floor(x / zoom);
      if (sx < 0 || sx >= w) continue;
      const c = px[sy * w + sx];
      if (c !== assets.clear) p.rgb.set(assets.rgb.subarray(c * 3, c * 3 + 3), (y * W + x) * 3);
    }
  }
  return p;
}

/** A PNG's pixels (8-bit RGB or RGBA, not interlaced): what the studio needs to read its own images back. */
export function decodePng(bytes: Buffer): { w: number; h: number; channels: 3 | 4; data: Uint8Array } {
  if (bytes.length < 33 || bytes.readUInt32BE(0) !== 0x89504e47) throw new Error("not a PNG");
  let w = 0;
  let h = 0;
  let channels: 3 | 4 = 4;
  const idat: Buffer[] = [];
  for (let at = 8; at + 8 <= bytes.length; ) {
    const len = bytes.readUInt32BE(at);
    const type = bytes.toString("latin1", at + 4, at + 8);
    const body = bytes.subarray(at + 8, at + 8 + len);
    if (type === "IHDR") {
      w = body.readUInt32BE(0);
      h = body.readUInt32BE(4);
      const [depth, color, , , interlace] = [body[8], body[9], body[10], body[11], body[12]];
      if (depth !== 8 || (color !== 2 && color !== 6) || interlace !== 0) throw new Error("only 8-bit RGB or RGBA PNGs, not interlaced");
      channels = color === 6 ? 4 : 3;
      guardPixels(w, h);
    } else if (type === "IDAT") idat.push(body);
    else if (type === "IEND") break;
    at += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat), { maxOutputLength: h * (1 + w * channels) + 1 });
  const stride = w * channels;
  const data = new Uint8Array(w * h * channels);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let i = 0; i < stride; i++) {
      const a = i >= channels ? data[y * stride + i - channels] : 0;
      const b = y > 0 ? data[(y - 1) * stride + i] : 0;
      const c = i >= channels && y > 0 ? data[(y - 1) * stride + i - channels] : 0;
      const p = a + b - c;
      const pred = f === 0 ? 0 : f === 1 ? a : f === 2 ? b : f === 3 ? (a + b) >> 1 : Math.abs(p - a) <= Math.abs(p - b) && Math.abs(p - a) <= Math.abs(p - c) ? a : Math.abs(p - b) <= Math.abs(p - c) ? b : c;
      data[y * stride + i] = (line[i] + pred) & 255;
    }
  }
  return { w, h, channels, data };
}
