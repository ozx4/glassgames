// The studio's color themes. "slate" is the studio's own grey and green-slate; the others change the panels, the
// selection and the accent, and tint each tab's color toward the theme. Applied once at start, by mutating the studio's
// color table (src/studio/term.ts: C) and its tab table (src/studio/app.ts: THEME), so nothing else in the studio changes.

export const THEME_NAMES = ["slate", "midnight", "ember", "moss"] as const;
export type ThemeName = (typeof THEME_NAMES)[number];

export interface Palette {
  label: string;
  blurb: string;
  /** Overrides of the studio's base colors (C). Anything left out keeps the slate value. */
  base: Partial<Record<"ink" | "muted" | "dim" | "panel" | "well" | "accent" | "sel", string>>;
  /** Each tab's own color is mixed this far toward `tint` (0 leaves slate's colors as they are). */
  tint?: string;
  tintBy?: number;
}

export const PALETTES: Record<ThemeName, Palette> = {
  slate: { label: "Slate", blurb: "the studio's own grey and green-slate", base: {} },
  midnight: { label: "Midnight", blurb: "deep blue panels, cool light text", base: { panel: "#10172A", well: "#18223A", sel: "#243A6B", accent: "#6C8EF5", dim: "#5F6E91", muted: "#9FB0D6", ink: "#E6ECFA" }, tint: "#6C8EF5", tintBy: 0.18 },
  ember: { label: "Ember", blurb: "warm charcoal with copper light", base: { panel: "#1E1A19", well: "#2A2422", sel: "#5A3326", accent: "#E8955A", dim: "#7C6B64", muted: "#BBA79D", ink: "#F4EAE4" }, tint: "#E8955A", tintBy: 0.2 },
  moss: { label: "Moss", blurb: "forest green panels and soft gold", base: { panel: "#141C17", well: "#1C2820", sel: "#2C5236", accent: "#8CCB7A", dim: "#62786A", muted: "#A7BDAE", ink: "#E8F2EA" }, tint: "#8CCB7A", tintBy: 0.2 },
};

export const isThemeName = (v: unknown): v is ThemeName => typeof v === "string" && (THEME_NAMES as readonly string[]).includes(v);

/** A color between two, t of the way from a to b. */
export function mixHex(a: string, b: string, t: number): string {
  const p = (h: string) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
  const [x, y] = [p(a), p(b)];
  return `#${x.map((v, i) => Math.round(v + (y[i] - v) * Math.max(0, Math.min(1, t))).toString(16).padStart(2, "0")).join("")}`;
}

/** What a picker shows for a theme: its panel, accent and text colors. */
export const swatchOf = (name: ThemeName): string[] => {
  const b = { panel: "#171A22", accent: "#7792C6", ink: "#E8ECF4", ...PALETTES[name].base };
  return [b.panel, b.accent, b.ink];
};

/**
 * Apply a theme to the studio's tables. `colors` is the base table and `tabs` the per-tab table; both are changed in
 * place, from the values they had before the first call (so applying twice is the same as once).
 */
const originals = new WeakMap<object, string>();
export function applyTheme(name: ThemeName, colors: Record<string, string>, tabs: Record<string, { color: string }>): void {
  if (!originals.has(colors)) originals.set(colors, JSON.stringify({ colors, tabs: Object.fromEntries(Object.entries(tabs).map(([k, v]) => [k, v.color])) }));
  const first = JSON.parse(originals.get(colors)!) as { colors: Record<string, string>; tabs: Record<string, string> };
  Object.assign(colors, first.colors);
  for (const [k, v] of Object.entries(tabs)) v.color = first.tabs[k];
  const p = PALETTES[name];
  Object.assign(colors, p.base);
  if (p.tint) for (const v of Object.values(tabs)) v.color = mixHex(v.color, p.tint, p.tintBy ?? 0.15);
}
