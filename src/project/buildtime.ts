// Time to completion, from BuildTime: calibrated P25/P50/P80/P95 forecasts from the team's own build history. A task
// is estimated with its sub-tasks as BuildTime phases; a project phase with its open tasks as phases. Nothing is
// recorded in BuildTime (--save=false). Answers are kept for a while, so tabs open at once.
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { goneHint, toolGone, Unavailable, value as notFlag } from "./provider.ts";

export interface Estimate {
  /** Active working seconds. */
  p25: number;
  p50: number;
  p80: number;
  p95: number;
  /** Wall-clock seconds, idle gaps included. */
  wallP50: number;
  wallP80: number;
  confidence: string;
  references: number;
  /** One line per BuildTime phase (a sub-task, or a task of a project phase). */
  parts: { title: string; p50: number; p80: number }[];
}

export interface EstimateInput {
  title: string;
  parts: string[];
  files?: number;
}

type Exec = (args: string[]) => Promise<string>;
const buildtime: Exec = (args) =>
  new Promise((resolve, reject) =>
    execFile(process.env.BUILDTIME_BIN ?? "buildtime", args, { timeout: 45_000, maxBuffer: 8 << 20, encoding: "utf8" }, (err, stdout, stderr) =>
      err ? reject(toolGone(err) ? new Unavailable((err as NodeJS.ErrnoException).code === "ENOENT" ? NOT_INSTALLED : `No estimates: ${goneHint("BuildTime", "BUILDTIME_BIN", err)}`) : new Error((stderr || err.message).trim().split("\n")[0].slice(0, 200))) : resolve(stdout),
    ),
  );

/** Estimates are optional: without the buildtime program there are none, and the studio says why in a line. */
export const NOT_INSTALLED = "No estimates: BuildTime isn't installed (it is optional)";
const KEEP_MS = 12 * 3600_000;
/** After finding it missing, ask again only this often (it may have been installed since). */
const RECHECK_MS = 5 * 60_000;
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);

export function parseEstimate(raw: unknown): Estimate {
  const d = ((raw as Record<string, unknown>)?.estimate ?? raw) as Record<string, unknown>;
  const phases = Array.isArray(d.phases) ? (d.phases as Record<string, unknown>[]) : [];
  return {
    p25: num(d.p25_seconds),
    p50: num(d.p50_seconds),
    p80: num(d.p80_seconds),
    p95: num(d.p95_seconds),
    wallP50: num(d.wall_p50_seconds),
    wallP80: num(d.wall_p80_seconds),
    confidence: typeof d.confidence === "string" ? d.confidence.slice(0, 80) : "",
    references: num(d.reference_count),
    parts: phases.map((p) => ({ title: String(p.title ?? "").slice(0, 200), p50: num(p.p50_seconds), p80: num(p.p80_seconds) })),
  };
}

/** Several estimates as one: P50s add; the spreads above P50 add as root-sum-square, as independent tasks do. */
export function combine(es: Estimate[]): { p50: number; p80: number } {
  const p50 = es.reduce((n, e) => n + e.p50, 0);
  return { p50, p80: p50 + Math.sqrt(es.reduce((n, e) => n + Math.max(0, e.p80 - e.p50) ** 2, 0)) };
}

/** "about 2.5 h", "40 min", "3.2 days" (of working time). */
export function duration(seconds: number): string {
  if (seconds < 60) return `${Math.round(seconds)} s`;
  if (seconds < 3600) return `${Math.round(seconds / 60)} min`;
  if (seconds < 8 * 3600 * 1.5) return `${(seconds / 3600).toFixed(seconds < 36_000 ? 1 : 0)} h`;
  return `${(seconds / (8 * 3600)).toFixed(1)} working days`;
}

/** What the studio needs of BuildTime: the CLI on this computer, or the hub's bridge to the owner's. */
export interface Estimator {
  cached(i: EstimateInput): Estimate | undefined;
  estimate(i: EstimateInput, fresh?: boolean): Promise<Estimate>;
}

export class BuildTime implements Estimator {
  readonly #exec: Exec;
  readonly #repo?: string;
  readonly #language?: string;
  readonly #file?: string;
  readonly #cache = new Map<string, { at: number; value: Estimate }>();
  #queue: Promise<unknown> = Promise.resolve();
  #missingAt = 0;

  constructor(opts: { repo?: string; language?: string; cacheFile?: string } = {}, exec: Exec = buildtime) {
    this.#exec = exec;
    this.#repo = opts.repo;
    this.#language = opts.language;
    this.#file = opts.cacheFile;
    try {
      if (this.#file) for (const [k, v] of Object.entries(JSON.parse(fs.readFileSync(this.#file, "utf8")) as Record<string, { at: number; value: Estimate }>)) this.#cache.set(k, v);
    } catch {
      // No cache yet.
    }
  }

  #key(i: EstimateInput): string {
    return crypto.createHash("sha256").update(JSON.stringify([i.title, i.parts, i.files ?? null, this.#repo ?? null, this.#language ?? null])).digest("hex").slice(0, 24);
  }

  /** A remembered answer, without asking BuildTime. */
  cached(i: EstimateInput): Estimate | undefined {
    const hit = this.#cache.get(this.#key(i));
    return hit && Date.now() - hit.at < KEEP_MS ? hit.value : undefined;
  }

  /** Ask BuildTime (one question at a time), or answer from what's remembered. */
  estimate(i: EstimateInput, fresh = false): Promise<Estimate> {
    const hit = fresh ? undefined : this.cached(i);
    if (hit) return Promise.resolve(hit);
    if (Date.now() - this.#missingAt < RECHECK_MS) return Promise.reject(new Unavailable(NOT_INSTALLED));
    const job = this.#queue.catch(() => undefined).then(async () => {
      // A twin request may have been answered while this one waited.
      const again = fresh ? undefined : this.cached(i);
      if (again) return again;
      const args = ["estimate", notFlag(i.title.slice(0, 200)), "--save=false", "--json"];
      if (this.#repo) args.push("--repo", this.#repo);
      if (this.#language) args.push("--language", this.#language);
      if (i.files) args.push("--files", String(Math.max(1, Math.round(i.files))));
      for (const p of i.parts.slice(0, 40)) args.push(`--phase=${notFlag(p.slice(0, 120))}`);
      let out: string;
      try {
        out = await this.#exec(args);
      } catch (e) {
        if (e instanceof Unavailable) this.#missingAt = Date.now();
        throw e;
      }
      const value = parseEstimate(JSON.parse(out));
      this.#cache.set(this.#key(i), { at: Date.now(), value });
      // Keep the newest few hundred answers.
      for (const k of this.#cache.keys()) {
        if (this.#cache.size <= 300) break;
        this.#cache.delete(k);
      }
      this.#save();
      return value;
    });
    this.#queue = job;
    return job;
  }

  #save(): void {
    if (!this.#file) return;
    try {
      fs.mkdirSync(path.dirname(this.#file), { recursive: true, mode: 0o700 });
      const tmp = `${this.#file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(this.#cache)), { mode: 0o600 });
      fs.renameSync(tmp, this.#file);
    } catch {
      // Only a cache.
    }
  }
}
