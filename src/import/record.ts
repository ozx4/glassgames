// What the importer kept about a game: the file `<dataDir>/import/ID.json`. It is the importer's own ledger. A re-import
// reads it to update only what it made (tasks, phases, the source, the name and description it filled), and the studio
// reads it for the game's info (engine, commands, what was imported).
import fs from "node:fs";
import path from "node:path";
import type { GameInfo } from "./detect.ts";

export interface TaskNote {
  /** The task's id in the studio's task list. */
  id: string;
  /** What the importer last wrote: if the task still has this, nobody has touched it, and a re-import may update it. */
  state: string;
  next: string;
}

export interface ImportRecord {
  version: 1;
  game: string;
  importedAt: string;
  /** The repo's HEAD when it was imported. */
  commit?: string;
  scanner: number;
  info: GameInfo;
  /** The values it filled in itself: a re-import replaces a field only while it still holds this. */
  set: { name?: string; description?: string };
  /** "info": only the name and description were filled (the game already had its own art commands); a refresh leaves it so. */
  mode?: "info";
  /** The art source it added (an id in hub.json) and the command it gave it. */
  source?: { id: string; command: string[] };
  /** Phases it added or reused, by key: their id in hub.json's project.phases, and whether the importer created it. */
  phases: Record<string, { id: string; name: string; created: boolean }>;
  tasks: Record<string, TaskNote>;
  /** The picture it kept for the thumbnail, and where it came from. */
  picture?: { from: string };
  github?: { repo?: string; issues: number; skipped?: string };
  stats: { assets: number; fonts: number; images: number; audio: number; models: number; tasks: number; phases: number; mgcb: number; capped: string[] };
}

export const importDir = (dataDir: string): string => path.join(dataDir, "import");
export const recordFile = (dataDir: string, id: string): string => path.join(importDir(dataDir), `${id}.json`);

export function loadRecord(dataDir: string, id: string): ImportRecord | undefined {
  try {
    const r = JSON.parse(fs.readFileSync(recordFile(dataDir, id), "utf8")) as ImportRecord;
    return r && r.version === 1 && r.game === id ? r : undefined;
  } catch {
    return undefined;
  }
}

export function saveRecord(dataDir: string, r: ImportRecord): void {
  const file = recordFile(dataDir, r.game);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(r, null, 1)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}
