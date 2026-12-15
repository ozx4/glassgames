// The bridge as a background service on the owner's computer (launchd on a Mac, a systemd user unit on Linux, a
// per-user Scheduled Task at logon on Windows), so it runs whether or not a terminal is open:
//
//   ggd bridge install     write the service and start it (again, if it was running)
//   ggd bridge status      whether it's running and answering
//   ggd bridge restart     start the installed service again (ggd update does this, so it runs the new ggd)
//   ggd bridge uninstall   stop it and remove the service
//
// It runs the bridge (`bridge-serve`) as the owner, on 127.0.0.1 only, with the PATH that finds glasswitness, gh and
// buildtime, and the service manager starts it again if it stops. Logs: ~/Library/Logs/glassgames-bridge.log on a
// Mac; on Linux, `journalctl --user -u glassgames-bridge`; on Windows, %LOCALAPPDATA%\glassgames\bridge.log.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BRIDGE_HEADER, post } from "./bridge.ts";
import { DOCKER_APP_BIN } from "./engine.ts";
import { HUB_ROOT, packaged, selfArgv } from "./self.ts";
import { MIRROR_NAME } from "./host_core.ts";
import { bridgePort, hostDir } from "./host_state.ts";
import { principal, restrictToUser, type AclOptions } from "./private.ts";
import { powershellExe, systemRoot, winTool } from "./winsys.ts";

export const LABEL = "dev.glassgames.bridge";
/** Where the service runs: the source tree, or (a packaged ggd has none) the home folder, never wherever install ran. */
const HUB = packaged ? os.homedir() : HUB_ROOT;
/** The repo mirror's parent: beside the source tree (docker-compose.yml mounts ../hub-mirror), or in the user's data folder. */
export const mirrorRoot = (home = os.homedir()): string => (packaged ? path.join(home, ".local", "share", "glassgames", "hub-mirror") : path.join(path.dirname(HUB_ROOT), "hub-mirror"));
/** The bridge's port when the caller names none: the one the host was made with (kept in its state), else 8791. */
const defaultPort = (env: NodeJS.ProcessEnv = process.env): number => bridgePort(env, hostDir(env));
export const UNIT = "glassgames-bridge.service";
/** The Windows Scheduled Task's name (in the task folder's root, the user's own). */
export const TASK = "GlassGames Bridge";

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
  /** Windows: the log the bridge writes itself (a hidden console has nowhere to show output), and the config folder. */
  log?: string;
  /** Windows: who the task is for, as a SID (S-1-5-...): Task Scheduler takes it in the principal and the trigger, and it survives a renamed account. Else DOMAIN\\name. */
  user?: string;
}

/** The program and arguments the service runs: this program's `bridge-serve`, with the owner's config. */
function serviceArgs(o: ServiceOptions): string[] {
  // A line break would end the plist string or the unit's ExecStart line and start something else.
  for (const v of [o.node, o.config, o.mirror ?? "", o.socket ?? "", o.home, o.log ?? "", o.configHome ?? ""]) if (/[\r\n\0]/.test(v)) throw new Error("a path with a line break can't go in a service definition");
  const where = o.socket ? ["--socket", o.socket] : ["--port", String(o.port)];
  // A Windows task can't set environment variables: the config folder (XDG_CONFIG_HOME) and the log go as flags.
  const win = [...(o.log ? ["--log", o.log] : []), ...(o.log && o.configHome ? ["--config-home", o.configHome] : [])];
  return [...selfArgv(["bridge-serve"], { node: o.node }), "--config", o.config, ...where, ...(o.mirror ? ["--mirror", o.mirror] : []), ...win];
}

/** The PATH the service runs with. System folders first: git and friends run with the owner's GitHub sign-in, so they're
 * found where the system keeps them before any folder the owner's own programs can write to (glasswitness and
 * buildtime live only in ~/.local/bin). */
