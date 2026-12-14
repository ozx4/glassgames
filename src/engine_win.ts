// The Windows half of the managed engine: Podman on WSL 2, for hosts only. Everything here runs through the injected
// Run, fs and clock, so test/engine_win.test.ts holds it with fakes on any computer.
//
//   1. WSL.  The one step that needs admin rights, and only on a PC that lacks WSL, at the moment someone chooses to
//      host (people who join a studio never reach this file). Microsoft's own WSL installer is downloaded and its
//      SHA-256 checked first (src/tools.ts, `wsl`), then ONE elevated process runs it, and turns on the Virtual Machine
//      Platform in the same prompt when it is off. Nothing else is ever elevated.
//   2. Podman.  GlassGames' own podman.exe (the release zip, src/tools.ts): no installer, no admin rights.
//   3. The machine.  `podman machine init --user-mode-networking` (a WSL distro, per user), then the user-level
//      containers.conf inside it that makes the container's `host.docker.internal` (host-gateway) the address that
//      reaches the Windows loopback, where the bridge listens. Proven in phase 1 (glas-fb96ff5e): with user-mode
//      networking 192.168.127.254 reaches a 127.0.0.1-only Windows listener and the connection arrives from 127.0.0.1.
import fs from "node:fs";
import path from "node:path";
import type { Engine } from "./engine.ts";
import { firstLine, type Run } from "./host_run.ts";
import { powershellExe, winTool } from "./winsys.ts";

/** What the container's host-gateway must be: gvproxy's address for the Windows host's own loopback (user-mode networking). */
export const HOST_GATEWAY_IP = "192.168.127.254";

/** Written to ~/.config/containers/containers.conf in the machine. A malformed file stops the API socket until the machine restarts, hence the check after writing. */
export const CONTAINERS_CONF = `[containers]\nhost_containers_internal_ip="${HOST_GATEWAY_IP}"\n`;
const CONF_PATH = "~/.config/containers/containers.conf";

/** The shell line (run inside the machine) that writes `text` to `file` from base64, so no quoting of the content can go wrong. */
export function writeFileCommand(file: string, text: string): string {
  const b64 = Buffer.from(text, "utf8").toString("base64");
  return `mkdir -p "$(dirname ${file})" && echo ${b64} | base64 -d > ${file}`;
}

// ---------- WSL ----------

export type WslState =
  /** WSL is installed and answers. */
  | "ready"
  /** WSL isn't installed (the inbox wsl.exe stub exists on every Windows 11, installed or not). */
  | "missing"
  /** WSL was installed (or the Virtual Machine Platform turned on) and Windows has not restarted since. */
  | "restart";

export interface WslProbe {
  /** `wsl.exe --version` (only the real WSL answers it with a version; the stub prints its help or an "install" notice). */
  version: { code: number; text: string };
  /** `%ProgramFiles%\WSL\wsl.exe`: where Microsoft's WSL installer puts the real program. */
  installedProgram: boolean;
}

/** wsl.exe writes UTF-16: read through a pipe it shows as text with a NUL between letters. */
export const plain = (s: string): string => s.replace(/\0/g, "").replace(/\r/g, "");

/**
 * Whether WSL is really installed. The inbox `wsl.exe` is there either way, so the stub can't be told from the real
 * thing by its existence or by `--status`; the real WSL's `--version` prints a dotted version number (and the
 * installer's program is under Program Files). Reading numbers and a path, not words, keeps it right in every language.
 */
export function wslInstalled(p: WslProbe): boolean {
  if (p.installedProgram) return true;
  return p.version.code === 0 && /\b\d+\.\d+\.\d+(\.\d+)?\b/.test(plain(p.version.text));
}

export async function probeWsl(run: Run, env: NodeJS.ProcessEnv, exists: (f: string) => boolean): Promise<WslProbe> {
  const r = await run(winTool("wsl.exe", env), ["--version"], { timeoutMs: 30_000 });
  const pf = env.ProgramFiles || "C:\\Program Files";
  return { version: { code: r.ok ? 0 : (r.code ?? 1), text: `${r.out}${r.err}` }, installedProgram: exists(path.win32.join(pf, "WSL", "wsl.exe")) };
}

// ---------- the one elevated step ----------

/** The exit codes the installer and DISM use for "done, but Windows must restart". */
const REBOOT_CODES = [3010, 1641];
/** ERROR_CANCELLED: the person said no to the UAC prompt. */
export const CANCELLED = 1223;
/** The script's own code for "the file isn't the one that was checked". */
export const TAMPERED = 90;

export const psQuote = (s: string): string => `'${s.replace(/'/g, "''")}'`;

