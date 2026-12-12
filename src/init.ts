// `ggd init`: write a starter hub.json for a new project: the game's repo, the command that prints its asset manifest,
// and the people. Nothing else is asked; every other setting has a default (see config.ts), and the task list needs
// no setting.
//
//   ggd init [--game PATH] [--asset-command "CMD {repo}"] [--name NAME] [--people login=role,login=role] [--force] [--config FILE]
//
// Missing answers are asked for when there is a terminal. The file is checked with the same parser every command uses.
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import { parseConfig, ROLES, type Role } from "./config.ts";

export interface InitAnswers {
  /** The game's repo: where its art code lives. */
  game: string;
  /** The command that prints the asset manifest; "{repo}" becomes the repo's path. */
  command: string[];
  name?: string;
  /** Tailscale or GitHub logins and their roles. */
  people?: Record<string, Role>;
}

/** Split a command line on spaces; "double quotes" keep words together. No other quoting: it is a list of words, not a shell line. */
export function splitCommand(line: string): string[] {
  return [...line.matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2]);
}

/** `a@x=dev,b@y=viewer` into logins and roles. */
export function parsePeople(text: string): Record<string, Role> {
  const people: Record<string, Role> = {};
  for (const part of text.split(",").map((p) => p.trim()).filter(Boolean)) {
    const [login, role = "dev"] = part.split("=").map((p) => p.trim());
    if (!login || !(ROLES as readonly string[]).includes(role)) throw new Error(`--people: "${part}" should be login=owner|dev|viewer`);
    people[login] = role as Role;
  }
  return people;
}

/** The starter config, as the object to write. `configDir` is where the file will live (the game's path is kept relative to it when it is below it). */
export function starterConfig(a: InitAnswers, configDir: string): Record<string, unknown> {
  const repo = path.resolve(configDir, a.game);
  const rel = path.relative(configDir, repo);
  const id = path.basename(repo).toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "game";
  const name = a.name?.trim() || path.basename(repo);
  const config = {
    name: `${name} hub`,
    host: "127.0.0.1",
    port: 8787,
    // The hub on your own computer: requests from this computer are yours.
    localOwner: true,
    hostnames: ["localhost", "127.0.0.1"],
    people: a.people ?? {},
    sources: [{ id, name, repo: rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel : repo, command: a.command }],
    dataDir: "data",
  };
  // The same check every command runs on the file.
  parseConfig(config, configDir);
  return config;
}

/** Write the starter config; refuses to replace a file unless `force`. Returns the file's path. */
export function writeStarter(file: string, a: InitAnswers, force = false): string {
  const abs = path.resolve(file);
  if (fs.existsSync(abs) && !force) throw new Error(`${abs} already exists (--force replaces it)`);
  if (!fs.statSync(path.resolve(path.dirname(abs), a.game), { throwIfNoEntry: false })?.isDirectory()) throw new Error(`The game's folder doesn't exist: ${path.resolve(path.dirname(abs), a.game)}`);
  const config = starterConfig(a, path.dirname(abs));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, `${JSON.stringify(config, null, 2)}\n`);
  return abs;
}

/** Ask for what the flags left out (needs a terminal). */
export async function initCommand(opt: { game?: string; command?: string; name?: string; people?: string; force?: boolean }, file: string, io: { tty: boolean } = { tty: !!process.stdin.isTTY }): Promise<string> {
  let { game, command } = opt;
  if ((!game || !command) && io.tty) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
      game ??= (await rl.question("Path to the game's repo: ")).trim();
      command ??= (await rl.question("Command that prints its asset manifest (use {repo} for the repo's path): ")).trim();
    } finally {
      rl.close();
    }
  }
  if (!game) throw new Error("init needs the game's repo: --game PATH");
  if (!command) throw new Error('init needs the asset source command: --asset-command "node tools/export.ts {repo}"');
  const people = opt.people ? parsePeople(opt.people) : {};
  return writeStarter(file, { game, command: splitCommand(command), ...(opt.name ? { name: opt.name } : {}), people }, opt.force === true);
}