function servicePath(o: ServiceOptions, system: string[]): string {
  return [...system, path.join(o.home, ".local", "bin"), path.dirname(o.node)].join(":");
}

export function plist(o: ServiceOptions): string {
  const args = serviceArgs(o);
  // Docker Desktop's own CLI folder: for a host that runs on the person's Docker, `ggd host`'s supervisor runs `docker`
  // from the service, and a Mac without the /usr/local/bin links (Docker Desktop makes them only if you let it) still
  // has it there. It comes before Homebrew's folder, which any admin account can write to; only its owner writes
  // Docker Desktop's. GlassGames' own engine needs none of this: the supervisor runs its own docker by absolute path.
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
const run: Exec = (cmd, args) => execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 15_000, windowsHide: true });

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

// ---------- Windows: a Scheduled Task ----------

/** One argument of a Windows command line, quoted the way CommandLineToArgvW (and so Node and every C runtime) reads it back. */
export function winQuote(a: string): string {
  if (/[\r\n\0%]/.test(a)) throw new Error("a path with a line break or % can't go in a scheduled task");
  if (a !== "" && !/[\s"]/.test(a)) return a;
  // Backslashes just before a quote (or the closing one) are doubled; the quote itself is escaped.
  return `"${a.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
}

/** Where the Windows task's XML is kept (what `schtasks /Create /XML` was given): also how `ensure` knows it is current. */
export const taskFile = (home = os.homedir()): string => path.join(home, "AppData", "Local", "glassgames", "bridge-task.xml");
/** The bridge's log on Windows: a task has no console to show it on. */
export const winLog = (home = os.homedir()): string => path.join(home, "AppData", "Local", "glassgames", "bridge.log");

/** DOMAIN\name of the user the task is for. */
const taskUser = (env: NodeJS.ProcessEnv): string => {
  const name = env.USERNAME;
  if (!name) throw new Error("can't tell which Windows user the task is for (USERNAME is not set)");
  return env.USERDOMAIN ? `${env.USERDOMAIN}\\${name}` : name;
};

/**
 * The Windows task's definition (Task Scheduler XML): at this user's logon, as this user with limited rights (no
 * elevation), never stopped for running long, on battery too. Kept up two ways: RestartOnFailure (a minute after a
 * failure, when conhost passes ggd's exit code on) and, as the backstop that doesn't depend on that, a trigger every
 * five minutes, indefinitely; MultipleInstancesPolicy IgnoreNew makes a repeat while it runs do nothing.
 *
 * Hidden launch: ggd.exe is a console program, and a task run in the user's session would open a console window. The
 * action is `conhost.exe --headless ggd.exe ...`: conhost (in Windows since 10 1809, so on every Windows 10 and 11
 * PC) hosts ggd's console with no window at all, where powershell -WindowStyle Hidden flashes one, and wscript+VBS is
 * being removed from Windows 11. Output has nowhere to go then, so the bridge writes its own log (`--log`).
 */
export function taskXml(o: ServiceOptions, env: NodeJS.ProcessEnv = process.env): string {
  const args = serviceArgs(o).map(winQuote).join(" ");
  const conhost = winTool("conhost.exe", env);
  const user = xml(o.user ?? taskUser(env));
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>GlassGames bridge: the shared studio's door to this computer</Description>
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
      <UserId>${user}</UserId>
    </LogonTrigger>
    <TimeTrigger>
      <Repetition>
        <Interval>PT5M</Interval>
        <StopAtDurationEnd>false</StopAtDurationEnd>
      </Repetition>
      <StartBoundary>2024-01-01T00:00:00</StartBoundary>
      <Enabled>true</Enabled>
    </TimeTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>${user}</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>7</Priority>
    <RestartOnFailure>
      <Interval>PT1M</Interval>
      <Count>999</Count>
    </RestartOnFailure>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>${xml(conhost)}</Command>
      <Arguments>${xml(`--headless ${args}`)}</Arguments>
      <WorkingDirectory>${xml(HUB)}</WorkingDirectory>
    </Exec>
  </Actions>
</Task>
`;
}

/** schtasks reads the XML file as UTF-16 LE with a byte order mark (what its own export writes). */
export const taskBytes = (text: string): Buffer => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]);
const decodeTask = (b: Buffer): string => (b[0] === 0xff && b[1] === 0xfe ? b.subarray(2).toString("utf16le") : b.toString("utf8"));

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
type ServiceTarget = { config: string; game?: string; port?: number; home?: string; exec?: Exec; platform?: NodeJS.Platform; /** Windows: waits between polls of the task (tests), whether a file exists (tests). */ sleep?: (ms: number) => void; exists?: (f: string) => boolean; /** Windows: the environment the task's user comes from (tests). */ env?: NodeJS.ProcessEnv };

