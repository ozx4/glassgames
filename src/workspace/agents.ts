// The coding agents the workspace can start, and how each one takes its "bypass permissions" setting.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { agentPathDirs, DEP_IDS, DEPS, find, type DepId, type DepsEnv } from "../deps.ts";

export interface AgentSpec {
  name: string;
  label: string;
  bin: string;
  /** The flag or setting that turns permission prompts off; undefined when the agent has none. */
  bypassLabel?: string;
  /** True when the agent is started with the hub's MCP tools (it takes an MCP config on the command line). */
  hubTools?: boolean;
  /**
   * The argv (and environment) to start it; `mcp` is the hub's MCP server config as JSON, given to agents that take one;
   * `prompt` is what it starts on (a new game's stand-up, src/stage.ts), given to agents that take one on the command line.
   */
  launch(bypass: boolean, mcp?: string, prompt?: string): { argv: string[]; env?: Record<string, string> };
  /** It takes `prompt` (it starts on a new game's brief); the others start as usual and are told to read AGENTS.md. */
  takesPrompt?: boolean;
}

const shell = () => process.env.SHELL || "/bin/zsh";

export const AGENTS: AgentSpec[] = [
  // The prompt comes first: --mcp-config takes every value after it.
  { name: "claude", label: "Claude Code", bin: "claude", bypassLabel: "--dangerously-skip-permissions", hubTools: true, takesPrompt: true, launch: (b, mcp, prompt) => ({ argv: ["claude", ...(prompt ? [prompt] : []), ...(mcp ? ["--mcp-config", mcp] : []), ...(b ? ["--dangerously-skip-permissions"] : [])] }) },
  { name: "codex", label: "Codex", bin: "codex", bypassLabel: "--dangerously-bypass-approvals-and-sandbox", takesPrompt: true, launch: (b, _mcp, prompt) => ({ argv: ["codex", ...(b ? ["--dangerously-bypass-approvals-and-sandbox"] : []), ...(prompt ? [prompt] : [])] }) },
  { name: "gemini", label: "Gemini CLI", bin: "gemini", bypassLabel: "--yolo", launch: (b) => ({ argv: ["gemini", ...(b ? ["--yolo"] : [])] }) },
  { name: "opencode", label: "OpenCode", bin: "opencode", bypassLabel: "OPENCODE_PERMISSION=allow", launch: (b) => ({ argv: ["opencode"], ...(b ? { env: { OPENCODE_PERMISSION: '{"*":"allow"}' } } : {}) }) },
  { name: "antigravity", label: "Antigravity", bin: "agy", launch: () => ({ argv: ["agy"] }) },
  { name: "hermes", label: "Hermes", bin: "hermes", launch: () => ({ argv: ["hermes"] }) },
];

export const SHELL_SPEC: AgentSpec = { name: "none", label: "Shell", bin: shell(), launch: () => ({ argv: [shell(), "-l"] }) };

/** The hub's MCP server as a Claude Code --mcp-config value. */
export const hubMcpConfig = (node: string, cli: string | undefined, config?: string, game?: string): string => JSON.stringify({ mcpServers: { "glassgames": { command: node, args: [...(cli ? [cli] : []), "mcp", ...(config ? ["--config", config] : []), ...(game ? ["--game", game] : [])] } } });

/** The dependency an agent's program is (claude, codex, gemini, opencode, agy as antigravity, hermes), if it is one. */
const depOf = (bin: string): DepId | undefined => DEP_IDS.find((i) => DEPS[i].bin === bin);

const realEnv = (): Pick<DepsEnv, "platform" | "arch" | "home" | "env" | "exists"> => ({ platform: process.platform, arch: process.arch, home: process.env.HOME ?? "", env: process.env, exists: fs.existsSync });

/** On the PATH, or where GlassGames and the vendors' installers put it (~/.local/bin, GlassGames' tools folder): the pane finds an agent it installed itself. */
export function onPath(cmd: string): boolean {
  if (!cmd) return false;
  if (cmd.includes("/")) return fs.existsSync(cmd);
  if (spawnSync("sh", ["-c", 'command -v "$1"', "sh", cmd], { stdio: "ignore" }).status === 0) return true;
  const id = depOf(cmd);
  return id !== undefined && find(id, realEnv()) !== undefined;
}

/**
 * The command to start an agent that is installed where the PATH doesn't reach (a managed Codex, Gemini CLI with its own
 * Node, a vendor's ~/.local/bin): its absolute path, and a PATH that has the folder it needs.
 */
export function resolveLaunch(l: { argv: string[]; env?: Record<string, string> }, e: Pick<DepsEnv, "platform" | "arch" | "home" | "env" | "exists"> = realEnv()): { argv: string[]; env?: Record<string, string> } {
  const id = depOf(l.argv[0]);
  const p = id ? find(id, e) : undefined;
  if (!id || !p) return l;
  const sep = e.platform === "win32" ? ";" : ":";
  // The pinned Node an agent needs goes first (only Gemini has one: its scripts say `env node`). The agent's own folder
  // (~/.local/bin, ~/.opencode/bin, node_modules/.bin) goes LAST, so nothing in it can stand in for a system tool such as git or ssh.
  const first = agentPathDirs(id, e);
  const path_ = [...first, ...(e.env.PATH ? [e.env.PATH] : []), path.dirname(p)].join(sep);
  return { argv: [p, ...l.argv.slice(1)], env: { ...l.env, PATH: path_ } };
}

export interface Choice {
  spec: AgentSpec;
  installed: boolean;
}

/** Every agent we know, installed or not, then the plain shell (always available). */
export function choices(has: (cmd: string) => boolean = onPath): Choice[] {
  return [...AGENTS.map((spec) => ({ spec, installed: has(spec.bin) })), { spec: SHELL_SPEC, installed: true }];
}

export const findSpec = (name: string): AgentSpec | undefined => (name === "shell" || name === "none" ? SHELL_SPEC : [...AGENTS, SHELL_SPEC].find((a) => a.name === name || a.bin === name));
