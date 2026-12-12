// The Feature Dump: ideas for the game ("a weapon crafting system"), added by anyone or their coding agent, that
// everyone can like, dislike and comment on.
//
// Each feature is a work item (refs kind:feature, by:<who> and the project's refs) in whatever provider holds the
// project's work (the hub's own task list, GlassWitness, a connector), so it persists; it waits in the backlog until
// someone moves it into the plan. Work items have no reactions or comments, so the feedback lives in the hub's data
// folder, one append-only log per feature, behind FeedbackStore so a provider can take it over.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { HubConfig } from "../config.ts";
import { idTail, isWorkId, workIdFile } from "./ids.ts";
import { loginName, type Ion, type WorkProvider } from "./provider.ts";
import { workProvider } from "./work.ts";
import { placeIdea, THEMES, type Placement } from "./themes.ts";

export type Vote = 1 | -1 | 0;

export interface Comment {
  by: string;
  at: string;
  text: string;
}

export interface Feedback {
  /** Each person's standing vote: their last one counts. */
  votes: Map<string, 1 | -1>;
  comments: Comment[];
  /** Who added the idea, as the log says (its by: ref can't hold every login). */
  addedBy?: string;
  /** A theme a person chose over the ranker's (the last choice counts; "" gives it back to the ranker). */
  theme?: string;
  /** Lines each person has written, so nobody can fill a log others need. */
  written: Map<string, { votes: number; comments: number }>;
}

export interface FeedbackStore {
  read(id: string): Feedback;
  vote(id: string, who: string, v: Vote): Feedback;
  comment(id: string, who: string, text: string): Feedback;
  added(id: string, who: string): void;
  setTheme(id: string, who: string, theme: string): Feedback;
}

/**
 * People's names in the log: a login as it is when it's plain (letters, digits, . _ @ + -), every other character
 * written as %XX, and a long one cut with a hash of the whole, so two different logins never share a name.
 */
export function who(login: string): string {
  return loginName(login);
}
/** Comments are one line of plain text: no control, invisible or filler characters. */
const line = (s: string, max: number) =>
  s
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\u115f\u1160\u3164\uffa0]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
const MAX_LOG = 1 << 20;
/** What one person may write on one idea: enough to change their mind and talk, not to crowd others out. */
const MAX_VOTES_EACH = 40;
const MAX_COMMENTS_EACH = 20;

/** One log per feature in a folder: lines of {t: "vote"|"comment", by, at, v?, text?}. */
export class FileFeedback implements FeedbackStore {
  readonly #dir: string;
  readonly #now: () => Date;

  constructor(dir: string, now = () => new Date()) {
    this.#dir = dir;
    this.#now = now;
  }

  #file(id: string): string {
    if (!isWorkId(id)) throw new Error("not a feature id");
    return path.join(this.#dir, `${workIdFile(id)}.jsonl`);
  }

