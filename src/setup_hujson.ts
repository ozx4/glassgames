// Adding the studio's policy lines to a Tailscale policy file that has comments (HuJSON), keeping every existing byte.
//
// Tailscale's default policy is HuJSON: comments and trailing commas. So the merge here works on the TEXT: a small
// scanner finds the top-level keys and where their values start, and the additions are INSERTED right after the opening
// "{" or "[" of their section (a missing section becomes a new top-level key after the first "{"). Nothing existing is
// changed, moved or reformatted. Every inserted entry ends with a comma, which HuJSON allows.
//
// Before anything is sent, `verifyMerge` strips comments and trailing commas from the result, parses it, and compares it
// with what `mergePolicy` decided on the parsed original; it also checks that every original byte is still there, in order.
// If either fails the merge is refused and nothing is written.
import { mergePolicy, type Added, type PolicyWant } from "./setup_tailscale.ts";

type Policy = Record<string, unknown>;

export class HujsonError extends Error {}

// ---------- the scanner ----------

/** The end of a comment starting at i (a `//` runs to the line end, a block comment past its closer), or i if none starts there. */
function commentEnd(t: string, i: number): number {
  if (t[i] !== "/") return i;
  if (t[i + 1] === "/") {
    const nl = t.indexOf("\n", i);
    return nl < 0 ? t.length : nl;
  }
  if (t[i + 1] === "*") {
    const e = t.indexOf("*/", i + 2);
    if (e < 0) throw new HujsonError("a /* comment is never closed");
    return e + 2;
  }
  return i;
}

/** Skip whitespace and comments. */
function skipTrivia(t: string, i: number): number {
  for (;;) {
    while (i < t.length && /\s/.test(t[i])) i++;
    const e = commentEnd(t, i);
    if (e === i) return i;
    i = e;
  }
}

/** The end of the string starting at i (a quote): escapes are skipped, so a quote or `//` inside one is not seen. */
function stringEnd(t: string, i: number): number {
  for (i++; i < t.length; i++) {
    if (t[i] === "\\") i++;
    else if (t[i] === '"') return i + 1;
    else if (t[i] === "\n") break;
  }
  throw new HujsonError("a string is never closed");
}

/** The end of the value starting at i: a string, a bracketed value (comments and strings inside are skipped), or a bare literal. */
function valueEnd(t: string, i: number): number {
  if (t[i] === '"') return stringEnd(t, i);
  if (t[i] === "{" || t[i] === "[") {
    let depth = 0;
    while (i < t.length) {
      i = skipTrivia(t, i);
      const c = t[i];
      if (c === undefined) break;
      if (c === '"') i = stringEnd(t, i);
      else {
        if (c === "{" || c === "[") depth++;
        else if ((c === "}" || c === "]") && --depth === 0) return i + 1;
        i++;
      }
    }
    throw new HujsonError("a bracket is never closed");
  }
  const m = /^[^\s,\]}/]+/.exec(t.slice(i, i + 64));
  if (!m) throw new HujsonError(`unexpected "${t[i] ?? "end of text"}"`);
  return i + m[0].length;
}

export interface Member {
  key: string;
  /** Offset of the key's opening quote. */
  keyStart: number;
  /** Offset of the value's first character (its "{" or "["). */
  start: number;
  end: number;
}

/** The top-level object: where it opens, and its keys with their values' spans. */
export function scanTop(t: string): { open: number; members: Member[] } {
  let i = skipTrivia(t, 0);
  if (t[i] !== "{") throw new HujsonError("the policy is not an object");
  const open = i;
  i++;
  const members: Member[] = [];
  for (;;) {
    i = skipTrivia(t, i);
    if (t[i] === "}") break;
    if (t[i] !== '"') throw new HujsonError(`expected a key at offset ${i}`);
    const keyStart = i;
    const ke = stringEnd(t, i);
    const key = JSON.parse(t.slice(i, ke)) as string;
    i = skipTrivia(t, ke);
    if (t[i] !== ":") throw new HujsonError(`expected ":" after "${key}"`);
    i = skipTrivia(t, i + 1);
    const end = valueEnd(t, i);
    members.push({ key, keyStart, start: i, end });
    i = skipTrivia(t, end);
    if (t[i] === ",") i++;
    else if (t[i] !== "}") throw new HujsonError(`expected "," or "}" after "${key}"`);
  }
  return { open, members };
}