/**
 * What the elevated PowerShell runs, as one fixed script (it goes in `-EncodedCommand`, so there is no script file for
 * anything else to swap before it runs as admin):
 *   - open the installer for reading with writing and deleting refused to everyone else, and hash it: the file checked
 *     is the file installed, because it stays held open while msiexec reads it;
 *   - `msiexec /i wsl.msi /qn /norestart`;
 *   - when the Virtual Machine Platform is off, `dism /online /enable-feature /featurename:VirtualMachinePlatform /all
 *     /norestart` (WSL 2 needs it, and a PC without it needs a restart afterwards);
 *   - exit 0 (done), 3010 (done, restart Windows), or the first failing code.
 */
export function elevatedScript(msi: string, sha256: string, enableVmp: boolean): string {
  return [
    "$ErrorActionPreference = 'Stop'",
    `$f = [System.IO.File]::Open(${psQuote(msi)}, 'Open', 'Read', 'Read')`,
    "try {",
    "  $h = (Get-FileHash -InputStream $f -Algorithm SHA256).Hash.ToLowerInvariant()",
    `  if ($h -ne ${psQuote(sha256.toLowerCase())}) { exit ${TAMPERED} }`,
    "  $code = 0; $reboot = $false",
    `  $p = Start-Process -FilePath (Join-Path $env:SystemRoot 'System32\\msiexec.exe') -ArgumentList @('/i', ${psQuote(msi)}, '/qn', '/norestart') -Wait -PassThru`,
    `  if (@(3010, 1641) -contains $p.ExitCode) { $reboot = $true } elseif ($p.ExitCode -ne 0) { $code = $p.ExitCode }`,
    ...(enableVmp
      ? [
          "  if ($code -eq 0) {",
          "    $d = Start-Process -FilePath (Join-Path $env:SystemRoot 'System32\\dism.exe') -ArgumentList @('/online', '/enable-feature', '/featurename:VirtualMachinePlatform', '/all', '/norestart') -Wait -PassThru",
          "    if (@(3010, 1641) -contains $d.ExitCode) { $reboot = $true } elseif ($d.ExitCode -ne 0) { $code = $d.ExitCode }",
          "  }",
        ]
      : []),
    "  if ($code -eq 0 -and $reboot) { $code = 3010 }",
    "  exit $code",
    "} finally { $f.Dispose() }",
  ].join("\n");
}

const encode = (script: string): string => Buffer.from(script, "utf16le").toString("base64");

/**
 * The command that shows the one UAC prompt: a non-elevated PowerShell starts an elevated one (`-Verb RunAs`, which is
 * ShellExecute's "runas") on the fixed script and passes its exit code back. A "no" at the prompt comes back as 1223.
 */
export function elevateCommand(env: NodeJS.ProcessEnv, script: string): { cmd: string; args: string[] } {
  const ps = powershellExe(env);
  const inner = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encode(script)];
  const outer = [
    "$ErrorActionPreference = 'Stop'",
    "try {",
    `  $p = Start-Process -FilePath ${psQuote(ps)} -Verb RunAs -Wait -PassThru -WindowStyle Hidden -ArgumentList @(${inner.map(psQuote).join(", ")})`,
    "  exit $p.ExitCode",
    "} catch { if ($_.Exception.NativeErrorCode -eq 1223 -or $_.Exception.Message -match 'canceled|cancelled') { exit 1223 } else { [Console]::Error.WriteLine($_.Exception.Message); exit 1 } }",
  ].join("\n");
  return { cmd: ps, args: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encode(outer)] };
}

/** Whether the Virtual Machine Platform is on, read without admin rights (a WMI class a standard user may read); undefined when it can't be told. */
export async function vmpEnabled(run: Run, env: NodeJS.ProcessEnv): Promise<boolean | undefined> {
  const ps = powershellExe(env);
  const r = await run(ps, ["-NoProfile", "-NonInteractive", "-Command", "(Get-CimInstance Win32_OptionalFeature -Filter \"Name='VirtualMachinePlatform'\").InstallState"], { timeoutMs: 60_000 });
  const v = r.out.trim();
  return r.ok && /^\d+$/.test(v) ? v === "1" : undefined;
}

export interface WslInstallResult {
  /** Windows must restart before WSL works. */
  restart: boolean;
}

export interface WslDeps {
  run: Run;
  env: NodeJS.ProcessEnv;
  exists: (f: string) => boolean;
  out: (line: string) => void;
  /** The verified installer: downloaded and its SHA-256 checked before this is called (src/tools.ts, `wsl`). */
  installer: () => Promise<{ path: string; sha256: string }>;
  /** The person's consent to the prompt: `--allow-wsl`, or a yes at the terminal. */
  consent: () => Promise<boolean>;
  /** Where the "restart pending" note lives, with the clock and the uptime, so a restart is noticed. */
  restartNote: RestartNote;
}

