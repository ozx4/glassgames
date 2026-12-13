// Rex, the terminal the studio runs in, used as far as it reaches.
//
// Two ways to talk to it:
//
//   - Escape sequences, which reach whichever Rex shows the studio, even through SSH to the shared studio: the
//     studio's own status in Rex's tab and sidebar (OSC 7501, the Program Status Protocol), clickable links (OSC 8),
//     the person's clipboard (OSC 52), desktop notifications (OSC 777), and how to start the studio again after Rex
//     restarts (OSC 7577, the Program Resume Protocol, which Rex authenticates with a token it gives the terminal).
//   - The rex command line, on the computer the studio runs on when Rex runs it there ($REX_BLOCK names the studio's
//     pane): Claude Code opened beside the studio on a task, idea or bug, its live status (Claude Code reports its own
//     with OSC 7501), focus, and the studio pane's label.
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import { noteOpenedPane } from "../workspace/guard.ts";
import { blockIdIn } from "../workspace/layout.ts";

const CTRL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;
const seg = (s: string, max = 32) => s.replace(/[^A-Za-z0-9_.+-]/g, "-").slice(0, max);
const b64 = (s: string, max: number) => Buffer.from(Buffer.from(s.replace(CTRL, " ").trim(), "utf8").subarray(0, max).toString("utf8"), "utf8").toString("base64");

export type Status = "idle" | "working" | "done" | "blocked" | "error" | "clear";

/** The studio's status for Rex (Program Status Protocol): what it's doing, for Rex's tab and sidebar. */
export function osc7501(o: { state: Status; id?: string; progress?: number; title?: string; msg?: string; kind?: "permission" | "question" | "auth" }): string {
  const pairs = [`state=${o.state}`];
  if (o.id) pairs.push(`id=${seg(o.id, 64)}`);
  if (o.state !== "clear") {
    if (o.state === "blocked" && o.kind) pairs.push(`kind=${o.kind}`);
    if ((o.state === "working" || o.state === "blocked") && typeof o.progress === "number" && Number.isFinite(o.progress)) pairs.push(`progress=${Math.max(0, Math.min(100, Math.round(o.progress)))}`);
    pairs.push("app=glassgames-studio");
    if (o.title) pairs.push(`title=${b64(o.title, 192)}`);
    if (o.msg) pairs.push(`msg=${b64(o.msg, 2048)}`);
  }
  return `\x1b]7501;${pairs.join(":")}\x1b\\`;
}

/** A clickable link around text the studio already fitted to its place (only http(s) links to known places). */
export function osc8(url: string, text: string): string {
  if (!/^https:\/\/[\w.-]+(\/[\w./%?=&#~+@:-]*)?$/.test(url)) return text;
  return `\x1b]8;;${url}\x1b\\${text}\x1b]8;;\x1b\\`;
}

/** Put text on the person's clipboard (theirs, even through SSH). */
export const osc52 = (text: string) => `\x1b]52;c;${Buffer.from(text, "utf8").toString("base64")}\x1b\\`;

/** A desktop notification on the person's computer. */
export const notify = (title: string, body: string) => `\x1b]777;notify;${title.replace(/[;\u0000-\u001f\u007f-\u009f]/g, " ").slice(0, 80)};${body.replace(/[;\u0000-\u001f\u007f-\u009f]/g, " ").slice(0, 300)}\x1b\\`;

/** How to start the studio again after Rex restarts: a command Rex checks with the token it gave this terminal. */
export function osc7577(argv: string[], cwd: string, token = process.env.OSC7577_TOKEN): string | undefined {
  const tok = token?.trim();
  if (!tok || !argv.length || argv.some((a) => CTRL.test(a)) || !cwd.startsWith("/")) return undefined;
  const body = [`pid=${process.pid}`, `time=${Math.floor(Date.now() / 1000)}`, `argv=${argv.map((a) => Buffer.from(a, "utf8").toString("base64")).join(",")}`, `cwd=${Buffer.from(cwd, "utf8").toString("base64")}`].join(":");
  const seq = `\x1b]7577;${body}:mac=${crypto.createHash("sha256").update(`${body}:${tok}`, "utf8").digest("hex")}\x1b\\`;
  return Buffer.byteLength(seq) <= 2048 ? seq : undefined;
}

// ---------- the rex command line ----------

export interface AgentStatus {
  state: Exclude<Status, "clear"> | "gone";
  /** What it says it's doing, or what it waits for. */
  msg: string;
  kind?: string;
  progress?: number;
  updatedAt?: string;
}

type Exec = (args: string[]) => Promise<string>;
const rexBin = process.env.REX_BIN ?? "rex";
const run: Exec = (args) =>
  new Promise((resolve, reject) =>
    execFile(rexBin, args, { timeout: 8_000, maxBuffer: 16 << 20, encoding: "utf8" }, (err, stdout, stderr) =>
      err ? reject(new Error((stderr || err.message).trim().split("\n")[0].slice(0, 200))) : resolve(stdout),
    ),
  );

const BLOCK = /^block:[0-9a-f-]{36}$/;
const clean = (v: unknown, max: number) => (typeof v === "string" ? v.replace(CTRL, " ").slice(0, max) : "");

/** Claude Code's own status in a pane: the record it keeps for the whole session (no id), newest first. */
export function readStatus(raw: unknown): AgentStatus | undefined {
  const records = ((raw as { records?: unknown[] })?.records ?? []) as Record<string, unknown>[];
  const agent = records.filter((r) => /claude/i.test(String(r.effective_app ?? r.app ?? "")) && !r.id).sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)))[0] ?? records.filter((r) => !r.id)[0];
  if (!agent) return undefined;
  const state = String(agent.state);
  if (!["idle", "working", "done", "blocked", "error"].includes(state)) return undefined;
  return { state: state as AgentStatus["state"], msg: clean(agent.msg ?? agent.title, 200), ...(agent.kind ? { kind: clean(agent.kind, 20) } : {}), ...(typeof agent.progress === "number" ? { progress: agent.progress } : {}), ...(agent.updated_at ? { updatedAt: clean(agent.updated_at, 40) } : {}) };
}

