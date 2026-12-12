// The code browser's engine: the source repo's code files, each file's outline (its functions, types and
// constants, in TypeScript and C#), and syntax colors for reading it in a terminal.
import fs from "node:fs";
import path from "node:path";
import { runCapped } from "../run.ts";
import { C, fg, RESET } from "./term.ts";

export const CODE_EXT = /\.(ts|tsx|mts|js|mjs|cs|csproj|sln|json|md|py|shader|fx|hlsl|glsl)$/i;

/** The repo's tracked code files, limited to `paths` when the source names them. */
export async function listCode(repo: string, paths?: string[]): Promise<string[]> {
  const out = await runCapped(["git", "--no-optional-locks", "-C", repo, "ls-files", "-z", "--", ...(paths ?? ["."])], repo, { timeoutMs: 15_000, maxBytes: 8 << 20 });
  return out
    .split("\0")
    .filter((f) => f && CODE_EXT.test(f) && !f.split("/").includes("..") && !/[\x00-\x1f\x7f-\x9f]/.test(f))
    .sort()
    .slice(0, 5000);
}

/** A file's text, if it's inside the repo and not huge. */
/** Tabs become four spaces; every other control or invisible character (an escape sequence in a file) a space. */
const codeLines = (text: string) => text.split("\n").map((l) => l.replace(/\t/g, "    ").replace(/[\x00-\x1f\x7f-\x9f\u00ad\u061c\u180e\u2028\u2029\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, " "));

/**
 * A file of the source's repo. In the shared studio's container the checkout is the builds' (they can write to it), so
 * the file is read through the runner, as the build user, from git's own objects: what a build changed or linked in
 * the folder is never what's shown.
 */
export async function readCodeSafely(repo: string, rel: string): Promise<string[]> {
  if (!process.env.HUB_RUNNER) return readCode(repo, rel);
  if (path.isAbsolute(rel) || rel.split(/[\\/]/).includes("..")) throw new Error("outside the repo");
  try {
    // The file as the checkout's commit has it: git reads its own objects and never follows a link a build planted.
    return codeLines(await runCapped(["git", "--no-optional-locks", "show", `HEAD:${rel}`], repo, { timeoutMs: 10_000, maxBytes: 2 << 20 }));
  } catch (e) {
    if (/printed too much/.test((e as Error).message)) return ["(too big to show here)"];
    throw e;
  }
}

export function readCode(repo: string, rel: string): string[] {
  const root = fs.realpathSync(repo);
  const file = fs.realpathSync(path.join(root, rel));
  if (!file.startsWith(root + path.sep)) throw new Error("outside the repo");
  const st = fs.statSync(file);
  if (st.size > 2 << 20) return [`(${(st.size / 1024).toFixed(0)} KB: too big to show here)`];
  return codeLines(fs.readFileSync(file, "utf8"));
}

export interface Symbol {
  line: number;
  kind: "function" | "class" | "type" | "const" | "method" | "enum";
  name: string;
}

const TS_RULES: [RegExp, Symbol["kind"]][] = [
  [/^\s*export\s+(?:default\s+)?(?:async\s+)?function\*?\s+(\w+)/, "function"],
  [/^\s*(?:async\s+)?function\*?\s+(\w+)/, "function"],
  [/^\s*export\s+(?:default\s+)?(?:abstract\s+)?class\s+(\w+)/, "class"],
  [/^\s*class\s+(\w+)/, "class"],
  [/^\s*export\s+(?:interface|type)\s+(\w+)/, "type"],
  [/^\s*export\s+(?:const\s+)?enum\s+(\w+)/, "enum"],
  [/^\s*export\s+(?:const|let|var)\s+(\w+)/, "const"],
  [/^(?:const|let)\s+([A-Z_][A-Z0-9_]{2,})\s*[=:]/, "const"],
];
const CS_RULES: [RegExp, Symbol["kind"]][] = [
  [/^\s*(?:public|internal|private|protected)?\s*(?:static\s+|sealed\s+|abstract\s+|partial\s+|readonly\s+)*(?:class|struct|record(?:\s+struct)?)\s+(\w+)/, "class"],
  [/^\s*(?:public|internal|private|protected)?\s*(?:partial\s+)?interface\s+(\w+)/, "type"],
  [/^\s*(?:public|internal|private|protected)?\s*enum\s+(\w+)/, "enum"],
  [/^\s*(?:public|internal|private|protected) (?:(?:static|override|virtual|async|abstract|sealed|new|unsafe) )*[\w<>[\],.?]+ (\w+)\(/, "method"],
  [/^\s*(?:public|internal|private|protected)\s+(?:static\s+)?(?:readonly\s+)?const\s+\w+\s+(\w+)\s*=/, "const"],
];

export function outline(file: string, lines: string[]): Symbol[] {
  const rules = /\.cs$/i.test(file) ? CS_RULES : /\.(ts|tsx|mts|js|mjs)$/i.test(file) ? TS_RULES : [];
  const out: Symbol[] = [];
  lines.forEach((l, i) => {
    // Declarations are short; long lines (generated code, data) are skipped, which also bounds the matching.
    if (l.length > 300) return;
    for (const [re, kind] of rules) {
      const m = re.exec(l);
      if (m && !/^(if|for|while|switch|return|new|catch|using)$/.test(m[1])) {
        out.push({ line: i, kind, name: m[1] });
        break;
      }
    }
  });
  return out.slice(0, 500);
}

const KEYWORDS = new Set(
  "abstract as async await base bool break byte case catch char class const continue debugger decimal default delegate delete do double else enum event explicit export extends extern false finally fixed float for foreach from function get if implements implicit import in int interface internal is let lock long namespace new null object of operator out override package params private protected public readonly record ref return sbyte sealed set short sizeof stackalloc static string struct super switch this throw true try type typeof uint ulong unchecked unsafe ushort using var virtual void volatile while with yield undefined number boolean".split(" "),
);

/** One line with syntax colors. `inComment` carries a /* comment across lines. */
export function highlight(line: string, state: { inComment: boolean }): string {
  let out = "";
  let i = 0;
  const color = (hex: string, text: string) => `${fg(hex)}${text}${RESET}`;
  while (i < line.length) {
    if (state.inComment) {
      const end = line.indexOf("*/", i);
      const stop = end < 0 ? line.length : end + 2;
      out += color(C.dim, line.slice(i, stop));
      i = stop;
      if (end >= 0) state.inComment = false;
      continue;
    }
    const rest = line.slice(i);
    if (rest.startsWith("//")) {
      out += color(C.dim, rest);
      break;
    }
    if (rest.startsWith("/*")) {
      state.inComment = true;
      continue;
    }
    const str = /^(["'`])(?:\\.|(?!\1).)*\1?/.exec(rest);
    if (str) {
      out += color("#C9A26B", str[0]);
      i += str[0].length;
      continue;
    }
    const num = /^\b\d[\d_.xXa-fA-F]*\b/.exec(rest);
    if (num) {
      out += color("#B48EAD", num[0]);
      i += num[0].length;
      continue;
    }
    const word = /^[A-Za-z_$][\w$]*/.exec(rest);
    if (word) {
      const w = word[0];
      out += KEYWORDS.has(w) ? color("#7792C6", w) : /^[A-Z]/.test(w) ? color("#7DCC96", w) : w;
      i += w.length;
      continue;
    }
    out += line[i] === "\t" ? "  " : line[i];
    i++;
  }
  return out;
}