/** "Windows has to restart" is kept as a file, and cleared once the computer has booted since. */
export interface RestartNote {
  file: string;
  now: () => number;
  /** Seconds since Windows started. */
  uptime: () => number;
}

export function restartPending(n: RestartNote): boolean {
  let at: number;
  try {
    at = Number(fs.readFileSync(n.file, "utf8").trim());
  } catch {
    return false;
  }
  const booted = n.now() - n.uptime() * 1000;
  if (Number.isFinite(at) && at > booted) return true;
  fs.rmSync(n.file, { force: true });
  return false;
}

export function noteRestart(n: RestartNote): void {
  fs.mkdirSync(path.dirname(n.file), { recursive: true });
  fs.writeFileSync(n.file, `${n.now()}\n`);
}

export const RESTART_MESSAGE = "Windows has to restart to finish turning on WSL (the Linux part Windows hosts use). Restart this PC, then start hosting again: nothing else is needed.";

/**
 * Make WSL ready for a host, or say exactly why not. Joining a studio never calls this. Already installed: nothing runs.
 * Otherwise the person's consent is asked for, the installer is fetched and checked (still no prompt), and one elevated
 * process installs it. A restart Windows asks for is remembered and reported, never forced.
 */
export async function ensureWsl(d: WslDeps): Promise<WslInstallResult> {
  if (restartPending(d.restartNote)) throw new Error(RESTART_MESSAGE);
  if (wslInstalled(await probeWsl(d.run, d.env, d.exists))) return { restart: false };

  d.out("WSL isn't installed on this PC: a studio host needs it (once; it is Microsoft's own, free, and nothing else here needs admin rights).");
  // Consent first (a flag, a yes at the terminal, or the app's Allow button): an unattended run never downloads 350 MB for a prompt nobody agreed to.
  if (!(await d.consent())) {
    throw new Error("hosting needs WSL, and installing it needs your permission (one Windows prompt): run ggd host up --allow-wsl, or choose Allow in the GlassGames window. Joining a studio needs none of this.");
  }
  const msi = await d.installer(); // downloaded and hash-checked before the prompt is shown
  const vmp = await vmpEnabled(d.run, d.env);
  d.out("Allow GlassGames to install WSL: Windows will ask once for permission; choose Yes.");
  const { cmd, args } = elevateCommand(d.env, elevatedScript(msi.path, msi.sha256, vmp !== true));
  const r = await d.run(cmd, args, { timeoutMs: 30 * 60_000 });
  const code = r.ok ? 0 : (r.code ?? 1);
  if (code === 0 || code === 3010 || REBOOT_CODES.includes(code)) {
    const restart = code !== 0;
    if (restart) {
      noteRestart(d.restartNote);
      throw new Error(RESTART_MESSAGE);
    }
    return { restart: false };
  }
  if (code === CANCELLED) throw new Error("WSL wasn't installed: the Windows prompt was declined. Hosting needs it: run ggd host up again and choose Yes (people joining a studio never need it).");
  if (code === TAMPERED) throw new Error("the WSL installer on disk isn't the file that was checked, so nothing was installed: run ggd host up again to fetch it fresh");
  throw new Error(`installing WSL failed (code ${code}${firstLine(r.err) ? `: ${firstLine(r.err)}` : ""}): ${msi.path} is Microsoft's installer; msiexec /i on it as administrator shows the details`);
}

// ---------- the Podman machine ----------

/** `machine init`'s arguments. User-mode networking is what lets the container reach the bridge on the Windows loopback. */
export const machineInitArgs = (name: string): string[] => ["machine", "init", name, "--user-mode-networking"];

export interface MachineInfo {
  exists: boolean;
  running: boolean;
  /** Whether it was made with user-mode networking (a machine made without can't reach the bridge). */
  userModeNetworking?: boolean;
}

/** `podman machine list --format json`, read for the one machine. */
export function parseMachineList(out: string, name: string): MachineInfo {
  let list: unknown;
  try {
    list = JSON.parse(out);
  } catch {
    return { exists: false, running: false };
  }
  const m = Array.isArray(list) ? (list as Record<string, unknown>[]).find((x) => String(x.Name ?? "").replace(/\*$/, "") === name) : undefined;
  if (!m) return { exists: false, running: false };
  return { exists: true, running: m.Running === true, ...(typeof m.UserModeNetworking === "boolean" ? { userModeNetworking: m.UserModeNetworking } : {}) };
}

export interface MachineDeps {
  run: Run;
  engine: Engine;
  out: (line: string) => void;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  waitMs: number;
  pollMs: number;
}

const podman = (d: MachineDeps, args: string[], o: { timeoutMs?: number; inherit?: boolean } = {}) => d.run(d.engine.cli, args, { ...o, env: d.engine.env });

