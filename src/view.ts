// The asset viewer: a terminal pane that shows a source's sprites, animations and scenes the way a game editor's
// preview does, and redraws by itself when the art's code changes. Meant for a Rex pane beside a coding agent:
//
//   node src/view.ts [--config hub.json] [--source SOURCE_ID] [--open trooper/victory | scene/enabled] [--no-watch]
//   rex split -b "$REX_BLOCK" --split=right --ratio 50 -- ggd view --open slime/idle
//
// Keys: ↑↓ pick · ←→ step a frame · space play/pause · v plate · m face left · o onion skin · g ground
//       + − zoom · 0 fit · r rebuild · q quit
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { loadConfig } from "./config.ts";
import { defaultConfig } from "./self.ts";
import { lintAssets, type Finding } from "./core/lint.ts";
import { validateManifest } from "./manifest.ts";
import { RunError } from "./run.ts";
import { Sources } from "./sources.ts";
import { GROUNDS, animPicture, halfBlocks, kittyDelete, kittyDeleteAll, kittyShow, png, scenePicture, type Ground, type Pic } from "./view/draw.ts";
import { animBox, findItem, itemKey, loadAssets, sceneFrames, type Assets, type Item } from "./view/model.ts";

const IMAGE_ID = 4207;
const LIST_W = 28;
const out = process.stdout;
const inp = process.stdin;

// ---------- the terminal ----------

interface Caps {
  kitty: boolean;
  cellW: number;
  cellH: number;
}

