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

/** PowerShell reads all of these as a single quote: ' and the typographic ‘ ’ ‚ ‛ (a profile like O’Brien has one). */
const PS_SINGLE_QUOTES = /['\u2018\u2019\u201A\u201B]/g;
/** Inside a '...' string a doubled quote of any of those kinds is that one character, so each is doubled. */
export const psQuote = (s: string): string => `'${s.replace(PS_SINGLE_QUOTES, (q) => q + q)}'`;
/** The four typographic quotes, plus the plain one: none may be in a folder GLASSGAMES_TOOLS_HOME names. */
export const HAS_PS_QUOTE = /['\u2018\u2019\u201A\u201B]/;

/**
 * Where the installer may be. Strict on purpose, though the path reaches the elevated script only as data: a drive
 * path, folder names of letters, digits, spaces and . _ - ( ) + , & @ # ~ = !, and a typographic apostrophe is fine (a
 * profile like O’Brien), but never a double quote, `$`, backtick, `;`, `%`, `:` after the drive, wildcards or control characters.
 */
export const MSI_PATH = /^[A-Za-z]:\\(?:[\p{L}\p{N}\p{M} _.()+,&@#~=!\u2018\u2019\u201A\u201B-]+\\)*[\p{L}\p{N}\p{M}_.()+,&@#~=!-]+\.msi$/u;

export function checkMsiPath(msi: string): string {
  if (!MSI_PATH.test(msi) || msi.split("\\").some((p) => p === ".." || p === ".")) {
    throw new Error(`the WSL installer's folder isn't one GlassGames will run as administrator (${msi.slice(0, 120)}): its path may hold letters, digits, spaces and . _ - ( ) + , & @ # ~ = ! only; set GLASSGAMES_TOOLS_HOME to a plain folder, or ggd host up from an account whose folder name is`);
  }
  return msi;
}

/** Windows' exit codes for "done, restart Windows". */
export const TIMED_OUT = 1460;
/** The script's own code for a path with a double quote in it (the installer's command line couldn't be built). */
export const BAD_PATH = 91;

/** What an installer's log file is named: `<prefix>-<32 hex>.log` (wsl-install, tailscale-install). Letters and dashes only: it is data, but it is also a file name. */
export const LOG_PREFIX = /^[a-z]+(?:-[a-z]+)*$/;

export interface ElevatedJob {
  /** The installer; absent when only the Virtual Machine Platform is to be turned on. */
  msi?: string;
  sha256?: string;
  enableVmp: boolean;
  /** The log's name before its random part. Default `wsl-install`. */
  logPrefix?: string;
  /** Absolute programs, from winTool (the Windows folder was checked): never found by name or through the environment. */
  msiexec: string;
  dism: string;
}

/**
 * What the elevated PowerShell runs: ONE FIXED script (it goes in `-EncodedCommand`, so there is no script file for
 * anything else to swap before it runs as admin), whose only variable part is a base64 string it decodes into data.
 * A path, a hash or a program name is never part of the script's text, so no character in a folder name can end a
 * string or start a command. The script:
 *   - opens the installer for reading with writing and deleting refused to everyone else, and hashes it: the file checked
 *     is the file installed, because it stays held open while msiexec reads it;
 *   - makes a log file beside it with CreateNew (it must not exist, so nothing planted there is written through) and keeps
 *     it open sharing read and write, so msiexec's `/l*v` writes into that very file;
 *   - runs `msiexec /i "installer.msi" /qn /norestart` with the path inside quotes in one argument string, so a folder with a space
 *     (C:\Users\Jane Doe) reaches msiexec whole;
 *   - turns on the Virtual Machine Platform with dism when it is off (WSL 2 needs it; a PC without it needs a restart);
 *   - exits 0 (done), 3010 (done, restart Windows), or the first failing code.
 */
export function elevatedScript(job: ElevatedJob): string {
  const lp = job.logPrefix ?? "wsl-install";
  if (!LOG_PREFIX.test(lp)) throw new Error(`not a log name: ${lp}`);
  const data = Buffer.from(JSON.stringify({ msi: job.msi ?? "", sha: (job.sha256 ?? "").toLowerCase(), msiexec: job.msiexec, dism: job.dism, vmp: job.enableVmp, lp }), "utf8").toString("base64");
  return [
    "$ErrorActionPreference = 'Stop'",
    `$a = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${data}')) | ConvertFrom-Json`,
    "$code = 0; $reboot = $false",
    "$f = $null; $l = $null",
    "try {",
    "  if ($a.msi) {",
    `    if ($a.msi.Contains('"')) { exit ${BAD_PATH} }`,
    "    $f = [System.IO.File]::Open($a.msi, 'Open', 'Read', 'Read')",
    "    $h = (Get-FileHash -InputStream $f -Algorithm SHA256).Hash.ToLowerInvariant()",
    `    if ($h -ne $a.sha) { exit ${TAMPERED} }`,
    "    $log = Join-Path (Split-Path -Parent $a.msi) ($a.lp + '-' + [System.Guid]::NewGuid().ToString('N') + '.log')",
    "    $l = [System.IO.File]::Open($log, 'CreateNew', 'Write', 'ReadWrite')",
    "    $p = Start-Process -FilePath $a.msiexec -ArgumentList ('/i \"' + $a.msi + '\" /qn /norestart /l*v \"' + $log + '\"') -Wait -PassThru",
    "    if (@(3010, 1641) -contains $p.ExitCode) { $reboot = $true } elseif ($p.ExitCode -ne 0) { $code = $p.ExitCode }",
    "  }",
    "  if ($code -eq 0 -and $a.vmp) {",
    "    $d = Start-Process -FilePath $a.dism -ArgumentList '/online /enable-feature /featurename:VirtualMachinePlatform /all /norestart' -Wait -PassThru",
    "    if (@(3010, 1641) -contains $d.ExitCode) { $reboot = $true } elseif ($d.ExitCode -ne 0) { $code = $d.ExitCode }",
    "  }",
    "  if ($code -eq 0 -and $reboot) { $code = 3010 }",
    "  exit $code",
    "} finally { if ($l) { $l.Dispose() }; if ($f) { $f.Dispose() } }",
  ].join("\n");
}

const encode = (script: string): string => Buffer.from(script, "utf16le").toString("base64");

/** How long the person has to answer the prompt and the installer has to finish before ggd gives up (the elevated process is ended too, when Windows lets it). */
const ELEVATED_WAIT_MS = 25 * 60_000;

/**
 * The command that shows the one UAC prompt: a non-elevated PowerShell starts an elevated one (`-Verb RunAs`, which is
 * ShellExecute's "runas") on the fixed script and passes its exit code back. A "no" at the prompt comes back as 1223, read
 * from the exception's Win32 error code (walking its inner exceptions), never from its words, which are in the person's language.
 */
export function elevateCommand(env: NodeJS.ProcessEnv, script: string): { cmd: string; args: string[] } {
  const ps = powershellExe(env);
  const inner = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encode(script)];
  const outer = [
    "$ErrorActionPreference = 'Stop'",
    "try {",
    `  $p = Start-Process -FilePath ${psQuote(ps)} -Verb RunAs -PassThru -WindowStyle Hidden -ArgumentList @(${inner.map(psQuote).join(", ")})`,
    `  if (-not $p.WaitForExit(${ELEVATED_WAIT_MS})) { try { $p.Kill() } catch { }; exit ${TIMED_OUT} }`,
    "  exit $p.ExitCode",
    "} catch {",
    "  $e = $_.Exception",
    `  while ($e) { if ($e -is [System.ComponentModel.Win32Exception] -and $e.NativeErrorCode -eq ${CANCELLED}) { exit ${CANCELLED} }; $e = $e.InnerException }`,
    "  [Console]::Error.WriteLine($_.Exception.Message); exit 1",
    "}",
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
  /** Delete the downloaded installer (it failed or was changed: the next try fetches and checks a fresh one). */
  forget: () => void;
  /** The installer's log, last lines (tests give their own). */
  readLog?: (msi: string) => string;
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
  const installed = wslInstalled(await probeWsl(d.run, d.env, d.exists));
  // WSL 2 runs on the Virtual Machine Platform, so it is looked at whether or not WSL itself is there: a PC with WSL
  // but the platform off (a feature turned off since) stops here with what to do, not later with a Podman error.
  const vmp = await vmpEnabled(d.run, d.env);
  if (installed && vmp !== false) return { restart: false };

  d.out(installed
    ? "WSL is installed but the Windows Virtual Machine Platform it needs is off: a studio host needs it on (once; it is a Windows feature, and nothing else here needs admin rights)."
    : "WSL isn't installed on this PC: a studio host needs it (once; it is Microsoft's own, free, and nothing else here needs admin rights).");
  // Consent first (a flag, a yes at the terminal, or the app's Allow button): an unattended run never downloads 350 MB for a prompt nobody agreed to.
  if (!(await d.consent())) {
    throw new Error(`hosting needs ${installed ? "the Virtual Machine Platform turned on" : "WSL"}, and that needs your permission (one Windows prompt): run ggd host up --allow-wsl, or choose Allow in the GlassGames window. Joining a studio needs none of this.`);
  }
  const msi = installed ? undefined : await d.installer(); // downloaded and hash-checked before the prompt is shown
  if (msi) checkMsiPath(msi.path);
  d.out(installed ? "Allow GlassGames to turn on the Virtual Machine Platform: Windows will ask once for permission; choose Yes." : "Allow GlassGames to install WSL: Windows will ask once for permission; choose Yes.");
  const out = await runElevatedMsi({ run: d.run, env: d.env, ...(msi ? { msi } : {}), enableVmp: vmp !== true, logPrefix: "wsl-install", readLog: d.readLog });
  if (out.kind === "done") return { restart: false };
  if (out.kind === "restart") {
    noteRestart(d.restartNote);
    throw new Error(RESTART_MESSAGE);
  }
  // Only a "no" at the prompt and a restart leave the download as it was: any other failure drops it, so the next try fetches and checks a fresh one.
  if (out.kind === "declined") throw new Error("WSL wasn't installed: the Windows prompt was declined. Hosting needs it: run ggd host up again and choose Yes (people joining a studio never need it).");
  d.forget();
  if (out.kind === "tampered") throw new Error("the WSL installer on disk isn't the file that was checked, so nothing was installed and the file was deleted: run ggd host up again to fetch it fresh");
  if (out.kind === "timeout") throw new Error("installing WSL timed out (no answer to the Windows prompt, or the installer didn't finish): run ggd host up again");
  throw new Error(`installing WSL failed (code ${out.code}${out.stderr ? `: ${out.stderr}` : ""}).${out.log ? ` The installer's log ends:\n${out.log}` : ""}`);
}

export type ElevatedOutcome =
  | { kind: "done" }
  | { kind: "restart" }
  | { kind: "declined" }
  | { kind: "tampered" }
  | { kind: "timeout" }
  | { kind: "failed"; code: number; stderr: string; log: string };

/**
 * Run a verified MSI as administrator: the one reviewed elevation path (a fixed, encoded script that takes its data as
 * base64, absolute System32 programs, the installer held open while its hash is re-checked, one UAC prompt, a decline
 * read from Win32 code 1223). WSL and Tailscale both use it; the caller has the person's consent and has already
 * downloaded and hash-checked the file. Without `msi` it only turns the Virtual Machine Platform on (WSL's second half).
 */
export async function runElevatedMsi(d: { run: Run; env: NodeJS.ProcessEnv; msi?: { path: string; sha256: string }; enableVmp?: boolean; logPrefix?: string; readLog?: (msi: string) => string }): Promise<ElevatedOutcome> {
  if (d.msi) checkMsiPath(d.msi.path);
  const logPrefix = d.logPrefix ?? "wsl-install";
  const { cmd, args } = elevateCommand(d.env, elevatedScript({
    ...(d.msi ? { msi: d.msi.path, sha256: d.msi.sha256 } : {}), enableVmp: d.enableVmp === true, logPrefix,
    msiexec: winTool("msiexec.exe", d.env), dism: winTool("dism.exe", d.env),
  }));
  const r = await d.run(cmd, args, { timeoutMs: ELEVATED_WAIT_MS + 5 * 60_000 });
  const code = r.ok ? 0 : r.timedOut ? TIMED_OUT : (r.code ?? 1);
  if (code === 0) return { kind: "done" };
  if (REBOOT_CODES.includes(code)) return { kind: "restart" };
  if (code === CANCELLED) return { kind: "declined" };
  if (code === TAMPERED) return { kind: "tampered" };
  if (code === TIMED_OUT) return { kind: "timeout" };
  return { kind: "failed", code, stderr: firstLine(r.err), log: d.msi ? (d.readLog ?? ((m) => readInstallLog(m, logPrefix)))(d.msi.path) : "" };
}

/** The last lines of the newest installer log beside the installer (msiexec /l*v wrote it, in UTF-16 or ANSI). */
export function readInstallLog(msi: string, prefix = "wsl-install"): string {
  try {
    const dir = path.win32.dirname(msi);
    const logs = fs.readdirSync(dir).filter((f) => f.startsWith(`${prefix}-`) && new RegExp(`^${prefix}-[0-9a-f]{32}\\.log$`).test(f)).map((f) => ({ f, t: fs.statSync(path.join(dir, f)).mtimeMs })).sort((x, y) => y.t - x.t);
    if (!logs[0]) return "";
    return plain(fs.readFileSync(path.join(dir, logs[0].f)).toString("latin1")).split("\n").map((l) => l.trim()).filter(Boolean).slice(-8).join("\n");
  } catch {
    return "";
  }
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

const OWNED_PATH = "~/.config/containers/glassgames-owned";
const APPLIED_PATH = "~/.config/containers/glassgames-conf-applied";
/** What the "applied" marker holds: the config it was applied for, so a changed config is applied again. */
export const APPLIED_MARK = `${CONTAINERS_CONF.length}:${HOST_GATEWAY_IP}\n`;

const ssh = (d: MachineDeps, cmd: string, timeoutMs = 120_000) => podman(d, ["machine", "ssh", d.engine.podman!.machine, cmd], { timeoutMs });
const same = (a: string, b: string): boolean => a.replace(/\r/g, "") === b;

/**
 * The user-level containers.conf inside the machine, written by base64 over `podman machine ssh`, then checked:
 * it is read back byte for byte, and podman inside the machine is asked to load it (a malformed file makes that fail,
 * where it would otherwise stop the API socket until the machine restarts). A file that doesn't check out is removed.
 * The "applied" marker is removed first and set only by `ensureMachine` once the restart that applies the file has worked.
 */
export async function writeMachineConfig(d: MachineDeps): Promise<void> {
  const w = await ssh(d, `rm -f ${APPLIED_PATH} && ${writeFileCommand(CONF_PATH, CONTAINERS_CONF)}`);
  if (!w.ok) throw new Error(`couldn't write the engine's network setting: ${firstLine(w.err)}`);
  const back = await ssh(d, `cat ${CONF_PATH}`);
  const readBack = back.ok && same(back.out, CONTAINERS_CONF);
  const loads = readBack ? await ssh(d, "podman info --format '{{.Host.Arch}}'") : back;
  if (!loads.ok || !readBack) {
    await ssh(d, `rm -f ${CONF_PATH}`);
    throw new Error(`the engine's network setting didn't check out (${firstLine(loads.err) || "the file read back differently"}): it was removed, so the engine still works but the studio can't reach the bridge yet`);
  }
}

/** Whether the machine has our containers.conf AND a restart has applied it (the marker is set only after one worked). */
export async function machineConfigOk(d: MachineDeps): Promise<boolean> {
  const r = await ssh(d, `cat ${CONF_PATH} && echo --- && cat ${APPLIED_PATH}`, 60_000);
  if (!r.ok) return false;
  const [conf, mark] = r.out.replace(/\r/g, "").split("---\n");
  return conf === CONTAINERS_CONF && mark === APPLIED_MARK;
}

export async function stopMachine(d: MachineDeps): Promise<void> {
  const r = await podman(d, ["machine", "stop", d.engine.podman!.machine], { timeoutMs: 5 * 60_000 });
  if (!r.ok && !/not running|already stopped/i.test(r.err)) throw new Error(`couldn't stop the engine to apply its network setting: ${firstLine(r.err)}`);
}

/** Podman's default connection's name, or undefined (none, or it couldn't be read). */
export async function defaultConnection(d: MachineDeps): Promise<string | undefined> {
  const r = await podman(d, ["system", "connection", "list", "--format", "json"], { timeoutMs: 60_000 });
  if (!r.ok) return undefined;
  try {
    const list = JSON.parse(r.out) as { Name?: string; Default?: boolean }[];
    return Array.isArray(list) ? list.find((c) => c.Default)?.Name : undefined;
  } catch {
    return undefined;
  }
}

/** `machine init` can't be left to hang a setup: the image is a few hundred MB, so this is generous. */
const INIT_TIMEOUT_MS = 30 * 60_000;

export interface EnsureOptions {
  /** Only `ggd host up` makes the machine; the supervisor and everything unattended report a missing one instead. */
  create: boolean;
}

/**
 * Create the machine when it doesn't exist (first use: this fetches Fedora's machine image, a few minutes), start it,
 * make sure its containers.conf is the one we need and has been applied by a restart that worked, and wait until
 * docker-style calls answer. A machine that exists but wasn't made by GlassGames (no ownership marker inside) is
 * never adopted: a name the person's own machine has is theirs.
 */
export async function ensureMachine(d: MachineDeps, answers: () => Promise<boolean>, o: EnsureOptions = { create: false }): Promise<void> {
  const name = d.engine.podman!.machine;
  let info = await machineInfo(d);
  if (info.exists && info.userModeNetworking === false) {
    throw new Error(`the Podman machine ${name} was made without user-mode networking, so the studio couldn't reach the bridge from it: ggd host remove --purge deletes it, then ggd host up makes it again`);
  }
  let made = false;
  if (!info.exists) {
    if (!o.create) throw new Error(`the studio's engine machine (${name}) isn't there: run ggd host up to make it`);
    d.out("Starting the studio's engine for the first time (this fetches a Linux image and takes a few minutes)...");
    // Podman may make a new machine the default connection. If the person had another default, it is put back.
    const before = await defaultConnection(d);
    const r = await podman(d, machineInitArgs(name), { inherit: true, timeoutMs: INIT_TIMEOUT_MS });
    if (!r.ok) throw new Error(`couldn't create the studio's engine (podman machine init ${r.timedOut ? "timed out" : firstLine(r.err) || "failed"}); ggd host up tries again`);
    const after = await defaultConnection(d);
    if (before && after !== before) await podman(d, ["system", "connection", "default", before], { timeoutMs: 60_000 });
    info = { exists: true, running: false };
    made = true;
  } else d.out("Starting the studio's engine...");
  await startMachine(d);
  if (made) {
    const o1 = await ssh(d, writeFileCommand(OWNED_PATH, "glassgames\n"));
    if (!o1.ok) throw new Error(`couldn't mark the engine as GlassGames' own: ${firstLine(o1.err)}`);
  } else {
    const owned = await ssh(d, `cat ${OWNED_PATH}`, 60_000);
    if (!owned.ok) throw new Error(`a Podman machine named ${name} already exists and GlassGames didn't make it, so it isn't used: set GLASSGAMES_PODMAN_MACHINE to another name, or podman machine rm ${name} if it is a leftover`);
  }
  if (!(await machineConfigOk(d))) {
    d.out("Setting up the engine's network (once)...");
    await writeMachineConfig(d);
    // The API service reads containers.conf when it starts: restart the machine so it (and every container) uses it.
    await stopMachine(d);
    await startMachine(d);
    const loads = await ssh(d, "podman info --format '{{.Host.Arch}}'", 60_000);
    if (!loads.ok) throw new Error(`the engine didn't come back after its network setting was applied (${firstLine(loads.err)}): ggd host up tries again`);
    const m = await ssh(d, `echo ${Buffer.from(APPLIED_MARK, "utf8").toString("base64")} | base64 -d > ${APPLIED_PATH}`);
    if (!m.ok) throw new Error(`couldn't record the network setting as applied: ${firstLine(m.err)}`);
  }
  const until = d.now() + d.waitMs;
  while (!(await answers())) {
    if (d.now() >= until) throw new Error("the engine started but podman doesn't answer in it yet: run ggd host up again");
    await d.sleep(d.pollMs);
  }
}
