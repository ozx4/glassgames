// The bridge as a background service on the owner's computer (launchd on a Mac, a systemd user unit on Linux), so it
// runs whether or not a terminal is open:
//
//   ggd bridge install     write the service and start it (again, if it was running)
//   ggd bridge status      whether it's running and answering
//   ggd bridge uninstall   stop it and remove the service
//
// It runs the bridge (`bridge-serve`) as the owner, on 127.0.0.1 only, with the PATH that finds glasswitness, gh and
// buildtime, and the service manager starts it again if it stops. Logs: ~/Library/Logs/glassgames-bridge.log on a
// Mac; on Linux, `journalctl --user -u glassgames-bridge`.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { post } from "./bridge.ts";
import { DOCKER_APP_BIN } from "./host_run.ts";
import { HUB_ROOT, packaged, selfArgv } from "./self.ts";
import { MIRROR_NAME } from "./host_core.ts";

export const LABEL = "dev.glassgames.bridge";
/** Where the service runs: the source tree, or (a packaged ggd has none) the home folder, never wherever install ran. */
const HUB = packaged ? os.homedir() : HUB_ROOT;
/** The repo mirror's parent: beside the source tree (docker-compose.yml mounts ../hub-mirror), or in the user's data folder. */
export const mirrorRoot = (home = os.homedir()): string => (packaged ? path.join(home, ".local", "share", "glassgames", "hub-mirror") : path.join(path.dirname(HUB_ROOT), "hub-mirror"));
export const UNIT = "glassgames-bridge.service";

const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** The service's definition: the bridge with the owner's config, the repo mirror beside the hub, its logs. */
export interface ServiceOptions {
  node: string;
  config: string;
  mirror?: string;
  port: number;
  home: string;
  /** Linux: the socket the bridge listens on instead of the port (a container there can't reach the host's loopback). */
  socket?: string;
  /** XDG_CONFIG_HOME as the installing shell had it: the service must read the same host state `ggd host up` wrote. */
  configHome?: string;
}

/** The program and arguments the service runs: this program's `bridge-serve`, with the owner's config. */
function serviceArgs(o: ServiceOptions): string[] {
  // A line break would end the plist string or the unit's ExecStart line and start something else.
  for (const v of [o.node, o.config, o.mirror ?? "", o.socket ?? "", o.home]) if (/[\r\n\0]/.test(v)) throw new Error("a path with a line break can't go in a service definition");
  const where = o.socket ? ["--socket", o.socket] : ["--port", String(o.port)];
  return [...selfArgv(["bridge-serve"], { node: o.node }), "--config", o.config, ...where, ...(o.mirror ? ["--mirror", o.mirror] : [])];
}

/** The PATH the service runs with. System folders first: git and friends run with the owner's GitHub sign-in, so they're
 * found where the system keeps them before any folder the owner's own programs can write to (glasswitness and
 * buildtime live only in ~/.local/bin). */
function servicePath(o: ServiceOptions, system: string[]): string {
  return [...system, path.join(o.home, ".local", "bin"), path.dirname(o.node)].join(":");
}

