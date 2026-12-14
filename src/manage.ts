// `ggd manage`: the host's management screen in a terminal (owner, 2026-12-13: "a thin management UI that supports all
// of these and settings like TerminalSOC has"). Invites, the join requests they bring, people, the studio, and the
// workspace's settings, on one screen; the Mac app's Manage window does the same with buttons. With --popout, inside
// Rex, it opens as a floating window over the workspace.
//
// Everything it shows or changes goes through `ggd host … --json` and `ggd settings`, so the screen holds no rules of
// its own: approving here is exactly `ggd host approve`. The state machine and the drawing are pure; the runtime at the
// bottom drives a real terminal.
import { cleanText } from "./workspace/emblem.ts";
import { SETTING_KEYS, type Settings } from "./workspace/saved.ts";

export const SECTIONS = ["requests", "invites", "people", "studio", "settings"] as const;
export type Section = (typeof SECTIONS)[number];
const TITLES: Record<Section, string> = { requests: "Join requests", invites: "Invites", people: "People", studio: "Studio", settings: "Settings" };

export interface Request {
  id: string;
  kind: "person" | "machine";
  login?: string;
  name?: string;
  machine: string;
  os?: string;
  tags?: string[];
  role: string;
  check: string;
  at: number;
}
export interface Invite {
  id: string;
  role: string;
  expires?: number;
  link?: boolean;
}
export interface Data {
  requests: Request[];
  invites: Invite[];
  people: Record<string, string>;
  status: string[];
  settings: Settings;
  /** The code just made: shown in full once, then only its id. */
  fresh?: { code: string; line: string; prompt: string };
  hosting: boolean;
}

export interface ManageState {
  section: Section;
  index: number;
  /** The role a new code or an approval gives. */
  role: "dev" | "viewer";
  message: string;
  /** Asking before a removal or a denial: the key that confirms. */
  confirm?: { what: string; act: Action };
}

export type Action =
  | { kind: "approve"; id: string; role: string }
  | { kind: "deny"; id: string }
  | { kind: "invite"; role: string }
  | { kind: "revoke"; id: string }
  | { kind: "remove"; login: string }
  | { kind: "setting"; key: string; value: string }
  | { kind: "quit" };

export type Key = "up" | "down" | "left" | "right" | "tab" | "enter" | "esc" | { char: string };

const rows = (s: ManageState, d: Data): number => {
  switch (s.section) {
    case "requests": return d.requests.length;
    case "invites": return d.invites.length;
    case "people": return Object.keys(d.people).length;
    case "settings": return SETTING_KEYS.length;
    default: return 0;
  }
};

const LAYOUTS = ["minimal", "standard", "verbose"];
const WINDOWS = ["half", "full"];

/** The next value of a setting when Enter is pressed on it. */
export function nextSetting(key: string, v: Settings): string {
  const cur = (v as Record<string, unknown>)[key];
  if (key === "layout") return LAYOUTS[(LAYOUTS.indexOf(String(cur ?? "minimal")) + 1) % LAYOUTS.length];
  if (key === "window") return WINDOWS[(WINDOWS.indexOf(String(cur ?? "half")) + 1) % WINDOWS.length];
  if (key === "agent") return cur ? "none" : "claude";
  if (key === "ownWindows") return cur === false ? "true" : "false";
  return cur === true ? "false" : "true";
}

