// `ggd doctor`: what this computer has and what it lacks. The required tools and a valid config are checked first; then
// the optional tools, each with what it unlocks; then the bridge service. It reads statuses and versions only: it never
// prints a token, and `gh auth status`'s output is not shown, only whether it succeeded.
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { loadConfig } from "./config.ts";
import { ghBin } from "./save.ts";
import { version } from "./self.ts";

export type Run = (cmd: string, args: string[]) => Promise<{ ok: boolean; out: string }>;

export const realRun: Run = (cmd, args) =>
  new Promise((resolve) => execFile(cmd, args, { timeout: 8000, encoding: "utf8" }, (err, stdout) => resolve({ ok: !err, out: String(stdout ?? "").trim() })));

/** The optional tools, and what each one unlocks. */
export const OPTIONAL: { bin: string; env?: string; args: string[]; unlocks: string; version?: boolean }[] = [
  { bin: "glasswitness", env: "GLASSWITNESS_BIN", args: ["--version"], unlocks: "the work board and Feature Dump (project Ions and ideas), and the studio's project tabs" },
  { bin: "buildtime", env: "BUILDTIME_BIN", args: ["--version"], unlocks: "build-time forecasts in the studio's project overview" },
  { bin: "rex", env: "REX_BIN", args: ["version"], unlocks: "`ggd workspace`: the multi-terminal workspace, and agent panes beside the studio" },
  { bin: "tmux", args: ["-V"], unlocks: "nothing in the hub yet (the workspace layouts use Rex); listed so a later multiplexer layout can be offered" },
  { bin: "tailscale", env: "TAILSCALE_BIN", args: ["version"], unlocks: "the web hub for a team and the shared studio's sign-in by tailnet identity" },
  { bin: "docker", args: ["--version"], unlocks: "the shared studio's container (docker-compose.yml)" },
];

export interface DoctorDeps {
  run?: Run;
  /** The config file to check (it is only an error when it exists but is wrong). */
  config: string;
  /** The bridge service's state line, or undefined where there is no service (Windows). */
  service?: () => Promise<string>;
  /** The host-mode line (ggd host), or undefined where there is none (Windows). */
  host?: () => Promise<string>;
  /** A line when a newer GlassGames is known (from the daily check); nothing otherwise. */
  update?: () => Promise<string | undefined>;
  env?: NodeJS.ProcessEnv;
}

export interface Report {
  lines: string[];
  /** Whether everything required is in place. */
  ok: boolean;
}

export async function doctor(d: DoctorDeps): Promise<Report> {
  const run = d.run ?? realRun;
  const env = d.env ?? process.env;
  const lines: string[] = [];
  let ok = true;
  const line = (mark: "ok" | "!!" | "--", text: string) => lines.push(`${mark.padEnd(3)}${text}`);
  line("ok", `ggd ${version()}`);
  const newer = await d.update?.().catch(() => undefined);
  if (newer) line("--", newer);

  const major = Number(process.versions.node.split(".")[0]);
  if (major >= 24) line("ok", `node ${process.versions.node}`);
  else (ok = false), line("!!", `node ${process.versions.node}: this needs 24 or newer`);

  const git = await run("git", ["--version"]);
  if (git.ok) line("ok", git.out);
  else (ok = false), line("!!", "git: not found (the hub reads the game's repo with it; ggd deps install git sets it up, after asking)");

  // Sign-in state only: the command's own output (which names the account) is not shown.
  const gh = await run(ghBin(env), ["auth", "status"]);
  if (gh.ok) line("ok", "gh: signed in");
  else if ((await run(ghBin(env), ["--version"])).ok) line("--", "gh: installed, not signed in (gh auth login): GitHub bugs and pull requests stay off in the studio");
  else line("--", "gh: not installed (ggd deps install gh fetches it): GitHub bugs and pull requests stay off in the studio");

  if (!fs.existsSync(d.config)) line("--", `config: ${d.config} doesn't exist yet (ggd init)`);
  else {
    try {
      const cfg = loadConfig(d.config);
      line("ok", `config: ${d.config} (${cfg.sources.length} source${cfg.sources.length === 1 ? "" : "s"}, ${Object.keys(cfg.people).length} ${Object.keys(cfg.people).length === 1 ? "person" : "people"})`);
      for (const s of cfg.sources) {
        if (!fs.existsSync(path.join(s.repo, ".git"))) line("!!", `source ${s.id}: ${s.repo} is not a git checkout`), (ok = false);
      }
    } catch (e) {
      ok = false;
      line("!!", `config: ${d.config}: ${(e as Error).message}`);
    }
  }

  lines.push("", "Optional tools:");
  for (const t of OPTIONAL) {
    const r = await run(env[t.env ?? ""] ?? t.bin, t.args);
    line(r.ok ? "ok" : "--", `${t.bin}: ${r.ok ? "found" : `not found${t.bin === "tailscale" || t.bin === "docker" ? ` (ggd deps install ${t.bin} sets it up, after asking)` : ""}`}: ${t.unlocks}`);
  }

  if (d.service) {
    lines.push("");
    line("--", await d.service().catch((e) => `bridge service: ${(e as Error).message}`));
  }
  if (d.host) line("--", await d.host().catch((e) => `host mode: ${(e as Error).message}`));
  return { lines, ok };
}