export function plist(o: ServiceOptions): string {
  const args = serviceArgs(o);
  // Docker Desktop's own CLI folder: `ggd host`'s supervisor runs `docker` from the service, and a Mac without the
  // /usr/local/bin links (Docker Desktop makes them only if you let it) still has it there. It comes before Homebrew's
  // folder, which any admin account can write to; only its owner writes Docker Desktop's.
  const pathVar = servicePath(o, ["/usr/bin", "/bin", "/usr/sbin", "/sbin", DOCKER_APP_BIN, "/opt/homebrew/bin", "/usr/local/bin"]);
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args.map((a) => `    <string>${xml(a)}</string>`).join("\n")}
  </array>
  <key>WorkingDirectory</key><string>${xml(HUB)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>${xml(pathVar)}</string>
    <key>HOME</key><string>${xml(o.home)}</string>${o.configHome ? `
    <key>XDG_CONFIG_HOME</key><string>${xml(o.configHome)}</string>` : ""}
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>${xml(path.join(o.home, "Library", "Logs", "glassgames-bridge.log"))}</string>
  <key>StandardErrorPath</key><string>${xml(path.join(o.home, "Library", "Logs", "glassgames-bridge.log"))}</string>
</dict>
</plist>
`;
}

type Exec = (cmd: string, args: string[]) => string;
const run: Exec = (cmd, args) => execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 15_000 });

/** One word of a systemd command line or value: quoted, with `\\`, `"`, `%` and `$` made literal. */
const sd = (a: string) => `"${a.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%").replace(/\$/g, "$$$$")}"`;

/** The Linux service's definition: a systemd user unit for the same command. Pure, so it can be read and tested. */
export function unit(o: ServiceOptions): string {
  const pathVar = servicePath(o, ["/usr/local/bin", "/usr/bin", "/bin", "/usr/local/sbin", "/usr/sbin", "/sbin"]);
  return `[Unit]
Description=GlassGames bridge (the shared studio's door to this computer)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=${serviceArgs(o).map(sd).join(" ")}
WorkingDirectory=${HUB.replace(/%/g, "%%")}
Environment=${sd(`PATH=${pathVar}`)}
Environment=${sd(`HOME=${o.home}`)}${o.configHome ? `
Environment=${sd(`XDG_CONFIG_HOME=${o.configHome}`)}` : ""}
Restart=always
RestartSec=10
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=default.target
`;
}

export const unitPath = (home = os.homedir()): string => path.join(home, ".config", "systemd", "user", UNIT);

export function plistPath(home = os.homedir()): string {
  return path.join(home, "Library", "LaunchAgents", `${LABEL}.plist`);
}

/**
 * Where the bridge listens on Linux: a socket in the user's runtime folder (/run/user/UID, the user's alone), whose
 * own folder the container mounts (docker/compose.linux.yml).
 */
export function linuxSocket(home = os.homedir(), env: NodeJS.ProcessEnv = process.env): string {
  const runtime = env.XDG_RUNTIME_DIR && path.isAbsolute(env.XDG_RUNTIME_DIR) ? env.XDG_RUNTIME_DIR : path.join(home, ".local", "state");
  return path.join(runtime, "glassgames", "bridge.sock");
}

/** After a Linux install: a user service stops at logout unless the account lingers. */
export const LINGER_HINT = "To keep the bridge running after you log out (and start it at boot): loginctl enable-linger $USER";

/** `game`: the mirror's folder name (gameOf in host_core.ts), when hub.json names a game to mirror. */
type ServiceTarget = { config: string; game?: string; port?: number; home?: string; exec?: Exec; platform?: NodeJS.Platform };

/** The file the service is defined in, and what it holds: pure but for the home folder, so `ensure` can compare. */
export function definition(o: ServiceTarget): { file: string; text: string } {
  const platform = o.platform ?? process.platform;
  if (platform !== "darwin" && platform !== "linux") throw new Error("the bridge service is for a Mac (launchd) or Linux (systemd)");
  const home = o.home ?? os.homedir();
  if (o.game !== undefined && !MIRROR_NAME.test(o.game)) throw new Error(`"${o.game.slice(0, 40)}" isn't a folder name for the mirror`);
  const mirror = o.game ? path.join(mirrorRoot(home), o.game) : undefined;
  const def: ServiceOptions = { node: process.execPath, config: o.config, ...(mirror ? { mirror } : {}), port: o.port ?? 8791, home, ...(platform === "linux" ? { socket: linuxSocket(home) } : {}), ...configHomeOf(process.env) };
  return platform === "linux" ? { file: unitPath(home), text: unit(def) } : { file: plistPath(home), text: plist(def) };
}

/** XDG_CONFIG_HOME when the installing shell sets one (absolute, one line): the service is given the same. */
function configHomeOf(env: NodeJS.ProcessEnv): { configHome?: string } {
  const v = env.XDG_CONFIG_HOME;
  return v && path.isAbsolute(v) && !/[\r\n\0]/.test(v) ? { configHome: v } : {};
}

export function install(o: ServiceTarget): string {
  const platform = o.platform ?? process.platform;
  const { file, text } = definition(o);
  const exec = o.exec ?? run;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, { mode: 0o644 });
  if (platform === "linux") {
    // Running already: it takes the new definition by a restart, as launchd's out-then-in does below.
    const wasActive = isActive(exec);
    exec("systemctl", ["--user", "daemon-reload"]);
    exec("systemctl", ["--user", "enable", "--now", UNIT]);
    if (wasActive) exec("systemctl", ["--user", "restart", UNIT]);
    return file;
  }
  const domain = `gui/${process.getuid!()}`;
  // Started again with the new definition: out first (if it was in), then in.
  try {
    exec("launchctl", ["bootout", `${domain}/${LABEL}`]);
  } catch {
    // Not loaded yet.
  }
  // launchd may still be taking the old one down: try again for a few seconds.
  for (let i = 0; ; i++) {
    try {
      exec("launchctl", ["bootstrap", domain, file]);
      break;
    } catch (e) {
      if (i >= 8) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
    }
  }
  return file;
}

