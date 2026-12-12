// The GlassGames workspace's colors and lettering: grey / green-slate with a shimmer that sweeps across the title.
// The mark itself is drawn only as an image, where the terminal can show one (mark.ts); elsewhere the title stands
// alone. (A half-block pixel copy of the hat drew here once, and read as a blocky mess in every terminal.)
// Pure: every function returns strings, nothing here touches the terminal.

export type RGB = readonly [number, number, number];

// A tasteful slate-green ramp: dark slate, green-slate, soft sage; the shimmer is a pale mint.
const RAMP: readonly RGB[] = [
  [0x3e, 0x4a, 0x47],
  [0x5f, 0x7a, 0x72],
  [0x8f, 0xb3, 0xa6],
];
const SHIMMER: RGB = [0xcf, 0xe6, 0xdc];
const CHEVRON: RGB = [0x9a, 0xa7, 0xa2];
const UNDERSCORE: RGB = [0x8f, 0xb3, 0xa6];

const clamp01 = (t: number) => Math.max(0, Math.min(1, t));
export const mix = (a: RGB, b: RGB, t: number): RGB => [0, 1, 2].map((i) => Math.round(a[i] + (b[i] - a[i]) * clamp01(t))) as unknown as RGB;
const fg = ([r, g, b]: RGB) => `\x1b[38;2;${r};${g};${b}m`;
export const RESET = "\x1b[0m";

/** Strip escape sequences, for measuring what a line shows. */
export const strip = (s: string) => s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, "");
/** Visible width in code points. */
export const visibleWidth = (s: string) => [...strip(s)].length;
/** Remove control characters (escape injection) from text that will be shown. */
export const cleanText = (s: string) => s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ");

export function ramp(t: number): RGB {
  const x = clamp01(t);
  return x < 0.5 ? mix(RAMP[0], RAMP[1], x * 2) : mix(RAMP[1], RAMP[2], x * 2 - 1);
}

/** The shimmer's strength at a diagonal position: a soft band that sweeps from the left to the right and rests a moment. */
export function shimmerAt(pos: number, phase: number): number {
  // phase 0..1 sweeps the band from before the left edge to after the right edge; pos is 0..1 along the diagonal.
  const center = -0.25 + phase * 1.5;
  const d = Math.abs(pos - center);
  return d > 0.22 ? 0 : (1 - d / 0.22) ** 2 * 0.85;
}

/** The sweep's phase at a time in ms: 2.4 s a sweep, with a rest between sweeps. */
export const phaseAt = (ms: number): number => Math.min(1, (ms % 3600) / 2400);

/** The prompt, a chevron and an underscore: the workspace's mark where no image can be drawn. */
export const promptMark = (): string => `\x1b[1m${fg(CHEVRON)}>${fg(UNDERSCORE)}_${RESET}`;

/** The title letter by letter along the ramp, with the shimmer passing over it. Clipped to `max` visible columns. */
export function titleLine(text: string, phase: number, max: number, color = true): string {
  const letters = [...cleanText(text).trim()].join(" ").replace(/ {2,}/g, "   ");
  const chars = [...letters].slice(0, Math.max(0, max));
  const n = Math.max(1, chars.length - 1);
  if (!color) return chars.join("");
  return chars.map((ch, i) => (ch === " " ? ch : `\x1b[1m${fg(mix(ramp(0.45 + 0.55 * (i / n)), SHIMMER, shimmerAt(i / n, phase)))}${ch}${RESET}`)).join("");
}

export const dim = (s: string) => `\x1b[2m${fg(CHEVRON)}${s}${RESET}`;
export const accent = (s: string) => `${fg(RAMP[2])}${s}${RESET}`;
export const bold = (s: string) => `\x1b[1m${s}${RESET}`;

export const COLORS = { dark: RAMP[0], slate: RAMP[1], sage: RAMP[2], mint: SHIMMER, grey: CHEVRON, amber: [0xe0, 0xb0, 0x5a] as RGB };
export const paint = (c: RGB, text: string) => `${fg(c)}${text}${RESET}`;
