// The part of an import that reads the repo's own files: what to detect, scan and parse. Files in a game repo are
// untrusted input (anyone who can push to it wrote them), and the parsers are plain code, so this runs in a child process
// (`ggd import-worker`, started through runCapped: bare environment, a deadline, an output cap, its process group killed
// on timeout), never inside the studio or the MCP server. A hang or a crash here costs the import its answers, and nothing else.
import fs from "node:fs";
import path from "node:path";
import { markdownCandidates, type Candidates } from "./data.ts";
import { detectGame, listRepo, type GameInfo } from "./detect.ts";
import { decodeBmp, decodeGif, decodeJpeg, decodePng, fit, type Img } from "./pix.ts";
import { scanRepo, type ScanStats } from "./scan.ts";
import { pngOf } from "../view/draw.ts";

export type WorkerJob =
  | { op: "gather"; repo: string; noCache: boolean; /** Info only: no scan, no plan. */ infoOnly: boolean; /** Look for a picture of the game in the repo. */ findPicture: boolean }
  | { op: "picture"; file: string };

export interface Gathered {
  info: GameInfo;
  scan: { stats: ScanStats; notes: string[]; count: number };
  md: Candidates;
  /** The repo's own picture of the game (a screenshot, cover or banner), by its path in the repo. */
  found?: string;
}

const PICTURE = /(screenshot|cover|banner|hero|splash|title[-_ ]?screen|key[-_ ]?art|capsule|promo|preview|gameplay)/i;

/** A picture in the repo that shows the game, by its name, best first. */
export function findPicture(files: { rel: string; ext: string; size: number }[]): string | undefined {
  const rank = (f: { rel: string }): number => {
    const m = PICTURE.exec(path.basename(f.rel));
    if (!m) return 99;
    const order = ["screenshot", "gameplay", "cover", "key", "capsule", "hero", "banner", "title", "promo", "splash", "preview"];
    const i = order.findIndex((o) => m[1].toLowerCase().startsWith(o));
    return (i < 0 ? 9 : i) * 10 + f.rel.split("/").length;
  };
  return files
    .filter((f) => ["png", "jpg", "jpeg", "gif"].includes(f.ext) && f.size < 24 << 20 && rank(f) < 99)
    .sort((a, b) => rank(a) - rank(b) || a.rel.localeCompare(b.rel))[0]?.rel;
}

function decodeAny(file: string): Img {
  const b = fs.readFileSync(file);
  const ext = path.extname(file).slice(1).toLowerCase();
  return ext === "png" ? decodePng(b) : ext === "gif" ? decodeGif(b).frames[0] : ext === "bmp" ? decodeBmp(b) : decodeJpeg(b);
}

/** A picture file as a PNG at most 960 pixels wide (base64), for the game's thumbnail. */
export function pictureOf(file: string): string {
  const img = fit(decodeAny(file), 960);
  return pngOf(img.w, img.h, 4, img.rgba).toString("base64");
}

export function gather(job: Extract<WorkerJob, { op: "gather" }>): Gathered {
  const files = listRepo(job.repo);
  const info = detectGame(job.repo, files);
  const scan = job.infoOnly ? undefined : scanRepo(job.repo, { noCache: job.noCache });
  const md = job.infoOnly ? { tasks: [], phases: [], files: 0, notes: [] } : markdownCandidates(files);
  const found = job.findPicture ? findPicture(files) : undefined;
  return { info, scan: { stats: scan?.stats ?? emptyStats(), notes: scan?.notes ?? [], count: scan?.entries.length ?? 0 }, md, ...(found ? { found } : {}) };
}

const emptyStats = (): ScanStats => ({ files: 0, images: 0, sheets: 0, animated: 0, fonts: 0, audio: 0, models: 0, listed: 0, mgcb: 0, fromCache: 0 });

/** What `ggd import-worker JOB` prints: the job's answer as one line of JSON. */
export function workerMain(jobText: string): string {
  const job = JSON.parse(jobText) as WorkerJob;
  if (job.op === "gather") return JSON.stringify(gather(job));
  if (job.op === "picture") return JSON.stringify({ png: pictureOf(job.file) });
  throw new Error("unknown job");
}