/** Ask the terminal whether it shows Kitty images and how big a cell is, in pixels. */
function probe(): Promise<Caps> {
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

const at = (row: number, col: number) => `\x1b[${row + 1};${col + 1}H`;
const fit = (s: string, n: number) => (s.length > n ? `${s.slice(0, Math.max(0, n - 1))}…` : s.padEnd(n));
/** Cut a line with color codes to `n` visible characters, so it never wraps into the next row. */
function clip(s: string, n: number): string {
  if (visible(s) <= n) return s;
  let out = "";
  let seen = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "\x1b") {
      const end = s.indexOf("m", i);
      out += s.slice(i, end + 1);
      i = end;
      continue;
    }
    if (seen === n - 1) return `${out}…\x1b[0m`;
    out += s[i];
    seen++;
  }
  return out;
}
const visible = (s: string) => s.replace(/\x1b\[[\d;]*m/g, "").length;

// ---------- the viewer ----------

interface State {
  assets?: Assets;
  sel: number;
  variant: number;
  frame: number;
  playing: boolean;
  t: number;
  mirror: boolean;
  onion: boolean;
  ground: Ground;
  zoomDelta: number;
  status: string;
  commit: string;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const flag = (n: string) => (args.includes(n) ? args[args.indexOf(n) + 1] : undefined);
  if (!out.isTTY || !inp.isTTY) {
    console.error("The asset viewer needs a terminal. Run it in a Rex pane: rex split -b \"$REX_BLOCK\" --split=right -- node src/view.ts");
    process.exit(2);
  }
  const cfg = loadConfig(flag("--config") ?? defaultConfig());
  const src = cfg.sources.find((s) => s.id === (flag("--source") ?? cfg.sources[0]?.id));
  if (!src) {
    console.error("No such source in hub.json.");
    process.exit(2);
  }
  const sources = new Sources(cfg);
  const st: State = { sel: 0, variant: 0, frame: 0, playing: true, t: 0, mirror: false, onion: false, ground: "dark", zoomDelta: 0, status: "", commit: "" };

  inp.setRawMode(true);
  inp.resume();
  out.write("\x1b[?1049h\x1b[?25l\x1b[2J");
  const caps = await probe();
  const cleanup = () => {
    out.write(`${caps.kitty ? kittyDeleteAll() : ""}\x1b[0m\x1b[?25h\x1b[?1049l`);
    try {
      inp.setRawMode(false);
    } catch {
      // The terminal is already gone.
    }
  };
  process.on("exit", cleanup);

  let pngCache = new Map<string, Buffer>();
  let findings: Finding[] = [];
  const cur = (): Item | undefined => st.assets?.items[st.sel];

  // Layout: the list on the left, the preview to its right, the inspector under it, keys on the last row.
  const layout = () => {
    const cols = out.columns || 100;
    const rows = out.rows || 30;
    const px = LIST_W + 2;
    return { cols, rows, previewCol: px, previewRow: 2, previewCols: Math.max(10, cols - px - 1), previewRows: Math.max(4, rows - 10), infoRow: rows - 7 };
  };

  /** The biggest whole zoom that fits the preview area, moved by the user's +/−. */
  const zoomFor = (w: number, h: number) => {
    const L = layout();
    const areaW = caps.kitty ? L.previewCols * caps.cellW : L.previewCols;
    const areaH = caps.kitty ? L.previewRows * caps.cellH : L.previewRows * 2;
    const best = Math.max(1, Math.floor(Math.min(areaW / w, areaH / h)));
    // Scenes stream every frame: keep their pictures modest so the terminal keeps up.
    return Math.max(1, Math.min(best + st.zoomDelta, best, caps.kitty ? 12 : best));
  };

  const picture = (): { pic: Pic; key: string } | undefined => {
    const it = cur();
    const a = st.assets;
    if (!a || !it || it.kind === "header") return undefined;
    if (it.kind === "anim") {
      const box = animBox(it.anim);
      const zoom = zoomFor(box.w, box.h);
      const v = { variant: st.variant, frame: st.frame, zoom, mirror: st.mirror, onion: st.onion, ground: st.ground };
      return { pic: animPicture(a, it.anim, v), key: `${it.anim.key}|${v.variant}|${v.frame}|${zoom}|${+v.mirror}|${+v.onion}|${v.ground}` };
    }
    const s = it.scene;
    const zoom = Math.min(zoomFor(s.w, s.h), caps.kitty ? 4 : 99);
    return { pic: scenePicture(a, sceneFrames(s)[st.frame], s.w, s.h, zoom), key: `${s.key}|${st.frame}|${zoom}` };
  };

  const drawPreview = () => {
    const L = layout();
    const p = picture();
    if (!p) {
      if (caps.kitty) out.write(kittyDelete(IMAGE_ID));
      return;
    }
    if (caps.kitty) {
      let bytes = pngCache.get(p.key);
      if (!bytes) {
        bytes = png(p.pic);
        if (pngCache.size > 400) pngCache = new Map();
        pngCache.set(p.key, bytes);
      }
      const offCols = Math.max(0, Math.floor((L.previewCols * caps.cellW - p.pic.w) / 2 / caps.cellW));
      const offRows = Math.max(0, Math.floor((L.previewRows * caps.cellH - p.pic.h) / 2 / caps.cellH));
      out.write(`\x1b[?2026h${at(L.previewRow + offRows, L.previewCol + offCols)}${kittyShow(bytes, IMAGE_ID)}\x1b[?2026l`);
    } else {
      const lines = halfBlocks(p.pic);
      const offCols = Math.max(0, Math.floor((L.previewCols - p.pic.w) / 2));
      let s = "\x1b[?2026h";
      for (let r = 0; r < L.previewRows; r++) s += `${at(L.previewRow + r, L.previewCol)}\x1b[0m${" ".repeat(L.previewCols)}`;
      lines.slice(0, L.previewRows).forEach((line, r) => (s += `${at(L.previewRow + r, L.previewCol + offCols)}${line}`));
      out.write(`${s}\x1b[?2026l`);
    }
  };

  const drawText = () => {
    const L = layout();
    const a = st.assets;
    let s = "\x1b[?2026h\x1b[0m";
    const title = ` ${a?.name ?? src.name} · ${st.commit ? st.commit.replace(/^([0-9a-f]{7})[0-9a-f]*/, "$1") : "…"} · ${caps.kitty ? "pixels" : "half blocks"}${args.includes("--no-watch") ? "" : " · live"}`;
    s += `${at(0, 0)}\x1b[1;38;2;232;236;244;48;2;23;26;34m${fit(title, L.cols)}\x1b[0m`;
    // The list, scrolled to keep the pick in view.
    const items = a?.items ?? [];
    const listRows = L.rows - 3;
    const top = Math.max(0, Math.min(st.sel - Math.floor(listRows / 2), items.length - listRows));
    for (let r = 0; r < listRows; r++) {
      const it = items[top + r];
      let text = "";
      if (it?.kind === "header") text = `\x1b[38;2;163;171;186m${fit(` ${it.label}`, LIST_W)}`;
      else if (it) {
        const label = it.kind === "anim" ? it.anim.name : it.scene.name;
        text = top + r === st.sel ? `\x1b[1;38;2;13;15;21;48;2;119;146;198m${fit(`  ${label}`, LIST_W)}` : fit(`  ${label}`, LIST_W);
      } else text = " ".repeat(LIST_W);
      s += `${at(2 + r, 0)}${text}\x1b[0m`;
    }
    // The inspector.
    const it = cur();
    const lines: string[] = [];
    if (it?.kind === "anim") {
      const an = it.anim;
      const v = an.frames[Math.min(st.variant, an.frames.length - 1)];
      const f = v[st.frame % v.length];
      lines.push(`\x1b[1m${it.anim.groupName} · ${an.name}\x1b[0m   frame ${st.frame + 1}/${v.length} · ${Math.round(an.secs * 1000)} ms each · ${(an.secs * v.length).toFixed(2)} s · ${an.loop ? "loops" : "plays once in the game"}`);
      lines.push(`${f.w} × ${f.h} px, anchor (${f.ax}, ${f.ay}) · plate ${an.variants[Math.min(st.variant, an.variants.length - 1)]} (${st.variant + 1}/${an.variants.length})`);
      lines.push(`ground ${st.ground}${st.mirror ? " · facing left" : ""}${st.onion ? " · onion skin" : ""}${st.playing ? "" : " · paused"}`);
      const mine = findings.filter((f) => f.asset === an.key);
      const worst = mine.find((f) => f.level === "error") ?? mine.find((f) => f.level === "warn") ?? mine[0];
      lines.push(
        worst
          ? `${worst.level === "error" ? "\x1b[38;2;255;147;164m✗" : worst.level === "warn" ? "\x1b[38;2;238;203;106m!" : "\x1b[38;2;163;171;186m·"} ${worst.message}${worst.frames ? ` (frame ${worst.frames.join(", ")})` : ""}${mine.length > 1 ? ` · ${mine.length - 1} more` : ""}\x1b[0m`
          : "\x1b[38;2;125;204;150m✓ checks pass\x1b[0m",
      );
    } else if (it?.kind === "scene") {
      const sc = it.scene;
      lines.push(`\x1b[1m${sc.name}\x1b[0m   ${(st.frame / sc.fps).toFixed(2)} s · frame ${st.frame + 1}/${sc.count} · ${sc.fps} fps · ${sc.w} × ${sc.h}`);
      lines.push(sc.loopFrom ? `loops from ${(sc.loopFrom / sc.fps).toFixed(1)} s, like the game's players` : "loops from the start");
      lines.push(st.playing ? "" : "paused");
    }
    while (lines.length < 4) lines.push("");
    lines.push(st.status ? `\x1b[38;2;163;171;186m${st.status}` : "");
    for (let r = 0; r < 5; r++) s += `${at(L.infoRow + r, L.previewCol)}\x1b[0m${" ".repeat(L.previewCols)}${at(L.infoRow + r, L.previewCol)}${clip(lines[r] ?? "", L.previewCols)}\x1b[0m`;
    const keys = " ↑↓ pick · ←→ step · space play · v plate · m face left · o onion · g ground · +− zoom · r rebuild · q quit";
    s += `${at(L.rows - 1, 0)}\x1b[38;2;163;171;186;48;2;23;26;34m${fit(keys, L.cols)}\x1b[0m\x1b[?2026l`;
    out.write(s);
  };

  const redraw = () => {
    out.write("\x1b[2J");
    drawText();
    drawPreview();
  };

  const load = async (force: boolean) => {
    st.status = force ? "rebuilding from the source's code…" : "building…";
    drawText();
    try {
      const built = await sources.manifest(src.id, { force });
      const m = validateManifest(JSON.parse(zlib.gunzipSync(built.gz).toString("utf8")));
      const keep = itemKey(cur());
      const assets = loadAssets(m);
      st.assets = assets;
      findings = lintAssets(assets, m.palette);
      st.commit = built.commit;
      st.sel = findItem(assets.items, keep || flag("--open"));
      st.frame = 0;
      st.t = 0;
      pngCache = new Map();
      st.status = `built ${new Date(built.builtAt).toLocaleTimeString()} from ${built.commit.slice(0, 7)}${built.commit.includes("+") ? " with uncommitted changes" : ""}`;
    } catch (e) {
      st.status = e instanceof RunError ? `${e.message}: ${e.detail.slice(0, 200)}` : (e as Error).message;
    }
    redraw();
  };

  // Frames advance on the asset's own timing; only a changed frame is drawn.
  let last = performance.now();
  setInterval(() => {
    const now = performance.now();
    const dt = (now - last) / 1000;
    last = now;
    const it = cur();
    if (!st.playing || !it || it.kind === "header") return;
    st.t += dt;
    let f: number;
    if (it.kind === "anim") {
      // The preview repeats every animation; one that plays once in the game holds its last frame for a moment first.
      const n = it.anim.frames[0].length;
      const cycle = n * it.anim.secs + (it.anim.loop ? 0 : 0.6);
      f = Math.min(n - 1, Math.floor((st.t % cycle) / it.anim.secs));
    } else {
      const s = it.scene;
      f = Math.floor(st.t * s.fps);
      if (f >= s.count) {
        f = s.loopFrom + ((f - s.loopFrom) % (s.count - s.loopFrom));
        st.t = f / s.fps;
      }
    }
    if (f !== st.frame || !st.playing) {
      st.frame = f;
      drawPreview();
      drawText();
    }
  }, 1000 / 60);

  const frameCount = () => {
    const it = cur();
    return it?.kind === "anim" ? it.anim.frames[0].length : it?.kind === "scene" ? it.scene.count : 1;
  };
  const pick = (d: number) => {
    const items = st.assets?.items ?? [];
    let i = st.sel;
    do i += d;
    while (i >= 0 && i < items.length && items[i].kind === "header");
    if (i < 0 || i >= items.length) return;
    st.sel = i;
    st.frame = 0;
    st.t = 0;
    st.playing = true;
    st.variant = Math.min(st.variant, ((cur() as { anim?: { variants: string[] } }).anim?.variants.length ?? 1) - 1);
    redraw();
  };

  inp.on("data", (b: Buffer) => {
    const k = b.toString("latin1");
    const it = cur();
    if (k === "q" || k === "\x03") process.exit(0);
    else if (k === "\x1b[A" || k === "k") pick(-1);
    else if (k === "\x1b[B" || k === "j") pick(1);
    else if (k === "\x1b[C" || k === "\x1b[D") {
      st.playing = false;
      const n = frameCount();
      st.frame = (st.frame + (k === "\x1b[C" ? 1 : -1) + n) % n;
      st.t = it?.kind === "anim" ? st.frame * it.anim.secs : it?.kind === "scene" ? st.frame / it.scene.fps : 0;
      drawPreview();
      drawText();
    } else if (k === " ") {
      st.playing = !st.playing;
      drawText();
    } else if (k === "v" && it?.kind === "anim") {
      st.variant = (st.variant + 1) % it.anim.variants.length;
      drawPreview();
      drawText();
    } else if (k === "m" || k === "o" || k === "g") {
      if (k === "m") st.mirror = !st.mirror;
      if (k === "o") st.onion = !st.onion;
      if (k === "g") st.ground = GROUNDS[(GROUNDS.indexOf(st.ground) + 1) % GROUNDS.length];
      drawPreview();
      drawText();
    } else if (k === "+" || k === "=" || k === "-" || k === "0") {
      st.zoomDelta = k === "0" ? 0 : Math.min(0, st.zoomDelta + (k === "-" ? -1 : 1));
      redraw();
    } else if (k === "r") void load(true);
  });
  out.on("resize", () => {
    pngCache = new Map();
    redraw();
  });

  // Live: when the source's files change, build again (a moment after the last change).
  if (!args.includes("--no-watch")) {
    let timer: NodeJS.Timeout | undefined;
    const skip = /(^|[/\\])(\.git|node_modules|data|dist|build|bin|obj)([/\\]|$)/;
    try {
      fs.watch(src.repo, { recursive: true }, (_e, file) => {
        if (!file || skip.test(file)) return;
        clearTimeout(timer);
        timer = setTimeout(() => void load(true), 700);
      });
    } catch {
      st.status = "can't watch the source's folder; press r to rebuild";
    }
  }
  await load(false);
}

main().catch((e) => {
  out.write("\x1b[?25h\x1b[?1049l");
  console.error((e as Error).message);
  process.exit(1);
});