/** A pane the studio opened, noted for its window's guard; a note that can't be written leaves the pane as it is. */
export function notePane(block: string): void {
  try {
    noteOpenedPane(block);
  } catch {
    // the pane stays open; only the guard might close it
  }
}

/** The pane `rex split --json` opened (block_ids[0], as everywhere else), noted for the window's guard. */
export function noteSplit(out: string, note: (block: string) => void = notePane): string | undefined {
  const block = blockIdIn(out);
  if (block) note(block);
  return block;
}

export class RexLocal {
  /** The studio's own pane. */
  readonly block: string;
  readonly #exec: Exec;
  /** Told of every pane the studio opens in its window, so the window's guard keeps it (src/workspace/guard.ts). */
  readonly #opened: (block: string) => void;

  constructor(block: string, exec: Exec = run, opened: (block: string) => void = notePane) {
    if (!BLOCK.test(block)) throw new Error("not a Rex pane");
    this.block = block;
    this.#exec = exec;
    this.#opened = opened;
  }

  /** The studio's pane when Rex runs it on this computer (and the rex command answers), else nothing. */
  static async here(exec: Exec = run): Promise<RexLocal | undefined> {
    const block = process.env.REX_BLOCK;
    if (!block || !BLOCK.test(block)) return undefined;
    try {
      await exec(["whoami", "--json"]);
      return new RexLocal(block, exec);
    } catch {
      return undefined;
    }
  }

  /** Open Claude Code beside the studio, briefed. Returns its pane. */
  async openClaude(o: { label: string; cwd: string; brief: string; where?: "below" | "right" | "tab" }): Promise<string> {
    const label = clean(o.label, 60) || "Claude";
    const cmd = ["--", "claude", o.brief];
    const args = o.where === "tab" ? ["window", "new", label, "-c", o.cwd, "--json", ...cmd] : ["split", "-b", this.block, `--split=${o.where ?? "below"}`, "--ratio", "55", `--label=${label}`, "-c", o.cwd, "--json", ...cmd];
    const out = JSON.parse(await this.#exec(args)) as { block_ids?: string[] };
    const block = out.block_ids?.[0];
    if (!block || !BLOCK.test(block)) throw new Error("Rex didn't say which pane it opened");
    if (o.where !== "tab") this.#opened(block);
    return block;
  }

  async status(block: string): Promise<AgentStatus> {
    if (!BLOCK.test(block)) throw new Error("not a Rex pane");
    try {
      return readStatus(JSON.parse(await this.#exec(["block", "call", "-b", block, "program_status"]))) ?? { state: "idle", msg: "" };
    } catch (e) {
      if (/not found/i.test((e as Error).message)) return { state: "gone", msg: "" };
      throw e;
    }
  }

  async focus(block: string): Promise<void> {
    if (!BLOCK.test(block)) throw new Error("not a Rex pane");
    await this.#exec(["api", "call", "-s", this.block, "session.focus_block", JSON.stringify({ block_id: block })]);
  }

  /** Name a pane, such as the studio's own after its tab. */
  async label(block: string, text: string): Promise<void> {
    if (!BLOCK.test(block)) throw new Error("not a Rex pane");
    await this.#exec(["api", "call", "-s", this.block, "session.set_block_label", JSON.stringify({ block_id: block, label: clean(text, 80) })]);
  }
}
