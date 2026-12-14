// The game's GitHub repo: bugs (issues) and pull requests, read and written through the GitHub CLI (`gh`) signed in
// on this computer. Nothing here holds a token: gh keeps its own sign-in, and each person's studio acts as them.
//
// Everything that comes back (titles, bodies, comments, names) is written by people and is treated as plain text:
// the studio's text functions take out control and escape characters before anything reaches the terminal.
import { execFile } from "node:child_process";
import { ghBin } from "../save.ts";
import { goneHint, toolGone, Unavailable } from "./provider.ts";

export interface Thread {
  kind: "issue" | "pr";
  number: number;
  title: string;
  state: string;
  author: string;
  labels: string[];
  updatedAt: string;
  url: string;
  comments: number;
  /** Pull requests: a draft, its branch, its checks (pass, fail, pending or none) and its review. */
  draft?: boolean;
  branch?: string;
  checks?: "pass" | "fail" | "pending" | "none";
  review?: string;
}

export interface ThreadDetail {
  body: string;
  comments: { author: string; at: string; body: string }[];
  files?: { path: string; additions: number; deletions: number }[];
}

type Exec = (args: string[]) => Promise<string>;
const gh: Exec = (args) =>
  new Promise((resolve, reject) =>
    // The person's own gh, with their environment (its config and keyring). It never runs repo code.
    execFile(ghBin(), args, { timeout: 30_000, maxBuffer: 16 << 20, encoding: "utf8", env: { ...process.env, GH_PROMPT_DISABLED: "1", NO_COLOR: "1" } }, (err, stdout, stderr) =>
      err ? reject(toolGone(err) ? new Unavailable(`GitHub CLI: ${goneHint("gh", "GH_BIN", err)}`) : new Error((stderr || err.message).trim().split("\n")[0].slice(0, 200))) : resolve(stdout),
    ),
  );

export const REPO = /^[\w.-]{1,100}\/[\w.-]{1,100}$/;
const tidy = (v: unknown, max: number) => (typeof v === "string" ? v.replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u00ad\u061c\u180e\u2028\u2029\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, " ").slice(0, max) : "");
const login = (v: unknown) => tidy((v as { login?: unknown } | null)?.login, 60) || "someone";

