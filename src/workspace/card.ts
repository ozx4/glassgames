// A layout drawn as a themed card: a filled panel with rounded corners, panes in their own colors with a header
// band like the studio's pane headers, a one-cell gap between panes. Pure: it draws into a Grid.
import { cleanText, COLORS, mix, shimmerAt, type RGB } from "./emblem.ts";
import { hex, type Grid } from "./grid.ts";
import type { Node, PaneSpec } from "./layouts.ts";

export const THEME = {
  screen: hex("#0C1013"),
  panel: hex("#11171A"),
  ink: hex("#E8ECF4"),
  muted: hex("#A3ABBA"),
  dim: hex("#6A7384"),
  band: hex("#0E1316"),
};

const PANE_HEX: Record<string, string> = { tasks: "#EECB6A", timeline: "#8FB3A6", activity: "#8FB3A6", features: "#FF93A4", github: "#6FE3F3", world: "#9AD0FF", studio: "#7792C6", agent: "#8FB3A6", you: "#6A7384" };
const GLYPH: Record<string, string> = { tasks: "✓", timeline: "~", activity: "≈", features: "★", github: "◆", world: "●", studio: "■", agent: "›_", you: "□" };
const ABBR: Record<string, string> = { timeline: "time", activity: "act", features: "feat", github: "git", "your pane": "you" };

/** Which color/glyph a pane takes: its view, else agent or studio; the person's own pane is gray. */
export const paneKind = (p: PaneSpec): string => (p.label === "your pane" ? "you" : p.kind === "agent" ? "agent" : (p.view ?? "studio"));

/** The label that fits `width` cells, as a whole word: glyph + name, the name, a short form, or just the glyph. Empty if none fits. */
export function fitLabel(p: PaneSpec, width: number): string {
  const key = paneKind(p);
  const name = cleanText(p.label);
  const g = GLYPH[key] ?? "■";
  const opts = [`${g} ${name}`, name, ABBR[name], g].filter((o): o is string => !!o);
  return opts.find((o) => [...o].length <= width) ?? "";
}

const dimmed = (c: RGB, by: number) => mix(c, THEME.panel, by);

function drawPane(g: Grid, x: number, y: number, w: number, h: number, p: PaneSpec, dim: number): void {
  if (w < 1 || h < 1) return;
  const color = hex(PANE_HEX[paneKind(p)] ?? PANE_HEX.studio);
  const band = dimmed(color, dim);
  g.fill(x, y, w, h, dimmed(color, 0.8 + dim * 0.1));
  g.fill(x, y, w, 1, band);
  const label = fitLabel(p, w - 2) ? { text: fitLabel(p, w - 2), at: x + 1 } : { text: fitLabel(p, w), at: x };
  if (label.text) g.put(label.at, y, label.text, { fg: dim > 0 ? mix(THEME.band, band, 0.35) : THEME.band, bg: band, bold: true });
}

function drawTree(g: Grid, x: number, y: number, w: number, h: number, n: Node, dim: number): void {
  if ("pane" in n) return drawPane(g, x, y, w, h, n.pane, dim);
  if (n.split === "right") {
    const wa = Math.min(w - 4, Math.max(3, Math.round((w - 1) * n.ratio)));
    drawTree(g, x, y, wa, h, n.a, dim);
    drawTree(g, x + wa + 1, y, w - wa - 1, h, n.b, dim);
  } else {
    const ha = Math.min(h - 3, Math.max(2, Math.round((h - 1) * n.ratio)));
    drawTree(g, x, y, w, ha, n.a, dim);
    drawTree(g, x, y + ha + 1, w, h - ha - 1, n.b, dim);
  }
}

/** Draw the card at (x, y), w × h. The selected card has the accent border with the shimmer sweeping along it. */
export function drawCard(g: Grid, x: number, y: number, w: number, h: number, tree: Node, o: { selected: boolean; phase: number }): void {
  if (w < 8 || h < 6) return;
  g.fill(x, y, w, h, THEME.panel);
  const dim = o.selected ? 0 : 0.55;
  drawTree(g, x + 2, y + 2, w - 4, h - 4, tree, dim);
  const perimeter = 2 * (w + h) - 4;
  const border = (i: number): RGB => (o.selected ? mix(COLORS.sage, COLORS.mint, shimmerAt(i / perimeter, o.phase)) : mix(COLORS.slate, THEME.panel, 0.45));
  let i = 0;
  const put = (cx: number, cy: number, ch: string) => g.put(cx, cy, ch, { fg: border(i++), bg: THEME.panel });
  put(x, y, "╭");
  for (let k = 1; k < w - 1; k++) put(x + k, y, "─");
  put(x + w - 1, y, "╮");
  for (let k = 1; k < h - 1; k++) put(x + w - 1, y + k, "│");
  put(x + w - 1, y + h - 1, "╯");
  for (let k = w - 2; k >= 1; k--) put(x + k, y + h - 1, "─");
  put(x, y + h - 1, "╰");
  for (let k = h - 2; k >= 1; k--) put(x, y + k, "│");
}