/** systemd's word for the unit (`active`, `inactive`, `failed`…): `is-active` exits non-zero for all but `active`. */
function unitState(exec: Exec): string {
  try {
    return exec("systemctl", ["--user", "is-active", UNIT]).trim();
  } catch (e) {
    const out = (e as { stdout?: unknown }).stdout;
    return typeof out === "string" && out.trim() ? out.trim() : "not installed";
  }
}
const isActive = (exec: Exec): boolean => unitState(exec) === "active";

export function uninstall(o: { home?: string; exec?: Exec; platform?: NodeJS.Platform } = {}): void {
  const exec = o.exec ?? run;
  if ((o.platform ?? process.platform) === "linux") {
    try {
      exec("systemctl", ["--user", "disable", "--now", UNIT]);
    } catch {
      // Not installed.
    }
    fs.rmSync(unitPath(o.home), { force: true });
    try {
      exec("systemctl", ["--user", "daemon-reload"]);
    } catch {
      // No user manager to tell (a plain container): the file is gone.
    }
    return;
  }
  try {
    exec("launchctl", ["bootout", `gui/${process.getuid!()}/${LABEL}`]);
  } catch {
    // Not loaded.
  }
  fs.rmSync(plistPath(o.home), { force: true });
}

/** What the service manager and the bridge's own port say. */
export interface Probe {
  /** "running", "installed, not running", "installed, not running (failed)" or "not installed". */
  loaded: string;
  running: boolean;
  /** Something answers on the bridge's address (with "who are you?"). */
  answers: boolean;
  /** The bridge's address, for the line. */
  where: string;
  /** Where its log is. */
  logs: string;
}

export async function probe(o: { port?: number; socket?: string; exec?: Exec; platform?: NodeJS.Platform } = {}): Promise<Probe> {
  const exec = o.exec ?? run;
  const linux = (o.platform ?? process.platform) === "linux";
  let loaded = "not installed";
  if (linux) {
    const state = unitState(exec);
    loaded = state === "active" ? "running" : fs.existsSync(unitPath()) ? `installed, not running (${state})` : "not installed";
  } else {
    try {
      const out = exec("launchctl", ["print", `gui/${process.getuid!()}/${LABEL}`]);
      loaded = /state = running/.test(out) ? "running" : "installed, not running";
    } catch {
      // Not loaded.
    }
  }
  // It answers strangers with "who are you?" (401): that's it being there.
  const socket = linux ? (o.socket ?? linuxSocket()) : undefined;
  const where = socket ? `unix:${socket}` : `127.0.0.1:${o.port ?? 8791}`;
  const answers = await post(socket ? where : `http://${where}`, "/", {}, "", 3000).then(
    (r) => r.status === 401,
    () => false,
  );
  const logs = linux ? "journalctl --user -u glassgames-bridge" : "~/Library/Logs/glassgames-bridge.log";
  return { loaded, running: loaded === "running", answers, where, logs };
}

export async function status(o: { port?: number; socket?: string; exec?: Exec; platform?: NodeJS.Platform } = {}): Promise<string> {
  const { loaded, answers, where, logs } = await probe(o);
  if (loaded === "running" && answers) return `bridge service: running, answering on ${where}`;
  if (loaded !== "running" && answers) return `bridge service: ${loaded}; something else is answering on ${where} (a bridge started by hand?): stop it, then ggd bridge install`;
  return `bridge service: ${loaded}; nothing answering on ${where}${loaded === "running" ? ` yet (see ${logs})` : ""}`;
}

/**
 * Install the service only when it has to change: it isn't there, isn't running, or is defined differently (a newer
 * ggd, another PATH). `ggd host up` runs this every time, and restarting the bridge cuts the shared studio off for
 * a moment.
 */
export async function ensure(o: ServiceTarget): Promise<"unchanged" | "installed"> {
  const { file, text } = definition(o);
  const same = fs.existsSync(file) && fs.readFileSync(file, "utf8") === text;
  if (same && (await probe(o)).running) return "unchanged";
  install(o);
  return "installed";
}
