// How the hub finds itself: run from source (`node src/cli.ts`) or as a single executable (`ggd`).
//
// Every place that starts the hub's own command goes through selfArgv(), and every file read beside the code goes
// through readAsset(), so a packaged build (no .ts files on disk) behaves like the source tree.
import fs from "node:fs";
import os from "node:os";
import sea from "node:sea";
import path from "node:path";

/** True inside a Node single executable. */
export const packaged: boolean = sea.isSea();

/** The source tree's root. Meaningless when packaged (the build replaces import.meta.dirname with a placeholder). */
const SRC_ROOT = path.resolve(import.meta.dirname, "..");

/** The cli's script when running from source. */
export const CLI_SOURCE = path.join(SRC_ROOT, "src", "cli.ts");

/** Where the config's relative defaults live: the source tree, or the folder a packaged build is run from. */
export const HUB_ROOT: string = packaged ? process.cwd() : SRC_ROOT;

/**
 * The config file used when none is named: GLASSGAMES_CONFIG if set (the container sets it), else `hub.json` in the
 * source tree, or in the user's config folder when packaged (a binary has no tree, and the folder it's run from is
 * an accident).
 */
export function defaultConfig(env: NodeJS.ProcessEnv = process.env): string {
  if (env.GLASSGAMES_CONFIG) return env.GLASSGAMES_CONFIG;
  if (!packaged) return path.join(SRC_ROOT, "hub.json");
  const base = env.XDG_CONFIG_HOME && path.isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : path.join(os.homedir(), ".config");
  return path.join(base, "glassgames", "hub.json");
}

/**
 * The command that runs one of this program's subcommands: `node <cli.ts> <sub>` from source, `<binary> <sub>` packaged.
 * `o.cli` (and `o.node`) name another program, for tests and for panes started by a different checkout.
 */
export function selfArgv(sub: string[], o: { node?: string; cli?: string } = {}): string[] {
  const node = o.node ?? process.execPath;
  if (o.cli !== undefined) return [node, o.cli, ...sub];
  return packaged ? [node, ...sub] : [node, CLI_SOURCE, ...sub];
}

/** A file shipped beside the code (web/app.js, assets/emblem/mark-sage.png, src/cli.ts): from the executable's assets when packaged. */
export function readAsset(key: string): Buffer | undefined {
  try {
    return packaged ? Buffer.from(sea.getRawAsset(key)) : fs.readFileSync(path.join(SRC_ROOT, key));
  } catch {
    return undefined;
  }
}

/** The guides a new game starts with (assets/starter/guides, copied to guides/ in the game: src/stage.ts). */
export const STARTER_GUIDES = ["README.md", "languages-and-engines.md", "platform-pc.md", "platform-web.md", "platform-mobile.md", "platform-console.md", "agent-routing.md"] as const;

/** License texts shipped beside pinned downloads (src/tools.ts names them per tool: its test checks this list covers them). */
export const LICENSE_FILES = ["colima-LICENSE.txt", "lima-LICENSE.txt", "docker-cli-LICENSE.txt", "docker-cli-NOTICE.txt", "podman-LICENSE.txt", "wsl-LICENSE.txt", "gh-LICENSE.txt", "node-LICENSE.txt", "codex-LICENSE.txt", "tailscale-LICENSE.txt"] as const;

/** The files a packaged build embeds (the build script reads this list). */
export const ASSET_FILES = ["src/cli.ts", "src/games_cmd.ts", "assets/emblem/mark-sage.png", "web/app.js", "web/index.html", "web/style.css", ...STARTER_GUIDES.map((g) => `assets/starter/guides/${g}`), ...LICENSE_FILES.map((f) => `assets/licenses/${f}`)] as const;

/** Set by the build (esbuild define); undefined when running from source. */
declare const __GGD_VERSION__: string | undefined;

/** This program's version: embedded at build time, else package.json. */
export function version(): string {
  if (typeof __GGD_VERSION__ === "string") return __GGD_VERSION__;
  return (JSON.parse(fs.readFileSync(path.join(SRC_ROOT, "package.json"), "utf8")) as { version: string }).version;
}
