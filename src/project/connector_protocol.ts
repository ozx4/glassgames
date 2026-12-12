// Work connectors, protocol 1 (docs/spec/work-connectors.md): the manifest a connector ships, the JSON lines the hub
// and a connector exchange, and the redaction that keeps credentials out of anything that comes back. Pure parsing
// and checking: nothing here starts a process (that is connector.ts).
import { isConnectorId } from "./ids.ts";

export const PROTOCOL = 1;
/** The longest line either side may write, in bytes. */
export const MAX_LINE = 1 << 20;

export const COMMANDS = ["spec", "check", "list", "claim", "release", "move", "open"] as const;
export type Command = (typeof COMMANDS)[number];
/** Commands that change nothing, so the hub may run one again after a failure that says it's worth it. */
export const READ_ONLY: ReadonlySet<Command> = new Set(["spec", "check", "list"]);
export const DEFAULT_TIMEOUT_S = 30;
export const MAX_TIMEOUT_S = 300;

export interface Manifest {
  protocol: number;
  name: string;
  version: string;
  title?: string;
  description?: string;
  author?: string;
  license?: string;
  /** What to run, as an argument list, from the connector's folder: "node" (the hub's own) or a file inside it. */
  entry: string[];
  /** The work commands it implements (spec is always there), each with its time limit. */
  commands: Partial<Record<Command, { timeout_s?: number }>>;
  config_schema?: ConfigSchema;
  credentials?: { name: string; required?: boolean; description?: string }[];
}

export interface ConfigSchema {
  type: "object";
  required?: string[];
  additionalProperties?: boolean;
  properties?: Record<string, { type?: "string" | "number" | "integer" | "boolean" | "array" | "object"; enum?: unknown[]; maxLength?: number; description?: string; default?: unknown }>;
}

const SEMVER = /^\d+\.\d+\.\d+([-+][0-9A-Za-z.-]+)?$/;
const CRED_NAME = /^[a-z][a-z0-9_]{0,31}$/;
const PROP_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const CONTROL = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Read and check a manifest; the error names every problem at once. */
export function parseManifest(text: string): Manifest {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new Error(`connector.json is not JSON: ${(e as Error).message}`);
  }
  if (!isObj(raw)) throw new Error("connector.json must be a JSON object");
  const errs: string[] = [];
  const text1 = (k: string, max: number) => {
    if (raw[k] !== undefined && (typeof raw[k] !== "string" || (raw[k] as string).length > max || CONTROL.test(raw[k] as string))) errs.push(`${k} must be plain text of at most ${max} characters`);
  };
  if (raw.protocol !== PROTOCOL) errs.push(`protocol must be ${PROTOCOL} (this hub speaks protocol ${PROTOCOL})`);
  if (!isConnectorId(raw.name)) errs.push("name must be 2 to 24 lowercase letters, digits and dashes, starting with a letter, and not a name ids or refs use (task, ion, repo, ...)");
  if (typeof raw.version !== "string" || !SEMVER.test(raw.version)) errs.push("version must be semver (1.2.3)");
  for (const k of ["title", "author", "license"]) text1(k, 100);
  text1("description", 500);
  const entry = raw.entry;
  if (!Array.isArray(entry) || entry.length < 1 || entry.length > 8 || !entry.every((a) => typeof a === "string" && a.length > 0 && a.length <= 200 && !CONTROL.test(a))) errs.push("entry must be 1 to 8 non-empty arguments");
  else if (entry[0] !== "node" && !/^[\w][\w./-]{0,199}$/.test(entry[0] as string)) errs.push('entry[0] must be "node" or a file inside the connector\'s folder (no leading "/" or "..")');
  else if ((entry[0] as string).split("/").includes("..")) errs.push('entry[0] must not contain ".."');
  const commands = raw.commands;
  if (!isObj(commands)) errs.push("commands must be an object");
  else {
    if (!isObj(commands.list)) errs.push("commands.list is required: a connector that can't list work has nothing to show");
    for (const [c, lim] of Object.entries(commands)) {
      if (!(COMMANDS as readonly string[]).includes(c) || c === "spec") errs.push(`commands.${c} is not one a connector declares (${COMMANDS.filter((x) => x !== "spec").join(", ")}; spec is always there)`);
      else if (!isObj(lim) || (lim.timeout_s !== undefined && !(Number.isInteger(lim.timeout_s) && (lim.timeout_s as number) >= 1 && (lim.timeout_s as number) <= MAX_TIMEOUT_S))) errs.push(`commands.${c} must be an object, with timeout_s a whole number from 1 to ${MAX_TIMEOUT_S}`);
    }
  }
  errs.push(...schemaErrors(raw.config_schema));
  if (raw.credentials !== undefined) {
    const names = new Set<string>();
    if (!Array.isArray(raw.credentials) || raw.credentials.length > 16) errs.push("credentials must be a list of at most 16");
    else
      for (const c of raw.credentials as unknown[]) {
        if (!isObj(c) || typeof c.name !== "string" || !CRED_NAME.test(c.name) || names.has(c.name)) errs.push("each credential needs a distinct name (lowercase letters, digits, _)");
        else names.add(c.name);
      }
  }
  if (errs.length) throw new Error(`connector.json: ${errs.join("; ")}`);
  return raw as unknown as Manifest;
}

