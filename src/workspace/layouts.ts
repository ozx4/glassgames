// Layout presets: each a tree of Rex splits over panes {label, command}. Minimal, Standard, Verbose.
import path from "node:path";
import { selfArgv } from "../self.ts";
import { parseRemote, type LayoutName } from "./saved.ts";

export interface PaneSpec {
  label: string;
  /** "agent" runs the agent pane; "studio" runs the Terminal Studio (on one view when `view` is set). */
  kind: "agent" | "studio";
  view?: string;
}
export type Node = { pane: PaneSpec } | { split: "right" | "below"; /** the share the first side (a) gets */ ratio: number; a: Node; b: Node };

const agent: Node = { pane: { label: "agent", kind: "agent" } };
const studio = (view?: string, label = view ?? "studio"): Node => ({ pane: { label, kind: "studio", ...(view ? { view } : {}) } });
const col = (a: Node, b: Node, ratio: number): Node => ({ split: "below", ratio, a, b });
const row = (a: Node, b: Node, ratio: number): Node => ({ split: "right", ratio, a, b });

export const LAYOUTS: Record<LayoutName, { title: string; blurb: string; tree: Node }> = {
  minimal: { title: "Minimal", blurb: "the agent and the Terminal Studio", tree: row(agent, studio(), 0.55) },
  standard: { title: "Standard", blurb: "agent, studio and an activity feed", tree: row(col(agent, studio("activity"), 0.74), studio(), 0.62) },
  verbose: {
    title: "Verbose",
    blurb: "tasks, timeline, features, world, activity and the agent",
    tree: row(col(studio("tasks"), studio("timeline"), 0.5), row(col(agent, studio("activity"), 0.7), col(studio("features"), studio("world"), 0.5), 0.6), 0.28),
  },
};

export const leaves = (n: Node): PaneSpec[] => ("pane" in n ? [n.pane] : [...leaves(n.a), ...leaves(n.b)]);
export const firstLeaf = (n: Node): PaneSpec => ("pane" in n ? n.pane : firstLeaf(n.a));

/** The views the shared studio's SSH door opens with `pane <view>`. */
export const REMOTE_VIEWS = ["tasks", "timeline", "activity", "features", "github", "world", "assets", "scenes", "overview", "phases", "code"] as const;

/** The command a pane runs. With `remote`, studio panes are SSH sessions to the shared studio: `ssh -t -- user@host pane VIEW`. */
export function paneArgv(p: PaneSpec, o: { config?: string; agentArgs?: string[]; node?: string; cli?: string; remote?: string; game?: string }): string[] {
  if (o.remote !== undefined && p.kind === "studio") {
    parseRemote(o.remote);
    if (p.view !== undefined && !(REMOTE_VIEWS as readonly string[]).includes(p.view)) throw new Error(`The shared studio has no "${p.view}" view.`);
    // A game of the studio: `pane VIEW GAME` (the door opens that game's view), and `game GAME` for the whole studio.
    if (o.game !== undefined && !/^[a-z0-9][a-z0-9-]{0,39}$/.test(o.game)) throw new Error(`"${o.game.slice(0, 40)}" isn't a game id`);
    return ["ssh", "-t", "--", o.remote, ...(p.view ? ["pane", p.view, ...(o.game ? [o.game] : [])] : o.game ? ["game", o.game] : [])];
  }
  const base = selfArgv([], o);
  const cfg = [...(o.config ? ["--config", o.config] : []), ...(o.game ? ["--game", o.game] : [])];
  return p.kind === "agent" ? [...base, "workspace", "agent-pane", ...cfg, ...(o.agentArgs ?? [])] : [...base, "studio", ...(p.view ? ["--pane", p.view] : []), ...cfg];
}