/** The file the service is defined in, and what it holds: pure but for the home folder, so `ensure` can compare. */
export function definition(o: ServiceTarget): { file: string; text: string } {
  const platform = o.platform ?? process.platform;
  if (platform !== "darwin" && platform !== "linux" && platform !== "win32") throw new Error("the bridge service is for a Mac (launchd), Linux (systemd) or Windows (Task Scheduler)");
  const home = o.home ?? os.homedir();
  if (o.game !== undefined && !MIRROR_NAME.test(o.game)) throw new Error(`"${o.game.slice(0, 40)}" isn't a folder name for the mirror`);
  const mirror = o.game ? path.join(mirrorRoot(home), o.game) : undefined;
  const def: ServiceOptions = { node: process.execPath, config: o.config, ...(mirror ? { mirror } : {}), port: o.port ?? defaultPort(o.env), home, ...(platform === "linux" ? { socket: linuxSocket(home) } : {}), ...(platform === "win32" ? { log: winLog(home) } : {}), ...configHomeOf(process.env) };
  if (platform === "win32") {
    const who = principal(o.exec, o.env);
    return { file: taskFile(home), text: taskXml({ ...def, ...(who.startsWith("*") ? { user: who.slice(1) } : {}) }, o.env ?? process.env) };
  }
  return platform === "linux" ? { file: unitPath(home), text: unit(def) } : { file: plistPath(home), text: plist(def) };
}

/** XDG_CONFIG_HOME when the installing shell sets one (absolute, one line): the service is given the same. */
function configHomeOf(env: NodeJS.ProcessEnv): { configHome?: string } {
  const v = env.XDG_CONFIG_HOME;
  return v && path.isAbsolute(v) && !/[\r\n\0]/.test(v) ? { configHome: v } : {};
}

/** Sleep, for the synchronous service calls (the same wait the launchd retry below uses). */
const pause = (ms: number): void => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Poll `ok` about every half second, up to 10 seconds (20 polls); whether it came true. */
function await_(ok: () => boolean, sleep: (ms: number) => void): boolean {
  for (let i = 0; i < 20; i++) {
    if (ok()) return true;
    sleep(500);
  }
  return ok();
}

