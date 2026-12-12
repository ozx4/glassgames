// Watch a running game in a terminal: connects to its live stream (src/live/protocol.ts) and draws each frame with
// real pixels (Kitty graphics) or half blocks, with the game's state under it.
//
//   node src/live/view.ts [HOST:PORT]        (default 127.0.0.1:7777)
//   keys: s save the frame as PNG · p pause the picture · q quit
import fs from "node:fs";
import net from "node:net";
import { StringDecoder } from "node:string_decoder";
import os from "node:os";
import path from "node:path";
import { halfBlocks, kittyDeleteAll, kittyShow, png, scenePicture } from "../view/draw.ts";
import type { Assets } from "../view/model.ts";
import { LiveScreen, MAX_LINE, parseLive } from "./protocol.ts";

const out = process.stdout;
const inp = process.stdin;
const target = process.argv[2] ?? "127.0.0.1:7777";
const [host, portText] = target.includes(":") ? [target.slice(0, target.lastIndexOf(":")), target.slice(target.lastIndexOf(":") + 1)] : ["127.0.0.1", target];
const port = Number(portText);
if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
  process.stderr.write(`"${target}" isn't a game's address: give host:port, like 127.0.0.1:7777.\n`);
  process.exit(2);
}
const IMAGE_ID = 4208;

function probeKitty(): Promise<{ kitty: boolean; cellW: number; cellH: number }> {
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

async function main(): Promise<void> {
  if (!out.isTTY || !inp.isTTY) throw new Error("The live viewer needs a terminal.");
  inp.setRawMode(true);
  inp.resume();
  out.write("\x1b[?1049h\x1b[?25l\x1b[2J");
  const caps = await probeKitty();
  process.on("exit", () => out.write(`${caps.kitty ? kittyDeleteAll() : ""}\x1b[0m\x1b[?25h\x1b[?1049l`));
  const screen = new LiveScreen();
  let assets: Assets | undefined;
  let paused = false;
  let status = `connecting to ${host}:${port}…`;
  let frames = 0;
  let fps = 0;
  setInterval(() => ((fps = frames), (frames = 0)), 1000);

  const text = () => {
    const rows = out.rows || 30;
    const cols = out.columns || 100;
    const h = screen.hello;
    const stateLine = screen.state ? Object.entries(screen.state).map(([k, v]) => `${k} ${typeof v === "object" ? JSON.stringify(v) : String(v)}`).join(" · ") : "";
    const lines = [
      `\x1b[1m${h ? h.name : "live"}\x1b[0m  ${h ? `${h.w} × ${h.h} · tick ${screen.tick} · ${fps} fps shown` : ""}${paused ? " · paused" : ""}`,
      stateLine,
      ...screen.events.slice(-2).map((e) => `\x1b[38;2;163;171;186m${e}\x1b[0m`),
      `\x1b[38;2;163;171;186m${status}\x1b[0m`,
    ];
    let s = "\x1b[?2026h";
    lines.forEach((l, i) => (s += `\x1b[${rows - 5 + i};1H\x1b[0m\x1b[K${l.slice(0, cols * 3)}`));
    s += `\x1b[${rows};1H\x1b[38;2;163;171;186;48;2;23;26;34m${" s save PNG · p pause · q quit".padEnd(cols).slice(0, cols)}\x1b[0m\x1b[?2026l`;
    out.write(s);
  };

  const draw = () => {
    const h = screen.hello;
    if (!h || !screen.px || !assets || paused) return;
    const rows = (out.rows || 30) - 7;
    const cols = out.columns || 100;
    const zoom = caps.kitty ? Math.max(1, Math.min(6, Math.floor(Math.min((cols * caps.cellW) / h.w, (rows * caps.cellH) / h.h)))) : Math.max(1, Math.floor(Math.min(cols / h.w, (rows * 2) / h.h)));
    const pic = scenePicture(assets, screen.px, h.w, h.h, zoom);
    if (caps.kitty) out.write(`\x1b[?2026h\x1b[2;1H${kittyShow(png(pic), IMAGE_ID)}\x1b[?2026l`);
    else {
      let s = "\x1b[?2026h";
      halfBlocks(pic).slice(0, rows).forEach((l, i) => (s += `\x1b[${2 + i};1H${l}`));
      out.write(`${s}\x1b[?2026l`);
    }
    frames++;
  };

  const sock = net.connect({ host, port }, () => (status = `connected to ${host}:${port}`));
  // A character split across two packets is joined, not turned into two broken ones.
  const decoder = new StringDecoder("utf8");
  let buf = "";
  sock.on("data", (b) => {
    buf += decoder.write(b);
    if (buf.length > MAX_LINE * 2) return sock.destroy(new Error("the game sent too much without a line break"));
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      try {
        const msg = parseLive(line);
        const kind = screen.apply(msg);
        if (kind === "hello" && screen.hello) {
          const rgb = new Uint8Array(256 * 3);
          screen.hello.palette.forEach((hex, i) => {
            const n = parseInt(hex.slice(1), 16);
            rgb.set([(n >> 16) & 255, (n >> 8) & 255, n & 255], i * 3);
          });
          assets = { name: screen.hello.name, clear: screen.hello.clear ?? 255, rgb, colorNames: [], items: [] };
          out.write("\x1b[2J");
        }
        if (kind === "frame") draw();
      } catch (e) {
        status = `dropped the connection: ${(e as Error).message}`;
        sock.destroy();
      }
    }
  });
  sock.on("error", (e) => (status = `can't reach ${host}:${port}: ${e.message}`));
  sock.on("close", () => {
    if (!status.startsWith("dropped") && !status.startsWith("can't")) status = "the game closed the stream";
  });
  setInterval(text, 250);

  inp.on("data", (b: Buffer) => {
    const k = b.toString("latin1");
    if (k === "q" || k === "\x03") process.exit(0);
    if (k === "p") paused = !paused;
    if (k === "s" && screen.px && screen.hello && assets) {
      // A fresh private folder: never a predictable name someone else could have linked elsewhere.
      const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "live-")), `live-${screen.tick}.png`);
      fs.writeFileSync(file, png(scenePicture(assets, screen.px, screen.hello.w, screen.hello.h, 4)), { flag: "wx", mode: 0o600 });
      status = `saved ${file}`;
    }
  });
}

main().catch((e) => {
  out.write("\x1b[?25h\x1b[?1049l");
  console.error((e as Error).message);
  process.exit(1);
});
