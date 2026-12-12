// The setup chooser: pick a layout (each drawn as a box diagram), then "50/50 beside you, or a full multi-terminal
// window?", then save. A pure key state machine and render functions; the runtime at the bottom drives a terminal.
import { drawCard, THEME } from "./card.ts";
import { cleanText, COLORS, mix, phaseAt, shimmerAt } from "./emblem.ts";
import { Grid, wrap } from "./grid.ts";
import { fitBox, loadMark, MarkDisplay, probeImages } from "./mark.ts";
import { LAYOUTS, type Node } from "./layouts.ts";
import { LAYOUT_NAMES, loadSettings, saveSettings, WINDOW_MODES, type LayoutName, type Settings, type WindowMode } from "./saved.ts";
import { parseKeys, type Key } from "./select.ts";

export interface SetupState {
  step: 0 | 1;
  layout: number;
  window: number;
  done?: "save" | "quit";
}

export function setupInit(pre: Settings = {}): SetupState {
  return { step: 0, layout: Math.max(0, LAYOUT_NAMES.indexOf(pre.layout ?? "standard")), window: Math.max(0, WINDOW_MODES.indexOf(pre.window ?? "half")), done: undefined };
}

export const setupResult = (s: SetupState): { layout: LayoutName; window: WindowMode } => ({ layout: LAYOUT_NAMES[s.layout], window: WINDOW_MODES[s.window] });

export function setupKey(s: SetupState, k: Key): SetupState {
  if (s.done) return s;
  const n = s.step === 0 ? LAYOUT_NAMES.length : WINDOW_MODES.length;
  const key = k === "ctrl-c" ? "ctrl-c" : typeof k === "string" ? k : k.char === "h" ? "left" : k.char === "l" ? "right" : k.char;
  const move = (i: number) => (s.step === 0 ? { ...s, layout: i } : { ...s, window: i });
  const cur = s.step === 0 ? s.layout : s.window;
  if (key === "left") return move((cur + n - 1) % n);
  if (key === "right") return move((cur + 1) % n);
  if (typeof key === "string" && /^[1-9]$/.test(key)) return Number(key) <= n ? move(Number(key) - 1) : s;
  if (key === "enter" || key === "space") return s.step === 0 ? { ...s, step: 1 } : { ...s, done: "save" };
  if (key === "ctrl-c") return { ...s, done: "quit" };
  if (key === "esc" || key === "q") return s.step === 1 ? { ...s, step: 0 } : { ...s, done: "quit" };
  return s;
}

const you: Node = { pane: { label: "your pane", kind: "studio" } };
/** What each window mode looks like for a layout: beside the person's pane, or on its own. */
export const windowTree = (layout: LayoutName, mode: WindowMode): Node => (mode === "half" ? { split: "right", ratio: 0.5, a: you, b: LAYOUTS[layout].tree } : LAYOUTS[layout].tree);

const WINDOW_TEXT: Record<WindowMode, { title: string; blurb: string }> = {
  half: { title: "50/50 beside you", blurb: "The workspace opens next to the pane you are in, and your pane stays where it is." },
  full: { title: "A full window", blurb: "The workspace gets its own multi-terminal tab and takes the whole window." },
};

const KEYS: Record<0 | 1, [string, string][]> = {
  0: [["←→", "choose"], ["1-3", "pick"], ["↵", "next"], ["q", "quit"]],
  1: [["←→", "choose"], ["1-2", "pick"], ["↵", "save"], ["q", "back"]],
};

/** The chooser screen: exactly `h` lines of exactly `w` visible columns, in 24-bit color. */
type ScreenOpts = { w: number; h: number; phase: number; title?: string; /** The terminal draws images: the real mark goes in a reserved block of cells. */ img?: { cellW: number; cellH: number } };
export const setupScreen = (s: SetupState, o: ScreenOpts): string[] => setupGrid(s, o).lines();