export function install(o: ServiceTarget): string {
  const platform = o.platform ?? process.platform;
  const { file, text } = definition(o);
  const exec = o.exec ?? run;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (platform === "win32") {
    const env = o.env ?? process.env;
    const sleep = o.sleep ?? pause;
    // The folder holds the task's XML and the bridge's log (which names paths): the user's alone.
    restrictToUser(path.dirname(file), { dir: true, exec, env, platform });
    fs.writeFileSync(file, taskBytes(text));
    const wasRunning = taskState(exec, env) === "Running";
    exec(winTool("schtasks.exe", env), ["/Create", "/TN", TASK, "/XML", file, "/F"]);
    if (wasRunning) {
      // A running one is ended and waited for: /Run on a task that is still stopping does nothing, and the old
      // definition would carry on.
      try {
        exec(winTool("schtasks.exe", env), ["/End", "/TN", TASK]);
      } catch {
        // It stopped meanwhile.
      }
      if (!(await_(() => taskState(exec, env) !== "Running", sleep))) throw new Error("the old bridge task is still stopping after 10 seconds: see ggd host status, then run ggd bridge install again");
    }
    exec(winTool("schtasks.exe", env), ["/Run", "/TN", TASK]);
    if (!(await_(() => taskState(exec, env) === "Running", sleep))) throw new Error(`the bridge task didn't start within 10 seconds: ggd host status says what it sees (the log: ${winLog(o.home)})`);
    return file;
  }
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

/**
 * The task's state as the Task Scheduler names it (Running, Ready, Disabled, Queued): from PowerShell, whose enum
 * names don't change with the display language (schtasks' own text does). "not installed" when there is no such task.
 * The script is fixed text with the task's constant name: nothing from outside is in it.
 */
export const STATE_SCRIPT = `(Get-ScheduledTask -TaskName '${TASK}' -ErrorAction Stop).State.ToString()`;
/** What the registered task runs (program, then arguments, one per line), by the same fixed kind of script. */
export const ACTION_SCRIPT = `$a = (Get-ScheduledTask -TaskName '${TASK}' -ErrorAction Stop).Actions[0]; $a.Execute; $a.Arguments`;
const psArgs = (script: string): string[] => ["-NoProfile", "-NonInteractive", "-Command", script];
export function taskState(exec: Exec, env: NodeJS.ProcessEnv = process.env): string {
  try {
    return exec(powershellExe(env), psArgs(STATE_SCRIPT)).trim() || "not installed";
  } catch {
    return "not installed";
  }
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

/**
 * Start the installed service again, so it runs the ggd file as it is now (launchd kickstart, `schtasks /End` then
 * `/Run`, `systemctl --user restart`). "not installed" when there is no service to restart.
 */
export function restart(o: { home?: string; exec?: Exec; platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv; sleep?: (ms: number) => void } = {}): "restarted" | "not installed" {
  const exec = o.exec ?? run;
  const platform = o.platform ?? process.platform;
  if (platform === "win32") {
    const env = o.env ?? process.env;
    const sleep = o.sleep ?? pause;
    const state = taskState(exec, env);
    if (state === "not installed") return "not installed";
    if (state === "Running") {
      try {
        exec(winTool("schtasks.exe", env), ["/End", "/TN", TASK]);
      } catch {
        // It stopped meanwhile.
      }
      if (!(await_(() => taskState(exec, env) !== "Running", sleep))) throw new Error("the bridge task is still stopping after 10 seconds: ggd bridge install starts it again");
    }
    exec(winTool("schtasks.exe", env), ["/Run", "/TN", TASK]);
    return "restarted";
  }
  if (platform === "linux") {
    if (unitState(exec) === "not installed") return "not installed";
    exec("systemctl", ["--user", "restart", UNIT]);
    return "restarted";
  }
  if (!fs.existsSync(plistPath(o.home))) return "not installed";
  exec("launchctl", ["kickstart", "-k", `gui/${process.getuid!()}/${LABEL}`]);
  return "restarted";
}

/**
 * PowerShell that ends the bridge processes a task started from `program`: the processes whose executable is exactly that
 * file and whose command line says bridge-serve (ending a task leaves the program it started running), never `self` (the
 * ggd doing the uninstall) and never another ggd, a person's own in a terminal or another folder. The path is the task's
 * own, quoted for a single-quoted PowerShell string.
 */
export const stopScript = (program: string, self: number): string =>
  `Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne ${Math.trunc(self)} -and $_.ExecutablePath -eq '${program.replace(/'/g, "''")}' -and $_.CommandLine -match 'bridge-serve' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`;

/** The ggd the Windows task launches, from its registered action (`--headless "C:\...\ggd.exe" bridge-serve ...`). */
function taskProgram(exec: Exec, env?: NodeJS.ProcessEnv): string | undefined {
  const a = registeredAction(exec, env);
  const m = a && /^--headless ("([^"]+)"|\S+)/.exec(a.args);
  return m ? (m[2] ?? m[1]) : undefined;
}

/**
 * Remove the service. `ifMine` (the MSI's uninstall, `ggd bridge uninstall --if-mine`) is for a ggd that is only one of
 * possibly several installs: on Windows it ends and deletes the task only when the task runs this very ggd (`self`).
 * When the task belongs to another ggd, or is gone or can't be read, it leaves the task alone and returns "not mine",
 * but still ends a bridge left running from this very file (it is about to be removed, and it would hold it open).
 */
export function uninstall(o: { home?: string; exec?: Exec; platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv; ifMine?: boolean; self?: string; pid?: number } = {}): "removed" | "not mine" {
  const exec = o.exec ?? run;
  if ((o.platform ?? process.platform) === "win32") {
    let program: string | undefined;
    if (o.ifMine) {
      program = taskProgram(exec, o.env);
      const same = (a: string, b: string) => path.win32.normalize(a).toLowerCase() === path.win32.normalize(b).toLowerCase();
      const self = o.self ?? process.execPath;
      if (!program || !same(program, self)) {
        try {
          exec(powershellExe(o.env), psArgs(stopScript(self, o.pid ?? process.pid)));
        } catch {
          // None running.
        }
        return "not mine";
      }
    }
    const del = [["/End", "/TN", TASK], ...(program ? [null] : []), ["/Delete", "/TN", TASK, "/F"]];
    for (const args of del) {
      try {
        if (args) exec(winTool("schtasks.exe", o.env), args);
        else exec(powershellExe(o.env), psArgs(stopScript(program!, o.pid ?? process.pid)));
      } catch {
        // Not installed, or not running.
      }
    }
    fs.rmSync(taskFile(o.home), { force: true });
    return "removed";
  }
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
    return "removed";
  }
  try {
    exec("launchctl", ["bootout", `gui/${process.getuid!()}/${LABEL}`]);
  } catch {
    // Not loaded.
  }
  fs.rmSync(plistPath(o.home), { force: true });
  return "removed";
}