/** One key: a new state, and maybe something to do. */
export function manageKey(s: ManageState, d: Data, k: Key): { state: ManageState; act?: Action } {
  const n = rows(s, d);
  if (s.confirm) {
    if (typeof k === "object" && (k.char === "y" || k.char === "Y")) return { state: { ...s, confirm: undefined }, act: s.confirm.act };
    return { state: { ...s, confirm: undefined, message: "Left as it was." } };
  }
  const move = (section: Section): ManageState => ({ ...s, section, index: 0, message: "" });
  if (k === "tab" || k === "right") return { state: move(SECTIONS[(SECTIONS.indexOf(s.section) + 1) % SECTIONS.length]) };
  if (k === "left") return { state: move(SECTIONS[(SECTIONS.indexOf(s.section) + SECTIONS.length - 1) % SECTIONS.length]) };
  if (k === "up") return { state: { ...s, index: Math.max(0, s.index - 1) } };
  if (k === "down") return { state: { ...s, index: Math.min(Math.max(0, n - 1), s.index + 1) } };
  if (k === "esc") return { state: s, act: { kind: "quit" } };
  const ch = typeof k === "object" ? k.char : k === "enter" ? "\r" : "";
  if (ch === "q") return { state: s, act: { kind: "quit" } };
  if (/^[1-5]$/.test(ch)) return { state: move(SECTIONS[Number(ch) - 1]) };
  if (ch === "r" && s.section !== "invites") return { state: { ...s, role: s.role === "dev" ? "viewer" : "dev" } };
  const req = s.section === "requests" ? d.requests[s.index] : undefined;
  if (req && (ch === "a" || ch === "\r")) return { state: s, act: { kind: "approve", id: req.id, role: s.role } };
  if (req && ch === "x") return { state: { ...s, confirm: { what: `Turn down ${req.login ?? req.machine}?`, act: { kind: "deny", id: req.id } } } };
  if (s.section === "invites" && ch === "n") return { state: s, act: { kind: "invite", role: s.role } };
  if (s.section === "invites" && ch === "v") return { state: { ...s, role: s.role === "dev" ? "viewer" : "dev" } };
  const inv = s.section === "invites" ? d.invites[s.index] : undefined;
  if (inv && ch === "x") return { state: { ...s, confirm: { what: `Revoke invite ${inv.id}?`, act: { kind: "revoke", id: inv.id } } } };
  const login = s.section === "people" ? Object.keys(d.people)[s.index] : undefined;
  if (login && ch === "x") return { state: { ...s, confirm: { what: `Remove ${login}? They can't come in again until added.`, act: { kind: "remove", login } } } };
  const key = s.section === "settings" ? SETTING_KEYS[s.index] : undefined;
  if (key && (ch === "\r" || ch === " ")) return { state: s, act: { kind: "setting", key, value: nextSetting(key, d.settings) } };
  return { state: s };
}

const ago = (now: number, at: number): string => {
  const m = Math.max(0, Math.round((now - at) / 60));
  return m < 1 ? "just now" : m < 60 ? `${m} min ago` : `${Math.round(m / 60)} h ago`;
};
const fit = (t: string, w: number): string => ([...t].length > w ? `${[...t].slice(0, Math.max(0, w - 1)).join("")}…` : t);

const SETTING_LABELS: Record<string, string> = { layout: "Layout", window: "Window", agent: "Default agent", bypass: "Bypass permissions", default: "Start the default agent at once", ownWindows: "Keep other tools' panes out" };
const settingValue = (key: string, v: Settings): string => {
  const x = (v as Record<string, unknown>)[key];
  if (key === "window") return x === "full" ? "its own window" : "beside you";
  if (key === "agent") return x ? String(x) : "none (choose each time)";
  if (key === "ownWindows") return x === false ? "off" : "on";
  if (key === "layout") return String(x ?? "minimal");
  return x === true ? "on" : "off";
};

