// Charts for the project tabs: donuts drawn as pixel pictures (shown with Kitty graphics like the sprites) and
// colored bars made of text.
import type { Pic } from "../view/draw.ts";
import type { State } from "./provider.ts";
import { fg, RESET } from "../studio/term.ts";

export const STATE_COLOR: Record<State, string> = { done: "#45A86C", active: "#EECB6A", ready: "#7792C6", blocked: "#DD5A70", backlog: "#4A5160", dropped: "#2A2E38" };
export const STATE_LABEL: Record<State, string> = { done: "done", active: "in progress", ready: "ready to take", blocked: "waiting", backlog: "later", dropped: "dropped" };

const rgb = (hex: string): [number, number, number] => {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
};

export interface Slice {
  value: number;
  color: string;
}

/** A donut chart, `size` pixels across, slices clockwise from twelve o'clock. Empty data draws a dim ring. */
export function donut(slices: Slice[], size: number, background = "#0D0F15"): Pic {
  const p: Pic = { w: size, h: size, rgb: new Uint8Array(size * size * 3) };
  const bg = rgb(background);
  const total = slices.reduce((n, s) => n + Math.max(0, s.value), 0);
  const ends: { end: number; c: [number, number, number] }[] = [];
  let acc = 0;
  for (const s of slices) {
    if (s.value <= 0) continue;
    acc += s.value / total;
    ends.push({ end: acc, c: rgb(s.color) });
  }
  const r = size / 2;
  const inner = r * 0.58;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = x + 0.5 - r;
      const dy = y + 0.5 - r;
      const d = Math.hypot(dx, dy);
      let c = bg;
      if (d <= r - 0.5 && d >= inner) {
        if (!ends.length) c = rgb("#22262F");
        else {
          // 0 at twelve o'clock, going clockwise.
          const t = (Math.atan2(dx, -dy) / (2 * Math.PI) + 1) % 1;
          c = (ends.find((e) => t <= e.end) ?? ends[ends.length - 1]).c;
          // A thin dark seam between slices reads well at small sizes.
          if (ends.length > 1 && ends.some((e) => Math.abs(t - e.end) * 2 * Math.PI * d < 0.9)) c = bg;
        }
      }
      p.rgb.set(c, (y * size + x) * 3);
    }
  }
  return p;
}

/** Pictures side by side, top-aligned, with a gap. */
export function row(pics: Pic[], gap: number, background = "#0D0F15"): Pic {
  const w = pics.reduce((n, q) => n + q.w, 0) + gap * Math.max(0, pics.length - 1);
  const h = Math.max(1, ...pics.map((q) => q.h));
  const out: Pic = { w: Math.max(1, w), h, rgb: new Uint8Array(Math.max(1, w) * h * 3) };
  const bg = rgb(background);
  for (let i = 0; i < out.w * h; i++) out.rgb.set(bg, i * 3);
  let x0 = 0;
  for (const q of pics) {
    for (let y = 0; y < q.h; y++) out.rgb.set(q.rgb.subarray(y * q.w * 3, (y + 1) * q.w * 3), (y * out.w + x0) * 3);
    x0 += q.w + gap;
  }
  return out;
}

/** A text bar of `width` cells: each state's share in its color. */
export function bar(counts: Partial<Record<State, number>>, width: number, order: State[] = ["done", "active", "ready", "blocked", "backlog"]): string {
  const total = order.reduce((n, s) => n + (counts[s] ?? 0), 0);
  if (!total) return `${fg("#30353F")}${"░".repeat(width)}${RESET}`;
  // Largest remainder: each state gets its floor, then the cells left go to the biggest fractions.
  const exact = order.map((s) => ((counts[s] ?? 0) / total) * width);
  const cells = exact.map(Math.floor);
  const left = width - cells.reduce((n, c) => n + c, 0);
  exact.map((e, i) => ({ i, r: e - Math.floor(e) })).sort((a, b) => b.r - a.r).slice(0, Math.max(0, left)).forEach(({ i }) => cells[i]++);
  return `${order.map((s, i) => (cells[i] > 0 ? `${fg(STATE_COLOR[s])}${"█".repeat(cells[i])}` : "")).join("")}${RESET}`;
}
