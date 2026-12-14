// The command line for src/engine_install.ts.
//
//   ggd engine install [--license-file F|-] [--yes] [--mcp] [--json]   fetch, verify and install the engine for your license
//   ggd engine status  [--license-file F|-] [--json]                   the installed version, and whether the license is valid
//   ggd engine update  [--license-file F|-] [--yes] [--json]           the same verified path, when the store has a newer one
//   ggd engine remove  [--yes] [--json]                                take it away (folder, link, PATH entry, MCP registration)
//   ggd engine register [--yes] [--json]                               register the engine's MCP server with your coding agent
//   ggd engine forget  --kind engine|membership [--json]               remove that saved license from this computer
//   ggd engine unlock  [--license-file F|-] [--json]                   check a pasted license with the store and save it where the apps keep theirs
//
// The license is read from the app's saved copy (or a file, or stdin with `-`), never from the command line. Purchases are
// made in the GlassGames app or on the site, not here. Nothing downloads without --yes (or a terminal's yes); the agent's MCP
// server is registered only with --mcp (or a terminal's yes).
import { engineStatus, installEngine, realEngineEnv, registerCommand, forgetLicense, removeEngine, storeConfig, unlockLicense } from "./engine_install.ts";

export const ENGINE_OPTIONS = ["license-file", "kind", "yes", "mcp", "json", "test-pubkey"];

export async function engineCommand(pos: string[], opt: Record<string, string | true>): Promise<number> {
  const unknown = Object.keys(opt).find((k) => !ENGINE_OPTIONS.includes(k));
  if (unknown) throw new Error(`ggd engine doesn't know --${unknown}`);
  const json = opt.json === true;
  const e = realEngineEnv((l) => void (json ? process.stderr.write(`${l}\n`) : console.log(l)));
  const sub = pos[0] ?? "status";
  const licenseFile = typeof opt["license-file"] === "string" ? (opt["license-file"] as string) : undefined;
  const yes = opt.yes === true;
  const print = (r: object, human: string): void => console.log(json ? JSON.stringify(r) : human);
  try {
    if (sub === "install" || sub === "update" || sub === "status") {
      const cfg = storeConfig(e.env, typeof opt["test-pubkey"] === "string" ? (opt["test-pubkey"] as string) : undefined, e.out);
      if (sub === "status") {
        const s = await engineStatus(e, { cfg, licenseFile });
        print(s, [`engine: ${s.installed ? `installed ${s.version} (${s.path})` : "not installed"}`, `license: ${s.license}${s.licenseKind ? ` (${s.licenseKind})` : ""}`, ...(s.latest ? [`latest: ${s.latest}${s.updateAvailable ? " (update available: ggd engine update)" : ""}`] : []), ...(s.message ? [s.message] : [])].join("\n"));
        return s.installed ? 0 : 1;
      }
      const r = await installEngine(e, { cfg, licenseFile, yes, mcp: opt.mcp === true, update: sub === "update", json });
      print(r, r.message + (r.mcpConfig && r.mcp === "no-agent" ? `\n${JSON.stringify(r.mcpConfig)}` : ""));
      return r.ok ? 0 : 1;
    }
    if (sub === "unlock") {
      const cfg = storeConfig(e.env, typeof opt["test-pubkey"] === "string" ? (opt["test-pubkey"] as string) : undefined, e.out);
      const r = await unlockLicense(e, { cfg, licenseFile });
      print(r, r.message);
      return r.ok ? 0 : 1;
    }
    if (sub === "forget") {
      const r = forgetLicense(e, typeof opt.kind === "string" ? opt.kind : undefined);
      print(r, r.message);
      return r.ok ? 0 : 1;
    }
    if (sub === "remove") {
      const r = await removeEngine(e, yes);
      print(r, r.message);
      return r.ok ? 0 : 1;
    }
    if (sub === "register") {
      const r = await registerCommand(e, yes || opt.mcp === true);
      print(r, r.message);
      return r.ok ? 0 : 1;
    }
    throw new Error("ggd engine install|status|update|remove|register|unlock|forget");
  } catch (err) {
    const msg = (err as Error).message;
    if (json) console.log(JSON.stringify({ ok: false, action: "refused", message: msg }));
    else console.error(msg);
    return 1;
  }
}