/** The screen: `h` lines, each at most `w` visible columns, plain text (the runtime adds the colors). */
export function manageScreen(s: ManageState, d: Data, o: { w: number; h: number; now: number }): string[] {
  const w = Math.max(20, o.w);
  const out: string[] = [];
  out.push(fit("GlassGames  ·  manage the studio", w));
  out.push(fit(SECTIONS.map((x, i) => (x === s.section ? `[${i + 1} ${TITLES[x]}]` : ` ${i + 1} ${TITLES[x]} `)).join(" "), w));
  out.push("");
  if (!d.hosting && s.section !== "settings") out.push(fit("This computer doesn't host a studio (ggd setup --host makes one). Settings still work.", w));
  else if (s.section === "requests") {
    if (!d.requests.length) out.push(fit("Nobody is waiting. Share an invite code to bring someone in (2 Invites, then n).", w));
    d.requests.forEach((r, i) => {
      const who = r.kind === "person" ? `${cleanText(r.login ?? "")}${r.name && r.name !== r.login ? ` (${cleanText(r.name)})` : ""} on ${cleanText(r.machine)}` : `machine ${cleanText(r.machine)} (${(r.tags ?? []).join(", ")})`;
      out.push(fit(`${i === s.index ? "▸" : " "} ${who}${r.os ? `, ${cleanText(r.os)}` : ""}  ·  wants ${r.role}  ·  check ${r.check}  ·  ${ago(o.now, r.at)}`, w));
    });
    out.push("", fit(`a approve as ${s.role} · r switch role · x turn down`, w));
  } else if (s.section === "invites") {
    if (d.fresh) out.push(fit(`New code: ${d.fresh.code}`, w), fit(`  They run: ${d.fresh.line}`, w), fit(`  Or paste into their agent: ${d.fresh.prompt}`, w), "");
    if (!d.invites.length) out.push(fit("No invites waiting.", w));
    d.invites.forEach((v, i) => out.push(fit(`${i === s.index ? "▸" : " "} ${v.id}  ${v.role}  ${v.link ? "Tailscale link" : v.expires ? `code, good for ${Math.max(1, Math.round((v.expires - o.now) / 3600))} more hours` : "code"}`, w)));
    out.push("", fit(`n new ${s.role} code · v switch role · x revoke`, w));
  } else if (s.section === "people") {
    const all = Object.entries(d.people);
    if (!all.length) out.push(fit("Nobody may join yet.", w));
    all.forEach(([l, r], i) => out.push(fit(`${i === s.index ? "▸" : " "} ${cleanText(l)}  ${r}`, w)));
    out.push("", fit("x remove", w));
  } else if (s.section === "studio") {
    for (const l of d.status.length ? d.status : ["No status yet."]) out.push(fit(cleanText(l), w));
  } else {
    SETTING_KEYS.forEach((k, i) => out.push(fit(`${i === s.index ? "▸" : " "} ${SETTING_LABELS[k].padEnd(32)} ${settingValue(k, d.settings)}`, w)));
    out.push("", fit("↵ change", w));
  }
  out.push("");
  if (s.confirm) out.push(fit(`${s.confirm.what} y to confirm, any other key to leave it.`, w));
  else if (s.message) out.push(fit(cleanText(s.message), w));
  out.push(fit("←→ or 1-5 section · ↑↓ choose · q close", w));
  return out.slice(0, Math.max(1, o.h));
}

// ---------- the runtime ----------

export interface ManageDeps {
  /** `ggd host … --json` (or `ggd settings … --json`): its JSON, or it throws with the reason. */
  host: (pos: string[], o?: Record<string, unknown>) => Promise<Record<string, unknown>>;
  settings: (pos: string[]) => Settings;
  hosting: () => boolean;
}

export async function loadData(d: ManageDeps, fresh?: Data["fresh"]): Promise<Data> {
  const hosting = d.hosting();
  const get = async (pos: string[]): Promise<Record<string, unknown>> => (hosting ? await d.host(pos).catch(() => ({})) : {});
  const [req, inv, ppl, st] = await Promise.all([get(["requests"]), get(["invite", "list"]), get(["people", "list"]), get(["status"])]);
  const status = Object.entries(st).filter(([, v]) => typeof v !== "object" || v === null).map(([k, v]) => `${k}: ${String(v)}`);
  return { hosting, requests: (req.requests as Request[]) ?? [], invites: (inv.invites as Invite[]) ?? [], people: (ppl.people as Record<string, string>) ?? {}, status, settings: d.settings([]), ...(fresh ? { fresh } : {}) };
}