/** A pull request's checks rolled into one word. */
export function checksOf(rollup: unknown): Thread["checks"] {
  if (!Array.isArray(rollup) || !rollup.length) return "none";
  const states = rollup.map((c: Record<string, unknown>) => String(c.conclusion || c.state || c.status || "").toUpperCase());
  if (states.some((s) => ["FAILURE", "ERROR", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED"].includes(s))) return "fail";
  if (states.every((s) => ["SUCCESS", "NEUTRAL", "SKIPPED"].includes(s))) return "pass";
  return "pending";
}

/** What the studio needs of GitHub: gh on this computer, or the hub's bridge to the owner's. */
export interface GitHubProvider {
  readonly repo: string;
  list(): Promise<Thread[]>;
  detail(t: Pick<Thread, "kind" | "number">): Promise<ThreadDetail>;
  fileBug(title: string, body: string): Promise<number>;
  comment(t: Pick<Thread, "kind" | "number">, body: string): Promise<void>;
}

export class GitHubCli implements GitHubProvider {
  readonly repo: string;
  readonly #exec: Exec;

  constructor(repo: string, exec: Exec = gh) {
    if (!REPO.test(repo)) throw new Error(`not a GitHub repo: ${repo}`);
    this.repo = repo;
    this.#exec = exec;
  }

  /** Open issues (bugs first), then open pull requests, newest first. */
  async list(): Promise<Thread[]> {
    const [issues, prs] = await Promise.all([
      this.#exec(["issue", "list", "--repo", this.repo, "--state", "open", "--limit", "200", "--json", "number,title,state,author,labels,updatedAt,url,comments"]),
      this.#exec(["pr", "list", "--repo", this.repo, "--state", "open", "--limit", "100", "--json", "number,title,state,author,labels,updatedAt,url,comments,isDraft,headRefName,statusCheckRollup,reviewDecision"]),
    ]);
    const common = (r: Record<string, unknown>, kind: Thread["kind"]): Thread | undefined =>
      Number.isInteger(r.number)
        ? {
            kind,
            number: r.number as number,
            title: tidy(r.title, 300).replace(/\n/g, " "),
            state: tidy(r.state, 20),
            author: login(r.author),
            labels: (Array.isArray(r.labels) ? r.labels : []).map((l: { name?: unknown }) => tidy(l?.name, 50)).filter(Boolean),
            updatedAt: tidy(r.updatedAt, 40),
            url: typeof r.url === "string" && r.url.startsWith(`https://github.com/${this.repo}/`) ? r.url : "",
            comments: Array.isArray(r.comments) ? r.comments.length : 0,
          }
        : undefined;
    const out: Thread[] = [];
    const byRecent = (a: Thread, b: Thread) => b.updatedAt.localeCompare(a.updatedAt);
    const is = (JSON.parse(issues) as Record<string, unknown>[]).map((r) => common(r, "issue")).filter((t): t is Thread => !!t);
    is.sort((a, b) => Number(b.labels.includes("bug")) - Number(a.labels.includes("bug")) || byRecent(a, b));
    out.push(...is);
    const ps = (JSON.parse(prs) as Record<string, unknown>[])
      .map((r): Thread | undefined => {
        const t = common(r, "pr");
        return t && { ...t, draft: r.isDraft === true, branch: tidy(r.headRefName, 120), checks: checksOf(r.statusCheckRollup), review: tidy(r.reviewDecision, 40) };
      })
      .filter((t): t is Thread => !!t);
    out.push(...ps.sort(byRecent));
    return out;
  }

  async detail(t: Pick<Thread, "kind" | "number">): Promise<ThreadDetail> {
    if (!Number.isInteger(t.number) || t.number < 1) throw new Error("not an issue or pull request number");
    const fields = t.kind === "pr" ? "body,comments,files" : "body,comments";
    const raw = JSON.parse(await this.#exec([t.kind === "pr" ? "pr" : "issue", "view", String(t.number), "--repo", this.repo, "--json", fields])) as Record<string, unknown>;
    return {
      body: tidy(raw.body, 20_000),
      comments: (Array.isArray(raw.comments) ? raw.comments : []).slice(-50).map((c: Record<string, unknown>) => ({ author: login(c.author), at: tidy(c.createdAt, 40), body: tidy(c.body, 8000) })),
      ...(Array.isArray(raw.files) ? { files: raw.files.slice(0, 200).map((f: Record<string, unknown>) => ({ path: tidy(f.path, 300), additions: Number(f.additions) || 0, deletions: Number(f.deletions) || 0 })) } : {}),
    };
  }

  /** File a bug: an issue labeled bug. Returns its number. */
  async fileBug(title: string, body: string): Promise<number> {
    const t = tidy(title, 200).replace(/\n/g, " ").trim();
    if (!t) throw new Error("a bug needs a title");
    // Values joined to their flags (--title=…), so a title starting with "-" can't read as one.
    const out = await this.#exec(["issue", "create", "--repo", this.repo, `--title=${t}`, `--body=${tidy(body, 20_000) || "(filed from the studio)"}`, "--label=bug"]);
    const n = Number(/\/issues\/(\d+)\s*$/.exec(out.trim())?.[1]);
    if (!Number.isInteger(n)) throw new Error("gh didn't say which issue it made");
    return n;
  }

  async comment(t: Pick<Thread, "kind" | "number">, body: string): Promise<void> {
    const b = tidy(body, 20_000).trim();
    if (!b) throw new Error("say something");
    if (!Number.isInteger(t.number) || t.number < 1) throw new Error("not an issue or pull request number");
    await this.#exec([t.kind === "pr" ? "pr" : "issue", "comment", String(t.number), "--repo", this.repo, `--body=${b}`]);
  }
}
