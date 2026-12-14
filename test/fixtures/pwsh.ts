// PowerShell for the tests that parse generated scripts with its own parser. Every call gets its own temp HOME and cache
// folders: pwsh keeps a startup-profile cache under ~/.cache/powershell, and parallel test files sharing the real one
// corrupted it (every later pwsh crashed with "Stack overflow"). The probe runs once; without a working pwsh the tests
// skip with the reason, never fail.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const sandbox = (): NodeJS.ProcessEnv => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ggd-pwsh-"));
  return { ...process.env, HOME: home, USERPROFILE: home, XDG_CACHE_HOME: path.join(home, ".cache"), XDG_CONFIG_HOME: path.join(home, ".config"), XDG_DATA_HOME: path.join(home, ".local", "share"), POWERSHELL_TELEMETRY_OPTOUT: "1", DOTNET_CLI_HOME: home };
};

/** Why these tests can't run here, or undefined when pwsh works. */
export const PWSH_SKIP: string | undefined = (() => {
  const r = spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", "'ok'"], { encoding: "utf8", env: sandbox(), timeout: 60_000 });
  if (r.error) return `pwsh isn't available (${(r.error as NodeJS.ErrnoException).code ?? r.error.message}): the PowerShell-parser tests are skipped`;
  if (r.status !== 0 || r.stdout.trim() !== "ok") return `pwsh did not run a trivial command (exit ${r.status}: ${(r.stderr || r.stdout).trim().split("\n")[0]?.slice(0, 120)}): the PowerShell-parser tests are skipped`;
  return undefined;
})();

/** Runs pwsh -Command with a private HOME and cache, and returns its stdout. */
export const pwsh = (command: string): string => execFileSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", command], { encoding: "utf8", env: sandbox() });