  read(id: string): Feedback {
    const fb: Feedback = { votes: new Map(), comments: [], written: new Map() };
    let text = "";
    try {
      text = fs.readFileSync(this.#file(id), "utf8");
    } catch {
      return fb;
    }
    for (const l of text.split("\n")) {
      let e: Record<string, unknown>;
      try {
        e = JSON.parse(l) as Record<string, unknown>;
      } catch {
        continue; // a torn or empty line
      }
      if (typeof e.by !== "string" || typeof e.at !== "string") continue;
      const by = who(e.by);
      const n = fb.written.get(by) ?? { votes: 0, comments: 0 };
      fb.written.set(by, n);
      if (e.t === "vote") {
        n.votes++;
        if (e.v === 1 || e.v === -1) fb.votes.set(by, e.v);
        else fb.votes.delete(by);
      } else if (e.t === "comment" && typeof e.text === "string") {
        n.comments++;
        fb.comments.push({ by, at: e.at.slice(0, 40), text: line(e.text, 1000) });
      } else if (e.t === "added" && fb.addedBy === undefined) fb.addedBy = by;
      else if (e.t === "theme" && typeof e.theme === "string") fb.theme = THEMES.some((t) => t.id === e.theme) ? e.theme : undefined;
    }
    return fb;
  }

  #append(id: string, entry: Record<string, unknown>): void {
    const file = this.#file(id);
    fs.mkdirSync(this.#dir, { recursive: true, mode: 0o700 });
    let size = 0;
    try {
      size = fs.statSync(file).size;
    } catch {
      // A new log.
    }
    if (size > MAX_LOG) throw new Error("this feature has had all the feedback it can hold");
    // One short line per write, appended: the studio, the hub and agents can all write at once.
    fs.appendFileSync(file, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
  }

  vote(id: string, by: string, v: Vote): Feedback {
    if (v !== 1 && v !== -1 && v !== 0) throw new Error("a vote is 1, -1 or 0");
    const fb = this.read(id);
    const name = who(by);
    // The vote they already have changes nothing, and writes nothing.
    if ((fb.votes.get(name) ?? 0) === v) return fb;
    if ((fb.written.get(name)?.votes ?? 0) >= MAX_VOTES_EACH) throw new Error("you've changed your vote on this one too many times");
    this.#append(id, { t: "vote", by: name, at: this.#now().toISOString(), v });
    return this.read(id);
  }

  comment(id: string, by: string, text: string): Feedback {
    const t = line(text, 1000);
    if (!t) throw new Error("say something");
    const name = who(by);
    if ((this.read(id).written.get(name)?.comments ?? 0) >= MAX_COMMENTS_EACH) throw new Error(`you've left ${MAX_COMMENTS_EACH} comments on this one already`);
    this.#append(id, { t: "comment", by: name, at: this.#now().toISOString(), text: t });
    return this.read(id);
  }

  /** File an idea under a theme by hand ("" hands it back to the ranker). */
  setTheme(id: string, by: string, theme: string): Feedback {
    if (theme && !THEMES.some((t) => t.id === theme)) throw new Error("no such theme");
    this.#append(id, { t: "theme", by: who(by), at: this.#now().toISOString(), theme });
    return this.read(id);
  }

  /** Record who added an idea: the first line of its log. */
  added(id: string, by: string): void {
    this.#append(id, { t: "added", by: who(by), at: this.#now().toISOString() });
  }
}

export interface Feature {
  id: string;
  title: string;
  pitch: string;
  state: Ion["state"];
  /** Who added it, from its by: ref. */
  by: string;
  updatedAt: string;
  likes: number;
  dislikes: number;
  /** The asking person's own vote. */
  mine: Vote;
  likedBy: string[];
  dislikedBy: string[];
  comments: Comment[];
  /** Where the ranker (or a person) filed it. */
  placement: Placement;
}

export const FEATURE_REF = "kind:feature";

export class FeatureDump {
  readonly #work: WorkProvider;
  readonly #feedback: FeedbackStore;
  readonly #refs: string[];

  /** `refs` are the project's (repo:example-game): a feature carries them, and only features carrying one are listed. */
  constructor(work: WorkProvider, feedback: FeedbackStore, refs: string[]) {
    this.#work = work;
    this.#feedback = feedback;
    this.#refs = refs;
  }

  /** Every feature, most liked first; `me` sees their own vote. */
  async list(me: string): Promise<Feature[]> {
    const ions = (await this.#work.list([FEATURE_REF])).filter((i) => i.refs.some((r) => this.#refs.includes(r)));
    return ions
      .map((i) => this.#feature(i, who(me)))
      .sort((a, b) => b.likes - b.dislikes - (a.likes - a.dislikes) || b.comments.length - a.comments.length || b.updatedAt.localeCompare(a.updatedAt));
  }

  #feature(i: Ion, me: string): Feature {
    const fb = this.#feedback.read(i.id);
    const likedBy = [...fb.votes].filter(([, v]) => v === 1).map(([k]) => k);
    const dislikedBy = [...fb.votes].filter(([, v]) => v === -1).map(([k]) => k);
    return {
      id: i.id,
      title: i.title,
      pitch: i.nextAction,
      state: i.state,
      by: fb.addedBy ?? i.refs.find((r) => r.startsWith("by:"))?.slice(3) ?? "someone",
      updatedAt: i.updatedAt,
      likes: likedBy.length,
      dislikes: dislikedBy.length,
      mine: fb.votes.get(me) ?? 0,
      likedBy,
      dislikedBy,
      comments: fb.comments,
      placement: placeIdea(i.title, i.nextAction, fb.theme),
    };
  }

  /** Add a feature; `by` is the person (their agent adds it on their behalf). Returns the new Ion's id. */
  async add(title: string, by: string, pitch = ""): Promise<string> {
    const t = line(title, 160);
    if (!t) throw new Error("a feature needs a title, like \"a weapon crafting system\"");
    // The by: ref is for finding someone's ideas in GlassWitness; the log keeps the exact name.
    const byRef = `by:${who(by).replace(/[^\w.-]/g, "-").slice(0, 100)}`;
    const id = await this.#work.open(t, [...this.#refs, FEATURE_REF, byRef], "backlog", line(pitch, 600) || undefined);
    this.#known = undefined;
    this.#feedback.added(id, by);
    // Whoever adds an idea likes it.
    this.#feedback.vote(id, by, 1);
    return id;
  }

  /** The project's feature ids, read again after a few seconds: votes and comments don't each run GlassWitness. */
  #known: { at: number; ids: Set<string> } | undefined;

  /** Feedback goes only to features that exist in this project: nobody can fill the hub's disk with made-up ids. */
  async #check(id: string): Promise<void> {
    if (!isWorkId(id)) throw new Error("not a feature id");
    if (!this.#known || Date.now() - this.#known.at > 5_000 || !this.#known.ids.has(id)) {
      const ions = await this.#work.list([FEATURE_REF]);
      this.#known = { at: Date.now(), ids: new Set(ions.filter((i) => i.refs.some((r) => this.#refs.includes(r))).map((i) => i.id)) };
    }
    if (!this.#known.ids.has(id)) throw new Error("no such feature");
  }

  async vote(id: string, by: string, v: Vote): Promise<Feedback> {
    await this.#check(id);
    return this.#feedback.vote(id, by, v);
  }

  async comment(id: string, by: string, text: string): Promise<Feedback> {
    await this.#check(id);
    return this.#feedback.comment(id, by, text);
  }

  async setTheme(id: string, by: string, theme: string): Promise<Feedback> {
    await this.#check(id);
    return this.#feedback.setTheme(id, by, theme);
  }
}

/**
 * Who the tools on the hub's own computer (studio, command line, agents) vote and comment as: the owner's login from
 * hub.json's people when it names exactly one owner, so they count as the same person the hub knows over the tailnet;
 * else this computer's user name.
 */
export function localName(cfg: Pick<HubConfig, "people">): string {
  const owners = Object.entries(cfg.people ?? {}).filter(([, r]) => r === "owner");
  return owners.length === 1 ? owners[0][0] : os.userInfo().username;
}

/**
 * The Feature Dump of a hub.json's project, as the tools on the hub's own computer reach it (the project's work
 * provider and the hub's data folder); none without a project. Collaborators reach it through the hub's API.
 */
export function localDump(cfg: Pick<HubConfig, "project" | "dataDir" | "people" | "work">): { dump: FeatureDump; me: string } | undefined {
  if (!cfg.project) return undefined;
  return { dump: new FeatureDump(workProvider(cfg), new FileFeedback(path.join(cfg.dataDir, "features")), cfg.project.refs), me: localName(cfg) };
}

/** An item named by its full id, or by the end of it (at least 4 characters) when that is unique; case doesn't matter. */
export function findByTail<T extends { id: string }>(list: T[], ref: string, what: string): T {
  const r = ref.trim().toLowerCase();
  if (r.length < 4 && !list.some((x) => x.id.toLowerCase() === r)) throw new Error(`name ${what} by its id, or at least its last 4 characters`);
  const exact = list.filter((x) => x.id.toLowerCase() === r || idTail(x.id).toLowerCase() === r);
  const hits = exact.length ? exact : list.filter((x) => x.id.toLowerCase().endsWith(r));
  if (hits.length === 1) return hits[0];
  throw new Error(hits.length ? `"${ref.slice(0, 40)}" names ${hits.length} ${what}s: give more of the id` : `no ${what} "${ref.slice(0, 40)}"`);
}

/** A feature named by its id or the end of it. */
export const findFeature = (list: Feature[], ref: string): Feature => findByTail(list, ref, "feature");

/** A feature as plain text, for the command line and agents. */
export function describeFeature(f: Feature, full = false): string {
  const score = f.likes - f.dislikes;
  const head = `${f.id.slice(-6)}  ${score >= 0 ? "+" : ""}${score} (▲${f.likes} ▼${f.dislikes})${f.comments.length ? ` ✎${f.comments.length}` : ""}  ${f.placement.theme.glyph} ${f.title}  [${f.placement.theme.name} · by ${f.by}${f.state === "backlog" ? "" : `, in the plan: ${f.state}`}]`;
  if (!full) return head;
  const lines = [head, `  id: ${f.id}`, `  theme: ${f.placement.theme.name}${f.placement.chosen ? " (chosen)" : f.placement.because.length ? ` (from: ${f.placement.because.join(", ")})` : ""}`];
  if (f.pitch) lines.push(`  idea: ${f.pitch}`);
  if (f.likedBy.length) lines.push(`  liked by: ${f.likedBy.join(", ")}`);
  if (f.dislikedBy.length) lines.push(`  disliked by: ${f.dislikedBy.join(", ")}`);
  for (const c of f.comments) lines.push(`  ${c.by} (${c.at.slice(0, 16).replace("T", " ")}): ${c.text}`);
  return lines.join("\n");
}