/** HuJSON as plain JSON text: comments gone (as a space), trailing commas gone, strings untouched. */
export function stripHujson(t: string): string {
  let out = "";
  let i = 0;
  while (i < t.length) {
    const c = t[i];
    if (c === '"') {
      const e = stringEnd(t, i);
      out += t.slice(i, e);
      i = e;
    } else if (c === "/" && commentEnd(t, i) > i) {
      i = commentEnd(t, i);
      out += " ";
    } else if (c === ",") {
      const j = skipTrivia(t, i + 1);
      if (t[j] !== "}" && t[j] !== "]") out += ",";
      i++;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

/** The policy text as an object (comments and trailing commas allowed), or undefined when it isn't an object or is malformed. */
export function parseHujsonPolicy(t: string): Policy | undefined {
  try {
    const v = JSON.parse(stripHujson(t)) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Policy) : undefined;
  } catch {
    return undefined;
  }
}

// ---------- the text merge ----------

const fmt = (v: unknown): string =>
  Array.isArray(v) ? `[${v.map(fmt).join(", ")}]` : v && typeof v === "object" ? `{ ${Object.entries(v).map(([k, x]) => `${JSON.stringify(k)}: ${fmt(x)}`).join(", ")} }` : JSON.stringify(v);

/** One entry as it is written in its section: "key": value in an object section, a value in an array. */
const entryText = (a: Added): string => {
  if (a.section === "tagOwners") {
    const [[k, v]] = Object.entries(a.entry as Record<string, unknown>);
    return `${JSON.stringify(k)}: ${fmt(v)}`;
  }
  return fmt(a.entry);
};

const lineStart = (t: string, pos: number): number => t.lastIndexOf("\n", pos - 1) + 1;
const lineIndent = (t: string, pos: number): string => /^[ \t]*/.exec(t.slice(lineStart(t, pos)))![0];
const startsLine = (t: string, pos: number): boolean => /^[ \t]*$/.test(t.slice(lineStart(t, pos), pos));

/** The end of the last element of the array whose "[" is at `open`, or undefined when it is empty. */
function lastElementEnd(t: string, open: number): number | undefined {
  let i = skipTrivia(t, open + 1);
  let last: number | undefined;
  while (t[i] !== "]") {
    last = valueEnd(t, i);
    i = skipTrivia(t, last);
    if (t[i] === ",") i = skipTrivia(t, i + 1);
    else if (t[i] !== "]") throw new HujsonError(`unexpected "${t[i] ?? "end of text"}" in an array`);
  }
  return last;
}

// Where an entry goes: acls, grants, tagOwners and tests don't depend on order, so new entries go right after the opening
// bracket. SSH rules are matched first to last (an owner's "check" above must stay above ours), so they go after the last one.
const ORDERED = new Set(["ssh"]);

const OBJECT_SECTION = new Set(["tagOwners"]);

/**
 * The policy text with what is missing inserted; throws HujsonError, with nothing to write, when it can't be done safely.
 * `next` is what mergePolicy decided, for the caller's diff.
 */
export function mergePolicyText(text: string, want: PolicyWant, date: string = new Date().toISOString().slice(0, 10)): { text: string; next: Policy; added: Added[] } {
  const policy = parseHujsonPolicy(text);
  if (!policy) throw new HujsonError("the policy text could not be read as an object");
  const { next, added } = mergePolicy(policy, want);
  if (!added.length) return { text, next, added };
  const top = scanTop(text);
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const comment = `// GlassGames shared studio (ggd setup, ${date})`;
  // The file's indent step: the first top-level key's own indent, else two spaces.
  const keyIndent = top.members.length && startsLine(text, top.members[0].keyStart) ? lineIndent(text, top.members[0].keyStart) : "  ";
  const unit = keyIndent || "  ";

  const sections = new Map<string, Added[]>();
  for (const a of added) sections.set(a.section, [...(sections.get(a.section) ?? []), a]);

  const inserts: { at: number; s: string }[] = [];
  let topText = "";
  for (const [key, entries] of sections) {
    const m = [...top.members].reverse().find((x) => x.key === key);
    const isObj = OBJECT_SECTION.has(key);
    const [o, c] = isObj ? ["{", "}"] : ["[", "]"];
    if (!m) {
      const inner = entries.map((e) => `${eol}${keyIndent}${unit}${entryText(e)},`).join("");
      topText += `${eol}${keyIndent}${comment}${eol}${keyIndent}${JSON.stringify(key)}: ${o}${inner}${eol}${keyIndent}${c},`;
      continue;
    }
    if (text[m.start] !== o) throw new HujsonError(`"${key}" in the policy is not ${isObj ? "an object" : "an array"}, so nothing can be inserted into it`);
    const first = skipTrivia(text, m.start + 1);
    const empty = text[first] === c;
    const base = lineIndent(text, m.start);
    const ind = !empty && startsLine(text, first) ? lineIndent(text, first) : base + unit;
    let s = entries.map((e) => `${eol}${ind}${comment}${eol}${ind}${entryText(e)},`).join("");
    const last = ORDERED.has(key) && !empty ? lastElementEnd(text, m.start) : undefined;
    if (last !== undefined) {
      // After the last entry and its comma (ours, if it had none): everything of the owner's stays above.
      const j = skipTrivia(text, last);
      inserts.push(text[j] === "," ? { at: j + 1, s } : { at: last, s: "," + s });
      continue;
    }
    if (empty) s += `${eol}${base}`;
    else if (!startsLine(text, first)) s += `${eol}${ind}`;
    inserts.push({ at: m.start + 1, s });
  }
  if (topText) inserts.push({ at: top.open + 1, s: topText + (top.members.length ? "" : eol) });

  let merged = text;
  for (const { at, s } of inserts.sort((a, b) => b.at - a.at)) merged = merged.slice(0, at) + s + merged.slice(at);
  verifyMerge(text, merged, next, [...sections.keys()]);
  return { text: merged, next, added };
}

// ---------- the safety check ----------

/** Stable JSON: object keys sorted, so two equal values give one string. */
const sj = (v: unknown): string => (Array.isArray(v) ? `[${v.map(sj).join(",")}]` : v && typeof v === "object" ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${sj((v as Policy)[k])}`).join(",")}}` : JSON.stringify(v));

/**
 * Throws HujsonError unless `merged` is the original with text only inserted, and parses (comments and trailing commas
 * stripped) to what mergePolicy decided. The sections that got new entries compare as sets: the entries go in at the
 * front of their section where mergePolicy appends, and the order of the owner's own entries is what must not change.
 */
export function verifyMerge(original: string, merged: string, next: Policy, changed: string[]): void {
  let j = 0;
  for (let i = 0; i < merged.length && j < original.length; i++) if (merged[i] === original[j]) j++;
  if (j < original.length) throw new HujsonError("the merged text lost or changed some of the original policy");
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripHujson(merged));
  } catch (e) {
    throw new HujsonError(`the merged text does not parse (${(e as Error).message})`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new HujsonError("the merged text is not an object");
  const got = parsed as Policy;
  // SSH rules are first-match: the owner's come first, in their order, then ours.
  const before = parseHujsonPolicy(original);
  if (changed.includes("ssh") && Array.isArray(before?.ssh)) {
    const ssh = Array.isArray(got.ssh) ? got.ssh : [];
    if (sj(ssh.slice(0, before.ssh.length)) !== sj(before.ssh)) throw new HujsonError('the merged text moved or changed the existing "ssh" rules (they are matched in order)');
  }
  const keys = new Set([...Object.keys(got), ...Object.keys(next)]);
  for (const k of keys) {
    const a = got[k];
    const b = next[k];
    const asSet = changed.includes(k) && Array.isArray(a) && Array.isArray(b);
    const same = asSet ? sj(a.map(sj).sort()) === sj(b.map(sj).sort()) : sj(a) === sj(b);
    if (!same) throw new HujsonError(`the merged text differs from the intended policy in "${k}"`);
  }
}
