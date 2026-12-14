// The coding agents the workspace can start, and how each one takes its "bypass permissions" setting.
import { spawnSync } from "node:child_process";
import fs from "node:fs";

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

export function onPath(cmd: string): boolean {
  if (!cmd) return false;
  if (cmd.includes("/")) return fs.existsSync(cmd);
  return spawnSync("sh", ["-c", 'command -v "$1"', "sh", cmd], { stdio: "ignore" }).status === 0;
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
