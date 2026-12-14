// The one call setup makes after it writes hub.json: fill the new studio from a game repo that already exists. It
// runs with setup's own program runner (so a test's fakes apply), says one line, and never fails setup.
import { autoImport } from "./index.ts";

type Run = (cmd: string, args: string[], o: { timeoutMs: number }) => Promise<{ ok: boolean; out: string; err: string }>;

export async function importForSetup(configFile: string, run: Run, say: (line: string) => void): Promise<void> {
  const report = await autoImport(configFile, undefined, { run: (cmd, args, o) => run(cmd, args, { timeoutMs: o.timeoutMs }), gh: (args) => run("gh", args, { timeoutMs: 30_000 }) });
  if (!report) return;
  const t = report.tasks;
  say(`Imported from the game's repo: ${report.assets.total} assets, ${t.added} tasks${report.config.name ? `, named ${report.config.name}` : ""} (ggd games import ${report.game} says more).`);
}
