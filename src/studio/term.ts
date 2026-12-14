// The studio's terminal: raw keys, colors, text that never overflows its box, and pictures placed in a region
// (Kitty graphics where the terminal draws them, half blocks elsewhere).
import { halfBlocks, kittyDelete, kittyShow, png, type Pic } from "../view/draw.ts";

export interface Caps {
  kitty: boolean;
  cellW: number;
  cellH: number;
}

const out = process.stdout;
const inp = process.stdin;

/** Ask whether the terminal shows Kitty images, and how big a cell is in pixels. */
export function probe(): Promise<Caps> {
  return new Promise((resolve) => {
    let got = "";
    const done = () => {
      inp.off("data", on);
      clearTimeout(t);
      const cell = /\x1b\[6;(\d+);(\d+)t/.exec(got);
      resolve({ kitty: /\x1b_Gi=31;OK/.test(got), cellH: cell ? Number(cell[1]) : 16, cellW: cell ? Number(cell[2]) : 8 });
    };
    const on = (b: Buffer) => {
      got += b.toString("latin1");
      if (/\x1b\[\?[\d;]*c/.test(got)) done();
    };
    const t = setTimeout(done, 500);
    inp.on("data", on);
    out.write("\x1b_Gi=31,s=1,v=1,a=q,t=d,f=24;AAAA\x1b\\\x1b[16t\x1b[c");
  });
}

export const at = (row: number, col: number) => `\x1b[${row + 1};${col + 1}H`;
export const fg = (hex: string) => {
  const n = parseInt(hex.slice(1), 16);
  return `\x1b[38;2;${(n >> 16) & 255};${(n >> 8) & 255};${n & 255}m`;
};
export const bg = (hex: string) => {
  const n = parseInt(hex.slice(1), 16);
  return `\x1b[48;2;${(n >> 16) & 255};${(n >> 8) & 255};${n & 255}m`;
};
export const C = { ink: "#E8ECF4", muted: "#A3ABBA", dim: "#6A7384", panel: "#171A22", well: "#22262F", accent: "#7792C6", sel: "#283C64", red: "#FF93A4", amber: "#EECB6A", green: "#7DCC96", magenta: "#FF00D6", cyan: "#6FE3F3" };
export const RESET = "\x1b[0m";
export const BOLD = "\x1b[1m";

const CODES = /\x1b\[[\d;]*m/g;
export const visible = (s: string) => s.replace(CODES, "").length;

/**
 * Text for the terminal: only color codes (ESC [ … m) survive; every other escape and control character becomes a
 * space, so text from Ions, code files, file names or a game's stream can't move the cursor, set the title, write
 * the clipboard, or make the terminal answer into our input.
 */
export function clean(s: string): string {
  return s
    .replace(/\x1b(?!\[[\d;]*m)/g, " ")
    .replace(/[\x00-\x1a\x1c-\x1f\x7f-\x9f\u00ad\u061c\u180e\u2028\u2029\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, " ");
}

/** Untrusted text with no color codes at all. */
export const plain = (s: string) => clean(s).replace(CODES, "");

/** Cut a line with color codes to `n` visible characters ("…" at the cut), then pad it to exactly `n`. */
export function fit(s: string, n: number): string {
  s = clean(s);
  if (n <= 0) return "";
  if (visible(s) <= n) return s + " ".repeat(n - visible(s));
  let outS = "";
  let seen = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "\x1b") {
      const end = s.indexOf("m", i);
      outS += s.slice(i, end + 1);
      i = end;
      continue;
    }
    if (seen === n - 1) return `${outS}…${RESET}`;
    outS += s[i];
    seen++;
  }
  return outS;
}

export interface Key {
  name: "up" | "down" | "left" | "right" | "pgup" | "pgdn" | "home" | "end" | "enter" | "esc" | "tab" | "backtab" | "backspace" | "char";
  ch?: string;
  shift?: boolean;
  ctrl?: boolean;
}

/** Turn one read from the terminal into keys. */
export function parseKeys(data: string): Key[] {
  const keys: Key[] = [];
  let i = 0;
  while (i < data.length) {
    const rest = data.slice(i);
    const csi = /^\x1b\[(\d+)?(?:;(\d+))?([A-DHF~Z])/.exec(rest);
    if (csi) {
      const [all, n, mod, end] = csi;
      const shift = mod === "2" || mod === "4";
      const map: Record<string, Key["name"]> = { A: "up", B: "down", C: "right", D: "left", H: "home", F: "end", Z: "backtab" };
      // Of the ~ keys only paging, Home and End mean anything here; Delete, Insert and F-keys are ignored.
      const tilde: Record<string, Key["name"]> = { "5": "pgup", "6": "pgdn", "1": "home", "7": "home", "4": "end", "8": "end" };
      if (end === "~") {
        if (n && tilde[n]) keys.push({ name: tilde[n] });
      } else keys.push({ name: map[end], shift });
      i += all.length;
      continue;
    }
    const other = /^\x1b(?:\[[\d;?]*[\x40-\x7e]|O[PQRS]|\][^\x07\x1b]{0,64}(?:\x07|\x1b\\))/.exec(rest);
    const ss3 = /^\x1bO([A-DHF])/.exec(rest);
    if (ss3) {
      keys.push({ name: ({ A: "up", B: "down", C: "right", D: "left", H: "home", F: "end" } as Record<string, Key["name"]>)[ss3[1]] });
      i += 3;
      continue;
    }
    if (other && other[0].length > 1) {
      // A key or reply we don't use (Delete, F-keys, a terminal's answer): ignored, not typed.
      i += other[0].length;
      continue;
    }
    const c = data[i];
    if (c === "\x1b") keys.push({ name: "esc" });
    else if (c === "\r" || c === "\n") keys.push({ name: "enter" });
    else if (c === "\t") keys.push({ name: "tab" });
    else if (c === "\x7f" || c === "\b") keys.push({ name: "backspace" });
    else if (c.charCodeAt(0) < 32) keys.push({ name: "char", ch: String.fromCharCode(c.charCodeAt(0) + 96), ctrl: true });
    else keys.push({ name: "char", ch: c });
    i++;
  }
  return keys;
}

export interface Region {
  row: number;
  col: number;
  cols: number;
  rows: number;
}

/** The biggest whole zoom at which a picture of w × h fits a region. */
export function fitZoom(caps: Caps, r: Region, w: number, h: number, max = 16): number {
  const areaW = caps.kitty ? r.cols * caps.cellW : r.cols;
  const areaH = caps.kitty ? r.rows * caps.cellH : r.rows * 2;
  return Math.max(1, Math.min(max, Math.floor(Math.min(areaW / w, areaH / h))));
}

/**
 * The picture, shrunk (by averaging) so it fits `maxW` by `maxH` pixels, when it is bigger. A picture wider than the pane
 * would wrap onto the rows below it in a terminal without graphics and paint over the list, so nothing bigger is drawn.
 */
export function shrinkToFit(pic: Pic, maxW: number, maxH: number): Pic {
  const k = Math.max(pic.w / Math.max(1, maxW), pic.h / Math.max(1, maxH));
  if (k <= 1) return pic;
  const w = Math.max(1, Math.floor(pic.w / k));
  const h = Math.max(1, Math.floor(pic.h / k));
  const rgb = new Uint8Array(w * h * 3);
  for (let y = 0; y < h; y++) {
    const y0 = Math.floor((y * pic.h) / h);
    const y1 = Math.max(y0 + 1, Math.floor(((y + 1) * pic.h) / h));
    for (let x = 0; x < w; x++) {
      const x0 = Math.floor((x * pic.w) / w);
      const x1 = Math.max(x0 + 1, Math.floor(((x + 1) * pic.w) / w));
      let r = 0, g = 0, b = 0, n = 0;
      for (let yy = y0; yy < y1; yy++) for (let xx = x0; xx < x1; xx++) { const o = (yy * pic.w + xx) * 3; r += pic.rgb[o]; g += pic.rgb[o + 1]; b += pic.rgb[o + 2]; n++; }
      rgb.set([Math.round(r / n), Math.round(g / n), Math.round(b / n)], (y * w + x) * 3);
    }
  }
  return { w, h, rgb };
}

/** Escape codes that draw a picture centered in a region (clearing what was there). */
export function picture(caps: Caps, r: Region, pic: Pic | undefined, id: number, cache?: Map<string, Buffer>, key?: string): string {
  if (!pic) return caps.kitty ? kittyDelete(id) : clearRegion(r);
  pic = shrinkToFit(pic, caps.kitty ? r.cols * caps.cellW : r.cols, caps.kitty ? r.rows * caps.cellH : r.rows * 2);
  if (caps.kitty) {
    let bytes = key ? cache?.get(key) : undefined;
    if (!bytes) {
      bytes = png(pic);
      if (cache && key) {
        if (cache.size > 300) cache.clear();
        cache.set(key, bytes);
      }
    }
    const offC = Math.max(0, Math.floor((r.cols * caps.cellW - pic.w) / 2 / caps.cellW));
    const offR = Math.max(0, Math.floor((r.rows * caps.cellH - pic.h) / 2 / caps.cellH));
    return `${at(r.row + offR, r.col + offC)}${kittyShow(bytes, id)}`;
  }
  const lines = halfBlocks(pic);
  const offC = Math.max(0, Math.floor((r.cols - pic.w) / 2));
  let s = clearRegion(r);
  lines.slice(0, r.rows).forEach((l, i) => (s += `${at(r.row + i, r.col + offC)}${l}`));
  return s;
}

export function clearRegion(r: Region): string {
  let s = RESET;
  for (let i = 0; i < r.rows; i++) s += `${at(r.row + i, r.col)}${" ".repeat(Math.max(0, r.cols))}`;
  return s;
}