/** Do an action; the message to show. */
export async function act(d: ManageDeps, a: Exclude<Action, { kind: "quit" }>): Promise<{ message: string; fresh?: Data["fresh"] }> {
  try {
    if (a.kind === "approve") return { message: `Approved: ${String(((await d.host(["approve", a.id], { role: a.role })).approved as { key?: string })?.key ?? a.id)} may join as ${a.role}.` };
    if (a.kind === "deny") return (await d.host(["deny", a.id]), { message: "Turned down." });
    if (a.kind === "revoke") return (await d.host(["invite", "revoke", a.id]), { message: `Revoked ${a.id}.` });
    if (a.kind === "remove") return (await d.host(["people", "remove", a.login]), { message: `${a.login} may no longer join.` });
    if (a.kind === "setting") return (d.settings(["set", a.key, a.value]), { message: `${SETTING_LABELS[a.key] ?? a.key}: changed.` });
    const made = (await d.host(["invite", a.role])).invite as { code: string; line: string; prompt: string };
    return { message: "Made a code: send it to the one person it is for.", fresh: { code: made.code, line: made.line, prompt: made.prompt } };
  } catch (e) {
    return { message: `Couldn't do that: ${(e as Error).message.split("\n")[0]}` };
  }
}

export function parseManageKeys(input: string): Key[] {
  const out: Key[] = [];
  for (let i = 0; i < input.length; i++) {
    const rest = input.slice(i);
    const esc = [["\x1b[A", "up"], ["\x1b[B", "down"], ["\x1b[C", "right"], ["\x1b[D", "left"]].find(([seq]) => rest.startsWith(seq));
    if (esc) {
      out.push(esc[1] as Key);
      i += esc[0].length - 1;
    } else if (rest[0] === "\x1b") out.push("esc");
    else if (rest[0] === "\t") out.push("tab");
    else if (rest[0] === "\r" || rest[0] === "\n") out.push("enter");
    else if (rest[0] === "\x03") out.push({ char: "q" });
    else out.push({ char: rest[0] });
  }
  return out;
}

export async function runManage(d: ManageDeps): Promise<number> {
  const { stdin, stdout } = process;
  if (!stdin.isTTY || !stdout.isTTY) throw new Error("ggd manage needs a terminal. For an agent: ggd host requests, approve, deny and invite (with --json).");
  let s: ManageState = { section: "requests", index: 0, role: "dev", message: "" };
  let data = await loadData(d);
  if (!data.requests.length) s = { ...s, section: data.hosting ? "invites" : "settings" };
  const draw = () => {
    const lines = manageScreen(s, data, { w: stdout.columns || 80, h: stdout.rows || 24, now: Math.floor(Date.now() / 1000) });
    stdout.write(`\x1b[H${lines.map((l, i) => (i === 0 ? `\x1b[1m${l}\x1b[0m` : l)).map((l) => `${l}\x1b[K`).join("\n")}\x1b[J`);
  };
  stdout.write("\x1b[?1049h\x1b[?25l");
  stdin.setRawMode(true);
  stdin.resume();
  let busy = false;
  const refresh = setInterval(async () => {
    if (busy) return;
    data = await loadData(d, data.fresh).catch(() => data);
    draw();
  }, 3_000);
  draw();
  return new Promise((resolve) => {
    const done = () => {
      clearInterval(refresh);
      stdin.off("data", onData);
      stdin.setRawMode(false);
      stdin.pause();
      stdout.write("\x1b[?25h\x1b[?1049l");
      resolve(0);
    };
    const onData = async (buf: Buffer) => {
      for (const k of parseManageKeys(buf.toString("utf8"))) {
        const r = manageKey(s, data, k);
        s = r.state;
        if (r.act?.kind === "quit") return done();
        if (r.act) {
          busy = true;
          const res = await act(d, r.act);
          data = await loadData(d, res.fresh ?? data.fresh).catch(() => data);
          s = { ...s, message: res.message, index: Math.min(s.index, Math.max(0, rows(s, data) - 1)) };
          busy = false;
        }
      }
      draw();
    };
    stdin.on("data", onData);
  });
}