/** The chooser drawn into a grid. Each card (title, panel, description) is written under its own tag, so tests can see overlap. */
export function setupGrid(s: SetupState, o: ScreenOpts): Grid {
  const { w, h, phase } = o;
  const g = new Grid(w, h, THEME.screen);
  const m = 2;

  // the title: the mark beside spaced letters where the terminal draws images, else the letters alone; a muted subtitle
  const words = cleanText(o.title ?? "GlassGames Studio").toUpperCase().split(/\s+/).filter(Boolean).map((x) => [...x].join(" ")).join("   ");
  const tall = h >= 26;
  const top = 1;
  const useImage = o.img !== undefined && h >= 30 && w >= 60;
  let tx = m;
  let row0 = top;
  let headEnd = top + 3;
  if (useImage) {
    const rows = Math.max(8, Math.min(16, h - 22));
    const mk = loadMark();
    const box = fitBox(mk.w, mk.h, rows, o.img!.cellW, o.img!.cellH);
    g.image = { x: m, y: top, cols: box.cols, rows };
    tx = m + box.cols + 3;
    row0 = top + Math.floor(rows / 2) - 1;
    headEnd = top + rows + 1;
  } else if (tall) {
    row0 = top + 1;
    headEnd = top + 5;
  }
  const n = Math.max(1, [...words].length - 1);
  [...words].forEach((ch, i) => ch !== " " && g.put(tx + i, row0, ch, { fg: mix(mix(COLORS.slate, COLORS.sage, i / n), COLORS.mint, shimmerAt(i / n, phase)), bold: true }));
  const sub = s.step === 0 ? "Pick how your workspace looks" : "50/50 beside you, or a full multi-terminal window?";
  g.put(tx, row0 + 2, sub.slice(0, Math.max(0, w - tx - 1)), { fg: THEME.muted });

  // the cards
  const items =
    s.step === 0
      ? LAYOUT_NAMES.map((nm) => ({ title: LAYOUTS[nm].title, blurb: LAYOUTS[nm].blurb, tree: LAYOUTS[nm].tree }))
      : WINDOW_MODES.map((md) => ({ ...WINDOW_TEXT[md], tree: windowTree(LAYOUT_NAMES[s.layout], md) }));
  const cur = s.step === 0 ? s.layout : s.window;
  const gap = 3;
  const maxW = s.step === 0 ? 64 : 84;
  const minW = s.step === 0 ? 22 : 26;
  const per = Math.floor((w - 2 * m - gap * (items.length - 1)) / items.length);
  const side = per >= minW;
  const shown = side ? items.map((_, i) => i) : [cur];
  const cw = side ? Math.min(per, maxW) : Math.max(8, Math.min(w - 2 * m, maxW));
  const total = shown.length * cw + gap * (shown.length - 1);
  const x0 = Math.max(0, Math.floor((w - total) / 2));
  const ch = Math.max(8, Math.min(40, h - headEnd - 8));
  shown.forEach((i, k) => {
    const x = x0 + k * (cw + gap);
    const on = i === cur;
    g.tag = `card${i}`;
    const title = fitText(`${on ? "▸" : " "} ${i + 1}  ${items[i].title}`, cw);
    g.put(x, headEnd, title, { fg: on ? COLORS.mint : THEME.dim, bold: on });
    drawCard(g, x, headEnd + 1, cw, ch, items[i].tree, { selected: on, phase });
    wrap(items[i].blurb, cw, 4).forEach((l, j) => g.put(x, headEnd + 2 + ch + j, l, { fg: on ? THEME.muted : THEME.dim }));
  });

  g.tag = undefined;
  // the key chips
  let kx = m;
  for (const [key, word] of KEYS[s.step]) {
    const chip = ` ${key} `;
    g.put(kx, h - 1, chip, { fg: THEME.panel, bg: THEME.muted, bold: true });
    g.put(kx + chip.length, h - 1, ` ${word}`, { fg: THEME.dim });
    kx += chip.length + word.length + 4;
  }
  return g;
}

const fitText = (t: string, width: number) => (width <= 0 ? "" : [...t].slice(0, width).join(""));

/** Run the chooser in this terminal; saves the choice. Resolves undefined if the person quit. */
export async function runSetup(file?: string): Promise<{ layout: LayoutName; window: WindowMode } | undefined> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("The setup chooser needs a terminal.");
  process.stdin.setRawMode(true);
  process.stdin.resume();
  const caps = await probeImages();
  process.stdin.setRawMode(false);
  process.stdin.pause();
  return new Promise((resolve) => {
    const { stdin, stdout } = process;
    let s = setupInit(loadSettings(file));
    const t0 = Date.now();
    const display = caps ? new MarkDisplay((x) => stdout.write(x), { w: caps.cellW, h: caps.cellH }) : undefined;
    const draw = () => {
      const ms = Date.now() - t0;
      const g = setupGrid(s, { w: stdout.columns || 80, h: stdout.rows || 24, phase: phaseAt(ms), ...(caps ? { img: { cellW: caps.cellW, cellH: caps.cellH } } : {}) });
      stdout.write("\x1b[H" + g.lines().map((l) => `${l}\x1b[K`).join("\n") + "\x1b[J");
      display?.update(g.image, ms);
    };
    const onData = (buf: Buffer) => {
      for (const k of parseKeys(buf.toString("utf8"))) s = setupKey(s, k);
      if (!s.done) return draw();
      clearInterval(timer);
      stdin.off("data", onData);
      stdout.off("resize", draw);
      stdin.setRawMode(false);
      stdin.pause();
      display?.clear();
      stdout.write("\x1b[?25h\x1b[?1049l");
      if (s.done === "quit") return resolve(undefined);
      const r = setupResult(s);
      saveSettings({ ...r, chosenAt: Date.now() }, file);
      resolve(r);
    };
    stdin.setRawMode(true);
    stdin.resume();
    stdout.write("\x1b[?1049h\x1b[?25l\x1b[2J");
    stdin.on("data", onData);
    stdout.on("resize", draw);
    const timer = setInterval(draw, 70);
    draw();
  });
}