/** A start on a running machine exits 125, "already running": that is a success. */
export const alreadyRunning = (r: { ok: boolean; code?: number; err: string }): boolean => r.ok || (r.code === 125 && /already running/i.test(r.err));

export async function machineInfo(d: MachineDeps): Promise<MachineInfo> {
  const r = await podman(d, ["machine", "list", "--format", "json"], { timeoutMs: 60_000 });
  return r.ok ? parseMachineList(r.out, d.engine.podman!.machine) : { exists: false, running: false };
}

/** Start the machine; tolerate "already running". */
export async function startMachine(d: MachineDeps): Promise<void> {
  const r = await podman(d, ["machine", "start", d.engine.podman!.machine], { timeoutMs: 10 * 60_000 });
  if (!alreadyRunning(r)) throw new Error(`the studio's engine didn't start (podman machine start: ${firstLine(r.err) || "failed"}): another Podman machine running at the same time can be the cause, since WSL runs one at a time (podman machine stop it)`);
}

/**
 * The user-level containers.conf inside the machine, written by base64 over `podman machine ssh`, then checked:
 * it is read back byte for byte, and podman inside the machine is asked to load it (a malformed file makes that fail,
 * where it would otherwise stop the API socket until the machine restarts). A file that doesn't check out is removed.
 */
export async function writeMachineConfig(d: MachineDeps): Promise<void> {
  const name = d.engine.podman!.machine;
  const ssh = (cmd: string) => podman(d, ["machine", "ssh", name, cmd], { timeoutMs: 120_000 });
  const w = await ssh(writeFileCommand(CONF_PATH, CONTAINERS_CONF));
  if (!w.ok) throw new Error(`couldn't write the engine's network setting: ${firstLine(w.err)}`);
  const back = await ssh(`cat ${CONF_PATH}`);
  const loads = back.ok && back.out.replace(/\r/g, "") === CONTAINERS_CONF ? await ssh("podman info --format '{{.Host.Arch}}'") : back;
  if (!loads.ok || back.out.replace(/\r/g, "") !== CONTAINERS_CONF) {
    await ssh(`rm -f ${CONF_PATH}`);
    throw new Error(`the engine's network setting didn't check out (${firstLine(loads.err) || "the file read back differently"}): it was removed, so the engine still works but the studio can't reach the bridge yet`);
  }
}

/** Whether the machine's containers.conf is the one we need (read from inside it). */
export async function machineConfigOk(d: MachineDeps): Promise<boolean> {
  const r = await podman(d, ["machine", "ssh", d.engine.podman!.machine, `cat ${CONF_PATH}`], { timeoutMs: 60_000 });
  return r.ok && r.out.replace(/\r/g, "") === CONTAINERS_CONF;
}

export async function stopMachine(d: MachineDeps): Promise<void> {
  const r = await podman(d, ["machine", "stop", d.engine.podman!.machine], { timeoutMs: 5 * 60_000 });
  if (!r.ok && !/not running|already stopped/i.test(r.err)) throw new Error(`couldn't stop the engine to apply its network setting: ${firstLine(r.err)}`);
}

/**
 * Create the machine when it doesn't exist (first use: this fetches Fedora's machine image, a few minutes), start it,
 * make sure its containers.conf is the one we need (restarting once to apply it), and wait until docker-style calls answer.
 */
export async function ensureMachine(d: MachineDeps, answers: () => Promise<boolean>): Promise<void> {
  const name = d.engine.podman!.machine;
  let info = await machineInfo(d);
  if (info.exists && info.userModeNetworking === false) {
    throw new Error(`the Podman machine ${name} was made without user-mode networking, so the studio couldn't reach the bridge from it: ggd host remove --purge, then ggd host up again`);
  }
  if (!info.exists) {
    d.out("Starting the studio's engine for the first time (this fetches a Linux image and takes a few minutes)...");
    const r = await podman(d, machineInitArgs(name), { inherit: true });
    if (!r.ok) throw new Error(`couldn't create the studio's engine (podman machine init ${firstLine(r.err) || "failed"}); ggd host up tries again`);
    info = { exists: true, running: false };
  } else d.out("Starting the studio's engine...");
  await startMachine(d);
  if (!(await machineConfigOk(d))) {
    d.out("Setting up the engine's network (once)...");
    await writeMachineConfig(d);
    // The API service reads containers.conf when it starts: restart the machine so it (and every container) uses it.
    await stopMachine(d);
    await startMachine(d);
  }
  const until = d.now() + d.waitMs;
  while (!(await answers())) {
    if (d.now() >= until) throw new Error("the engine started but podman doesn't answer in it yet: run ggd host up again");
    await d.sleep(d.pollMs);
  }
}
