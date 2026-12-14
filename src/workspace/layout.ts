// Building a layout in Rex: the first pane, then the splits, through an injected exec so tests use a fake.
import { cleanText } from "./emblem.ts";
import { firstLeaf, LAYOUTS, leaves, paneArgv, type Node, type PaneSpec } from "./layouts.ts";
import type { LayoutName, WindowMode } from "./saved.ts";

/** Runs `rex ARGS` and returns its stdout (throws on failure). */
export type RexExec = (args: string[]) => string;

export interface BuildOpts {
  project: string;
  /** The hub's folder: the panes run from it. */
  hubDir: string;
  config?: string;
  /** Passed to the agent pane (--agent X, --start). */
  agentArgs?: string[];
  /** user@host of the shared studio: studio panes become SSH sessions to it. */
  remote?: string;
  /** The game (its id) the panes open on, when the studio holds several. */
  game?: string;
  mode: WindowMode;
  /** The person's own pane (REX_BLOCK): a half layout is split beside it. */
  anchor?: string;
  node?: string;
  cli?: string;
  /** A pane already open with the layout's first pane in it (a new Rex session's first tab): the splits go from it. */
  opened?: string;
}

export interface Built {
  window?: string;
  /** Every block the layout opened. */
  blocks: string[];
  panes: Record<string, string>;
  origin?: string;
}

const BLOCK = /block:[0-9a-f-]{36}/;
const WINDOW = /window:[0-9a-f-]{36}/;

export function blockIdIn(out: string): string | undefined {
  try {
    const o = JSON.parse(out) as Record<string, unknown>;
    const ids = o.block_ids;
    if (Array.isArray(ids) && typeof ids[0] === "string" && BLOCK.test(ids[0])) return ids[0];
    if (typeof o.block_id === "string" && BLOCK.test(o.block_id)) return o.block_id;
  } catch {
    // fall through
  }
  return BLOCK.exec(out)?.[0];
}
export const windowIdIn = (out: string): string | undefined => WINDOW.exec(out)?.[0];

/** `onOpen` is told after every block that opens (and the window), so a failure part-way still leaves a record to close. */
export function buildLayout(rex: RexExec, name: LayoutName, o: BuildOpts, onOpen?: (so_far: Built) => void): Built {
  const tree = LAYOUTS[name].tree;
  const argvOf = (p: PaneSpec) => paneArgv(p, { config: o.config, agentArgs: o.agentArgs, node: o.node, cli: o.cli, remote: o.remote, game: o.game });
  const label = (p: PaneSpec) => cleanText(p.label).slice(0, 40);
  const built: Built = { blocks: [], panes: {} };
  const first = firstLeaf(tree);
  let firstBlock: string | undefined;
  if (o.opened) {
    firstBlock = o.opened;
    rex(["block", "rename", firstBlock, label(first)]);
  } else if (o.mode === "half") {
    if (!o.anchor) throw new Error("A half layout goes beside your pane, and Rex isn't showing this terminal.");
    firstBlock = blockIdIn(rex(["split", "-b", o.anchor, "--split=right", "--ratio", "50", "--focus=false", "--label", label(first), "-c", o.hubDir, "--json", "--", ...argvOf(first)]));
    built.origin = o.anchor;
  } else {
    const out = rex(["window", "new", cleanText(o.project).slice(0, 40) || "GlassGames", "--json", "-c", o.hubDir, "--", ...argvOf(first)]);
    firstBlock = blockIdIn(out);
    built.window = windowIdIn(out);
    if (firstBlock) {
      built.blocks.push(firstBlock);
      onOpen?.({ ...built, blocks: [...built.blocks] });
      rex(["block", "rename", firstBlock, label(first)]);
    }
  }
  if (!firstBlock) throw new Error("rex did not say which pane it opened.");
  if (!built.blocks.includes(firstBlock)) {
    built.blocks.push(firstBlock);
    onOpen?.({ ...built, blocks: [...built.blocks] });
  }

  const realize = (node: Node, block: string): void => {
    if ("pane" in node) {
      built.panes[node.pane.label] = block;
      return;
    }
    const lead = firstLeaf(node.b);
    const id = blockIdIn(rex(["split", "-b", block, `--split=${node.split}`, "--ratio", String(Math.round((1 - node.ratio) * 100)), "--focus=false", "--label", label(lead), "-c", o.hubDir, "--json", "--", ...argvOf(lead)]));
    if (!id) throw new Error("rex did not say which pane it opened.");
    built.blocks.push(id);
    onOpen?.({ ...built, blocks: [...built.blocks] });
    realize(node.a, block);
    realize(node.b, id);
  };
  realize(tree, firstBlock);
  const agent = leaves(tree).find((p) => p.kind === "agent");
  if (agent) rex(["focus", built.panes[agent.label]]);
  return built;
}

/** One argument as a POSIX shell reads it. */
export const q = (a: string) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`);

/** What to run by hand when Rex isn't there: one terminal per pane. */
export function manualCommands(name: LayoutName, o: BuildOpts): string[] {
  const out: string[] = [];
  for (const p of leaves(LAYOUTS[name].tree)) out.push(`# ${cleanText(p.label)}`, `cd ${q(o.hubDir)} && ${paneArgv(p, { config: o.config, agentArgs: o.agentArgs, node: o.node, cli: o.cli, remote: o.remote, game: o.game }).map(q).join(" ")}`);
  return out;
}
