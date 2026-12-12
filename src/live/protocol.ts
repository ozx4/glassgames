// The live stream: what a running game's dev build sends so people and agents can watch it from a terminal or the
// hub, frame by frame, with the game's own pixels and a little of its state.
//
// Format glassgames/live@1. The game listens on a TCP port on 127.0.0.1 (never on the network). Each viewer that
// connects gets newline-delimited JSON, one message per line:
//
//   {"type":"hello","format":"glassgames/live@1","name":"Example Game","w":256,"h":144,"fps":60,"palette":["#rrggbb",…],"clear":255}
//   {"type":"frame","tick":1200,"px":"<base64 raw-deflate of w*h palette indices, XOR the previous frame>","state":{…}}
//   {"type":"event","tick":1201,"text":"player 2 joined"}
//
// The first frame after a hello is XOR all zeros (that is, the whole picture). `state` is small, flat JSON the game
// chooses (seed, players, positions); viewers show it as is. A new hello (a resize, a new palette) starts over.
import zlib from "node:zlib";

export const LIVE_FORMAT = "glassgames/live@1";
export const MAX_LINE = 16 << 20;

export interface Hello {
  type: "hello";
  format: typeof LIVE_FORMAT;
  name: string;
  w: number;
  h: number;
  fps: number;
  palette: string[];
  clear?: number;
}
export interface FrameMsg {
  type: "frame";
  tick: number;
  px: string;
  state?: Record<string, unknown>;
}
export interface EventMsg {
  type: "event";
  tick: number;
  text: string;
}
export type LiveMsg = Hello | FrameMsg | EventMsg;

/** A game's text, for terminals: no control or invisible formatting characters. */
const safe = (s: string, max: number) => s.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, " ").slice(0, max);

/** Check one line from a game. Throws on anything malformed; a viewer drops the connection then. */
export function parseLive(line: string): LiveMsg {
  if (line.length > MAX_LINE) throw new Error("a message is too long");
  const m = JSON.parse(line) as Record<string, unknown>;
  if (m.type === "hello") {
    const ok =
      m.format === LIVE_FORMAT &&
      typeof m.name === "string" &&
      Number.isInteger(m.w) && (m.w as number) >= 1 && (m.w as number) <= 4096 &&
      Number.isInteger(m.h) && (m.h as number) >= 1 && (m.h as number) <= 4096 &&
      Number.isInteger(m.fps) && (m.fps as number) >= 1 && (m.fps as number) <= 240 &&
      Array.isArray(m.palette) && m.palette.length >= 1 && m.palette.length <= 255 && m.palette.every((c) => typeof c === "string" && /^#[0-9a-f]{6}$/i.test(c));
    if (!ok) throw new Error("a malformed hello");
    return { type: "hello", format: LIVE_FORMAT, name: safe(m.name as string, 80), w: m.w as number, h: m.h as number, fps: m.fps as number, palette: m.palette as string[], clear: Number.isInteger(m.clear) ? (m.clear as number) : 255 };
  }
  if (m.type === "frame" && Number.isInteger(m.tick) && typeof m.px === "string") {
    // State is a few flat values for people to read: capped, and its text cleaned.
    let state: Record<string, unknown> | undefined;
    if (m.state && typeof m.state === "object" && !Array.isArray(m.state)) {
      state = {};
      for (const [k, v] of Object.entries(m.state as Record<string, unknown>).slice(0, 16)) state[safe(k, 32)] = typeof v === "string" ? safe(v, 80) : typeof v === "number" || typeof v === "boolean" ? v : safe(JSON.stringify(v) ?? "", 80);
    }
    return { type: "frame", tick: m.tick as number, px: m.px, ...(state ? { state } : {}) };
  }
  if (m.type === "event" && Number.isInteger(m.tick) && typeof m.text === "string") return { type: "event", tick: m.tick as number, text: safe(m.text, 300) };
  throw new Error("an unknown message");
}

/** Keeps the current picture: applies each frame's XOR delta to the one before. */
export class LiveScreen {
  hello?: Hello;
  px?: Uint8Array;
  tick = 0;
  state?: Record<string, unknown>;
  events: string[] = [];

  apply(msg: LiveMsg): "hello" | "frame" | "event" {
    if (msg.type === "hello") {
      this.hello = msg;
      this.px = new Uint8Array(msg.w * msg.h);
      return "hello";
    }
    if (msg.type === "event") {
      this.events = [...this.events.slice(-4), msg.text];
      return "event";
    }
    if (!this.hello || !this.px) throw new Error("a frame before the hello");
    const size = this.hello.w * this.hello.h;
    const delta = zlib.inflateRawSync(Buffer.from(msg.px, "base64"), { maxOutputLength: size + 1 });
    if (delta.length !== size) throw new Error(`a frame of ${delta.length} bytes, not ${size}`);
    for (let i = 0; i < size; i++) this.px[i] ^= delta[i];
    this.tick = msg.tick;
    this.state = msg.state;
    return "frame";
  }
}

/** For a game: encode a frame against the previous one. */
export function encodeFrame(cur: Uint8Array, prev: Uint8Array): string {
  const delta = new Uint8Array(cur.length);
  for (let i = 0; i < cur.length; i++) delta[i] = cur[i] ^ prev[i];
  return zlib.deflateRawSync(delta, { level: 1 }).toString("base64");
}
