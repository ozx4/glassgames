// `ggd games open` and the MCP tool game_open: the workspace opened on one game, with that person's settings for it
// (layout, and through the panes, theme, tab and agent). Prints nothing: callers say what happened.
import { loadConfig } from "./config.ts";
import { chooseGame, effectiveSettings, noteOpened } from "./games.ts";
import { launchWorkspace, realLaunchDeps, TERMINAL_APPS, type LaunchDeps, type Launched, type TerminalApp } from "./workspace/launch.ts";
import { LAYOUTS } from "./workspace/layouts.ts";
import { settingsPath } from "./workspace/saved.ts";

export interface OpenedGame extends Launched {
  game: string;
  name: string;
  layout: string;
}

export async function openGame(configFile: string, key: string, o: { terminal?: string; quiet?: boolean; settingsFile?: string; noAutoStart?: boolean } = {}, deps: LaunchDeps = realLaunchDeps()): Promise<OpenedGame> {
  if (o.terminal !== undefined && !(TERMINAL_APPS as readonly string[]).includes(o.terminal)) throw new Error(`--terminal is one of ${TERMINAL_APPS.join(", ")}`);
  const file = o.settingsFile ?? settingsPath();
  const cfg = loadConfig(configFile);
  const g = chooseGame(cfg, key, file);
  const s = effectiveSettings(g.id, file);
  const layout = s.layout ?? "minimal";
  if (!Object.hasOwn(LAYOUTS, layout)) throw new Error(`layout is one of ${Object.keys(LAYOUTS).join(", ")}`);
  noteOpened(g.id, Date.now(), file);
  // A co-dev's workspace: the shared studio over SSH, and the agent in their own copy of the game.
  const remote = s.remote;
  const dir = (remote !== undefined ? s.repo : undefined) ?? g.repo ?? process.cwd();
  const agentArgs = [...(remote !== undefined ? ["--repo", dir] : []), ...(o.noAutoStart ? ["--no-auto-start"] : [])];
  const r = await launchWorkspace({ name: g.name, dir, layout: layout as keyof typeof LAYOUTS, agentArgs, game: g.id, ...(remote !== undefined ? { remote } : { config: configFile }), ...(o.terminal ? { only: o.terminal as TerminalApp } : {}), quiet: o.quiet === true }, deps);
  return { ...r, game: g.id, name: g.name, layout };
}
