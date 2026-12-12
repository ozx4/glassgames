// A grid of colored character cells: draw into it, then turn it into lines of 24-bit color escapes.
import type { RGB } from "./emblem.ts";

export type { RGB };
export interface Cell {
  ch: string;
  fg?: RGB;
  bg?: RGB;
  bold?: boolean;
}

export const hex = (h: string): RGB => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];

export class Grid {
  readonly w: number;
  readonly h: number;
  readonly cells: Cell[][];
  readonly bg: RGB;
  /** While set, every cell written is recorded as this writer's; a second writer on a cell is a conflict (for tests). */
  tag?: string;
  /** Cells reserved (left blank) for an image the terminal draws over them. */
  image?: { x: number; y: number; cols: number; rows: number };
  readonly owner: (string | undefined)[][];
  readonly conflicts: { x: number; y: number; a: string; b: string }[] = [];
  constructor(w: number, h: number, bg: RGB) {
    this.bg = bg;
    this.owner = Array.from({ length: h }, () => new Array<string | undefined>(w).fill(undefined));
    this.w = w;
    this.h = h;
    this.cells = Array.from({ length: h }, () => Array.from({ length: w }, () => ({ ch: " ", bg })));
  }
  private claim(x: number, y: number): void {
    if (this.tag === undefined) return;
    const was = this.owner[y][x];
    if (was !== undefined && was !== this.tag) this.conflicts.push({ x, y, a: was, b: this.tag });
    this.owner[y][x] = this.tag;
  }
  fill(x: number, y: number, w: number, h: number, bg: RGB): void {
    for (let j = Math.max(0, y); j < Math.min(this.h, y + h); j++) for (let i = Math.max(0, x); i < Math.min(this.w, x + w); i++) {
      this.claim(i, j);
      this.cells[j][i] = { ch: " ", bg };
    }
  }
  /** Write text (one cell per character), keeping the background that is there unless `s.bg` is given. */
  put(x: number, y: number, text: string, s: { fg?: RGB; bg?: RGB; bold?: boolean } = {}): void {
    if (y < 0 || y >= this.h) return;
    let i = x;
    for (const ch of text) {
      if (i >= 0 && i < this.w) this.claim(i, y);
      if (i >= 0 && i < this.w) this.cells[y][i] = { ch, fg: s.fg, bg: s.bg ?? this.cells[y][i].bg, bold: s.bold };
      i++;
    }
  }
  cell(x: number, y: number, c: Cell): void {
    if (x >= 0 && x < this.w && y >= 0 && y < this.h) this.claim(x, y);
    if (x >= 0 && x < this.w && y >= 0 && y < this.h) this.cells[y][x] = { ...c, bg: c.bg ?? this.cells[y][x].bg };
  }
  lines(): string[] {
    const esc = (c: Cell) => `\x1b[0m${c.bold ? "\x1b[1m" : ""}${c.fg ? `\x1b[38;2;${c.fg.join(";")}m` : ""}${c.bg ? `\x1b[48;2;${c.bg.join(";")}m` : ""}`;
    return this.cells.map((row) => {
      let out = "";
      let prev = "";
      for (const c of row) {
        const e = esc(c);
        if (e !== prev) {
          out += e;
          prev = e;
        }
        out += c.ch;
      }
      return out + "\x1b[0m";
    });
  }
}

/** Break text into lines of at most `width` characters at spaces; a word longer than the width is kept whole on its own line. */
export function wrap(text: string, width: number, maxLines = 4): string[] {
  const lines: string[] = [];
  let cur = "";
  for (const word of text.split(/\s+/).filter(Boolean)) {
    if (cur && [...cur].length + 1 + [...word].length > width) {
      lines.push(cur);
      cur = word;
    } else cur = cur ? `${cur} ${word}` : word;
  }
  if (cur) lines.push(cur);
  return lines.slice(0, maxLines);
}