/** What the service manager and the bridge's own port say. */
export interface Probe {
  /** "running", "installed, not running", "installed, not running (failed)" or "not installed". */
  loaded: string;
  running: boolean;
  /** Something answers on the bridge's address (with "who are you?"). */
  answers: boolean;
  /** Something answers there that isn't this bridge: the port is another program's. */
  foreign?: boolean;
  /** The bridge's address, for the line. */
  where: string;
  /** Where its log is. */
  logs: string;
  /** Windows: the Task Scheduler task's name. */
  task?: string;
}

export async function probe(o: { port?: number; socket?: string; exec?: Exec; platform?: NodeJS.Platform; home?: string; env?: NodeJS.ProcessEnv } = {}): Promise<Probe> {
  const exec = o.exec ?? run;
  const platform = o.platform ?? process.platform;
  const linux = platform === "linux";
  let loaded = "not installed";
  if (platform === "win32") {
    const state = taskState(exec, o.env);
    loaded = state === "Running" ? "running" : state === "not installed" ? "not installed" : `installed, not running (${state})`;
  } else if (linux) {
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
  // It answers strangers with "who are you?" (401) and says it is the bridge in a header. Another program that holds
  // the port (on a shared PC, another user's) may answer 401 too, so a 401 alone isn't taken for ours: only one with the
  // header, or one while the service manager says our own bridge is running (a bridge from before the header existed).
  const socket = linux ? (o.socket ?? linuxSocket()) : undefined;
  const where = socket ? `unix:${socket}` : `127.0.0.1:${o.port ?? defaultPort(o.env)}`;
  const reply = await post(socket ? where : `http://${where}`, "/", {}, "", 3000).then(
    (r) => ({ status: r.status, ours: r.headers?.[BRIDGE_HEADER] !== undefined }),
    () => undefined,
  );
  const answers = reply !== undefined && reply.status === 401 && (reply.ours || loaded === "running");
  const foreign = reply !== undefined && !answers;
  const logs = platform === "win32" ? winLog(o.home) : linux ? "journalctl --user -u glassgames-bridge" : "~/Library/Logs/glassgames-bridge.log";
  return { loaded, running: loaded === "running", answers, ...(foreign ? { foreign } : {}), where, logs, ...(platform === "win32" ? { task: TASK } : {}) };
}

export async function status(o: { port?: number; socket?: string; exec?: Exec; platform?: NodeJS.Platform; home?: string; env?: NodeJS.ProcessEnv } = {}): Promise<string> {
  const { loaded, answers, foreign, where, logs } = await probe(o);
  if (foreign) return `bridge service: ${loaded}; ${PORT_BUSY(where)}`;
  if (loaded === "running" && answers) return `bridge service: running, answering on ${where}`;
  if (loaded !== "running" && answers) return `bridge service: ${loaded}; something else is answering on ${where} (a bridge started by hand?): stop it, then ggd bridge install`;
  return `bridge service: ${loaded}; nothing answering on ${where}${loaded === "running" ? ` yet (see ${logs})` : ""}`;
}

/** What a port that another program holds looks like in a status line. */
export const PORT_BUSY = (where: string): string => `port ${where.replace(/^127\.0\.0\.1:/, "")} is in use by another program (it isn't the bridge): free it (on a shared PC another user may hold it; netstat -ano shows which), then ggd bridge install`;

/**
 * The registered Windows task's program and arguments: what Task Scheduler will run, as the PowerShell state script's
 * sibling reports them. Undefined when it can't be read (no such task).
 */
function registeredAction(exec: Exec, env?: NodeJS.ProcessEnv): { execute: string; args: string } | undefined {
  try {
    const [execute = "", ...rest] = exec(powershellExe(env), psArgs(ACTION_SCRIPT)).replace(/\r/g, "").split("\n");
    return execute.trim() ? { execute: execute.trim(), args: rest.join("\n").trim() } : undefined;
  } catch {
    return undefined;
  }
}

/** Whether the registered task is what the definition says and its program is there (a moved or removed ggd.exe makes a task that can't start). */
function actionIsCurrent(o: ServiceTarget, text: string): boolean {
  const want = { execute: /<Command>(.*)<\/Command>/.exec(text)?.[1], args: /<Arguments>(.*)<\/Arguments>/.exec(text)?.[1] };
  const unxml = (v: string | undefined): string => (v ?? "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
  const have = registeredAction(o.exec ?? run, o.env);
  if (!have || have.execute.toLowerCase() !== unxml(want.execute).toLowerCase() || have.args !== unxml(want.args)) return false;
  const program = /^--headless ("([^"]+)"|\S+)/.exec(have.args);
  return !!program && (o.exists ?? fs.existsSync)(program[2] ?? program[1]);
}

/**
 * Install the service only when it has to change: it isn't there, isn't running, or is defined differently (a newer
 * ggd, another PATH). `ggd host up` runs this every time, and restarting the bridge cuts the shared studio off for
 * a moment.
 */
export async function ensure(o: ServiceTarget): Promise<"unchanged" | "installed"> {
  const { file, text } = definition(o);
  const same = fs.existsSync(file) && decodeTask(fs.readFileSync(file)) === text;
  // Windows: the stored XML says what was asked, not what Task Scheduler holds (the task can be changed or its ggd.exe moved).
  if (same && (await probe(o)).running && ((o.platform ?? process.platform) !== "win32" || actionIsCurrent(o, text))) return "unchanged";
  install(o);
  return "installed";
}