function schemaErrors(s: unknown): string[] {
  if (s === undefined) return [];
  if (!isObj(s) || s.type !== "object") return ['config_schema must be an object schema ({"type":"object",...})'];
  const errs: string[] = [];
  if (s.required !== undefined && (!Array.isArray(s.required) || !s.required.every((r) => typeof r === "string"))) errs.push("config_schema.required must be a list of names");
  if (s.additionalProperties !== undefined && typeof s.additionalProperties !== "boolean") errs.push("config_schema.additionalProperties must be true or false");
  const props = s.properties ?? {};
  if (!isObj(props)) return [...errs, "config_schema.properties must be an object"];
  for (const [k, p] of Object.entries(props)) {
    if (!PROP_NAME.test(k) || !isObj(p)) errs.push(`config_schema.properties.${k} is not a valid property`);
    else if (p.type !== undefined && !["string", "number", "integer", "boolean", "array", "object"].includes(String(p.type))) errs.push(`config_schema.properties.${k}.type is not one of string, number, integer, boolean, array, object`);
  }
  return errs;
}

/** What is wrong with `config` for the manifest's schema (type, required, enum, length, unknown names); empty when it fits. */
export function configErrors(schema: ConfigSchema | undefined, config: Record<string, unknown>): string[] {
  if (!schema) return Object.keys(config).length ? ["this connector takes no config"] : [];
  const errs: string[] = [];
  const props = schema.properties ?? {};
  for (const r of schema.required ?? []) if (config[r] === undefined) errs.push(`${r} is required`);
  for (const [k, v] of Object.entries(config)) {
    const p = Object.hasOwn(props, k) ? props[k] : undefined;
    if (!p) {
      if (schema.additionalProperties !== true) errs.push(`${k} isn't a setting of this connector`);
      continue;
    }
    const type = Array.isArray(v) ? "array" : v === null ? "null" : typeof v;
    const fits = p.type === undefined || type === p.type || (p.type === "integer" && Number.isInteger(v));
    if (!fits) errs.push(`${k} must be ${p.type}`);
    else if (p.enum && !p.enum.includes(v)) errs.push(`${k} must be one of ${p.enum.map(String).join(", ")}`);
    else if (typeof v === "string" && v.length > (p.maxLength ?? 1000)) errs.push(`${k} is too long`);
  }
  return errs;
}

// ---------- frames ----------

/** Hub → connector: one line, the first and only. */
export interface StartFrame {
  t: "start";
  protocol: number;
  command: Command;
  job_id: string;
  /** When the hub gives up and kills the process (ISO time). */
  deadline: string;
  config: Record<string, unknown>;
  /** Secrets, by the names the manifest declares. They exist nowhere else: not in the environment, not in a file. */
  credentials: Record<string, string>;
  input: Record<string, unknown>;
}

/** Connector → hub. */
export type ConnectorFrame =
  | { t: "log"; level?: "debug" | "info" | "warn" | "error"; msg: string }
  | { t: "result"; [k: string]: unknown }
  | { t: "error"; code?: string; message: string; retryable?: boolean };

export type ReadEvent = { kind: "frame"; frame: ConnectorFrame } | { kind: "noise"; line: string } | { kind: "oversize"; bytes: number };

export const encodeStart = (f: StartFrame): string => `${JSON.stringify(f)}\n`;

/**
 * Splits output into lines and lines into frames. It holds at most one partial line, never more than the cap: a line
 * past the cap is reported once and the rest of it dropped. A line that isn't a frame is noise, which the host logs
 * (a stray print can't break a job).
 */
export class FrameReader {
  #buf = "";
  #bytes = 0;
  #skipping = false;
  readonly #max: number;

  constructor(maxBytes = MAX_LINE) {
    this.#max = maxBytes;
  }

