// What the studio opens on: which game of the studio, its config, and the person's settings for that game (the theme and the
// tab). Pure apart from noting the game as opened, so it is tested without a terminal.
import type { HubConfig } from "../config.ts";
import { chooseGame, effectiveSettings, findGame, gamesOf, noteOpened, withGame, type Game } from "../games.ts";
import { isThemeName, type ThemeName } from "./palettes.ts";
import type { StudioTab } from "../workspace/saved.ts";

export interface Start {
  /** The game shown, when the studio holds several or one was asked for. */
  game?: Game;
  index: number;
  all: Game[];
  /** The config as that game sees it (the studio's own, for a one-game studio). */
  cfg: HubConfig;
  theme?: ThemeName;
  /** The tab the game opens on, when nothing asked for another. */
  tab?: StudioTab;
}

export function pickStart(cfgAll: HubConfig, o: { game?: string; shared: boolean; mode?: string; open?: string; pane?: boolean; settingsFile?: string }): Start {
  const all = gamesOf(cfgAll);
  // The shared studio's computer is everyone's: no "last opened" there, so a co-dev's game is the one they asked for, else the first.
  const game = all.length > 1 || o.game ? (o.shared ? findGame(all, o.game ?? all[0].id) : chooseGame(cfgAll, o.game, o.settingsFile)) : undefined;
  if (game && !o.shared) noteOpened(game.id, Date.now(), o.settingsFile);
  const mine = o.shared ? {} : effectiveSettings(game?.id, o.settingsFile);
  return {
    ...(game ? { game } : {}),
    index: game ? all.findIndex((g) => g.id === game.id) : 0,
    all,
    cfg: game ? withGame(cfgAll, game.id) : cfgAll,
    ...(isThemeName(mine.theme) ? { theme: mine.theme } : {}),
    ...(mine.tab && !o.pane && !o.mode && !o.open ? { tab: mine.tab } : {}),
  };
}
