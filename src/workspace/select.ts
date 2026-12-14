// The Coding Agent selector: a pure state machine over keys, and render functions that return lines.
import type { Choice } from "./agents.ts";
import { cleanText } from "./emblem.ts";

export type Key = "up" | "down" | "left" | "right" | "space" | "enter" | "esc" | "ctrl-c" | { char: string };

export interface SelState {
  choices: Choice[];
  index: number;
  /** What the person ticked; it only applies to an agent that has a bypass flag. */
  bypass: boolean;
  makeDefault: boolean;
  message: string;
  done?: "confirm" | "quit" | "install";
}

export interface Selection {
  agent: string;
  bypass: boolean;
  makeDefault: boolean;
}

export function initial(list: Choice[], pre: { agent?: string; bypass?: boolean; makeDefault?: boolean } = {}): SelState {
  let index = pre.agent ? list.findIndex((c) => c.spec.name === pre.agent && c.installed) : -1;
  if (index < 0) index = list.findIndex((c) => c.installed);
  return { choices: list, index: Math.max(0, index), bypass: pre.bypass === true, makeDefault: pre.makeDefault === true, message: "" };
}

export const canBypass = (s: SelState): boolean => s.choices[s.index].spec.bypassLabel !== undefined;
/** Bypass as it will apply: ticked, and the chosen agent has a flag for it. */
export const effectiveBypass = (s: SelState): boolean => s.bypass && canBypass(s);

export function result(s: SelState): Selection {
  return { agent: s.choices[s.index].spec.name, bypass: effectiveBypass(s), makeDefault: s.makeDefault };
}

function toggleBypass(s: SelState): SelState {
  if (!canBypass(s)) return { ...s, message: `${cleanText(s.choices[s.index].spec.label)} has no bypass mode.` };
  return { ...s, bypass: !s.bypass, message: "" };
}

export function press(s: SelState, key: Key): SelState {
  if (s.done) return s;
  if (key === "esc" || key === "ctrl-c") return { ...s, done: "quit" };
  if (key === "up" || key === "down") {
    const n = s.choices.length;
    return { ...s, index: (s.index + (key === "down" ? 1 : n - 1)) % n, message: "" };
  }
  if (key === "space") return toggleBypass(s);
  if (key === "enter") {
    const c = s.choices[s.index];
    if (!c.installed) return { ...s, message: `${cleanText(c.spec.label)} is not installed (no ${cleanText(c.spec.bin)} on PATH).` };
    return { ...s, done: "confirm", message: "" };
  }
  if (typeof key === "string") return s;
  const ch = key.char.toLowerCase();
  if (/^[1-9]$/.test(ch)) {
    const n = Number(ch) - 1;
    return n < s.choices.length ? press({ ...s, index: n, message: "" }, "enter") : s;
  }
  if (ch === "k") return press(s, "up");
  if (ch === "j") return press(s, "down");
  if (ch === "b") return toggleBypass(s);
  if (ch === "i") {
    const c = s.choices[s.index];
    if (c.spec.name === "none") return { ...s, message: "A shell is always there." };
    return c.installed ? { ...s, message: `${cleanText(c.spec.label)} is already installed.` } : { ...s, done: "install", message: "" };
  }
  if (ch === "d") return { ...s, makeDefault: !s.makeDefault, message: "" };
  if (ch === "q") return { ...s, done: "quit" };
  return s;
}

/**
 * Raw terminal input into keys. Arrows arrive as CSI A/B/C/D (with or without modifiers) or SS3 A/B/C/D; a terminal
 * running the Kitty keyboard protocol sends keys as CSI code;mods:event u (releases are ignored); mouse reports
 * (CSI < ... M/m) and every other escape sequence are skipped whole, so none of them can leave the selector stuck.
 */
export function parseKeys(input: string): Key[] {
  const out: Key[] = [];
  for (let i = 0; i < input.length; ) {
    const c = input[i];
    if (c === "\x1b") {
      const m = /^\x1b\[([0-9;:<=>?]*)([ -/]*)([@-~])/.exec(input.slice(i)) ?? /^\x1bO([@-~])/.exec(input.slice(i));
      if (!m) {
        if (i === input.length - 1) out.push("esc");
        i += i === input.length - 1 ? 1 : 2; // a lone escape, or Alt+key: skip both
        continue;
      }
      i += m[0].length;
      if (m.length === 2) {
        const dir = { A: "up", B: "down", C: "right", D: "left" }[m[1]];
        if (dir) out.push(dir as Key);
        continue;
      }
      const [params, , final] = [m[1], m[2], m[3]];
      if (/^[<=>?]/.test(params)) continue; // mouse and other private reports
      const fields = params.split(";");
      const event = Number((fields[1] ?? "").split(":")[1] ?? 1);
      if (event === 3) continue; // key release
      if (final === "u") {
        const code = Number(fields[0].split(":")[0]);
        const mods = Math.max(0, Number((fields[1] ?? "1").split(":")[0]) - 1);
        if (!Number.isFinite(code)) continue;
        if (code === 13 || code === 57414) out.push("enter");
        else if (code === 27) out.push("esc");
        else if (code === 32) out.push("space");
        else if (code === 99 && mods & 4) out.push("ctrl-c");
        else if (code >= 33 && code < 0x110000 && !(mods & 4) && !(mods & 2)) out.push({ char: String.fromCodePoint(code) });
        continue;
      }
      const dir = { A: "up", B: "down", C: "right", D: "left" }[final];
      if (dir) out.push(dir as Key);
      continue;
    }
    i++;
    if (c === "\x03") out.push("ctrl-c");
    else if (c === "\r" || c === "\n") out.push("enter");
    else if (c === " ") out.push("space");
    else if (c >= " " && c !== "\x7f") out.push({ char: c });
  }
  return out;
}

export const fit = (s: string, w: number) => {
  if (w <= 0) return "";
  const chars = [...s];
  return chars.length > w ? chars.slice(0, Math.max(0, w - 1)).join("") + "…" : s;
};