  push(chunk: Buffer | string): ReadEvent[] {
    const out: ReadEvent[] = [];
    const text = typeof chunk === "string" ? chunk : this.#decode(chunk);
    let rest = text;
    for (;;) {
      const nl = rest.indexOf("\n");
      if (nl < 0) {
        if (this.#skipping) return out;
        this.#buf += rest;
        if (Buffer.byteLength(this.#buf) > this.#max) {
          out.push({ kind: "oversize", bytes: Buffer.byteLength(this.#buf) });
          this.#buf = "";
          this.#skipping = true;
        }
        return out;
      }
      const piece = rest.slice(0, nl);
      rest = rest.slice(nl + 1);
      if (this.#skipping) {
        this.#skipping = false;
        continue;
      }
      const line = this.#buf + piece;
      this.#buf = "";
      if (Buffer.byteLength(line) > this.#max) {
        out.push({ kind: "oversize", bytes: Buffer.byteLength(line) });
        continue;
      }
      const ev = parseLine(line);
      if (ev) out.push(ev);
    }
  }

  /** An unterminated last line still counts. */
  end(): ReadEvent[] {
    if (this.#skipping || !this.#buf) return [];
    const ev = parseLine(this.#buf);
    this.#buf = "";
    return ev ? [ev] : [];
  }

  // A multi-byte character can be cut between two chunks; decoding as a stream keeps it whole.
  #decoder = new TextDecoder("utf-8", { fatal: false });
  #decode(b: Buffer): string {
    this.#bytes += b.length;
    return this.#decoder.decode(b, { stream: true });
  }
  get bytesRead(): number {
    return this.#bytes;
  }
}

const LEVELS = new Set(["debug", "info", "warn", "error"]);

function parseLine(line: string): ReadEvent | undefined {
  const s = line.trim();
  if (!s) return undefined;
  let v: unknown;
  try {
    v = JSON.parse(s);
  } catch {
    return { kind: "noise", line: s };
  }
  if (!isObj(v)) return { kind: "noise", line: s };
  if (v.t === "log" && typeof v.msg === "string" && (v.level === undefined || LEVELS.has(String(v.level)))) return { kind: "frame", frame: v as ConnectorFrame };
  if (v.t === "result") return { kind: "frame", frame: v as ConnectorFrame };
  if (v.t === "error" && typeof v.message === "string" && (v.retryable === undefined || typeof v.retryable === "boolean") && (v.code === undefined || typeof v.code === "string")) return { kind: "frame", frame: v as ConnectorFrame };
  return { kind: "noise", line: s };
}

// ---------- redaction ----------

/** Shorter than this and a "secret" would be found in ordinary words, and redacting it would wreck the output. */
export const MIN_SECRET = 6;

/** The strings a job was given as credentials, longest first, so one can never come back in a log, result or error. */
export function secretsOf(credentials: Record<string, string>): string[] {
  return [...new Set(Object.values(credentials).filter((v) => v.length >= MIN_SECRET))].sort((a, b) => b.length - a.length);
}

export function redact(text: string, secrets: string[]): string {
  let out = text;
  for (const s of secrets) if (out.includes(s)) out = out.split(s).join("[redacted]");
  return out;
}

/** Deeper than this a frame is refused: nothing a work item needs nests this far, and walking it costs stack. */
export const MAX_DEPTH = 32;

/** How deeply a parsed value nests, counted without recursion (a connector's output can nest as deep as JSON.parse allows). */
export function depthOf(v: unknown): number {
  let deepest = 0;
  const todo: [unknown, number][] = [[v, 1]];
  while (todo.length) {
    const [x, d] = todo.pop()!;
    if (d > deepest) deepest = d;
    if (d > MAX_DEPTH) return d;
    if (Array.isArray(x)) for (const y of x) todo.push([y, d + 1]);
    else if (isObj(x)) for (const y of Object.values(x)) todo.push([y, d + 1]);
  }
  return deepest;
}

/** Redact every string in a parsed value, the names of object members too. The value nests at most MAX_DEPTH. */
export function redactValue<T>(v: T, secrets: string[], depth = 0): T {
  if (!secrets.length) return v;
  if (depth > MAX_DEPTH) throw new RangeError("nested too deeply");
  if (typeof v === "string") return redact(v, secrets) as T;
  if (Array.isArray(v)) return v.map((x) => redactValue(x, secrets, depth + 1)) as T;
  if (isObj(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [redact(k, secrets), redactValue(x, secrets, depth + 1)])) as T;
  return v;
}

/**
 * Text cut out of a longer stream (the tail of stderr) can start or end part-way through a secret: hide what's left
 * of it, down to three characters.
 */
export function redactEdges(text: string, secrets: string[]): string {
  let out = redact(text, secrets);
  for (const s of secrets) {
    for (let n = Math.min(s.length - 1, 64); n >= 3; n--) {
      if (out.startsWith(s.slice(-n))) out = `[redacted]${out.slice(n)}`;
      if (out.endsWith(s.slice(0, n))) out = `${out.slice(0, out.length - n)}[redacted]`;
    }
  }
  return out;
}
