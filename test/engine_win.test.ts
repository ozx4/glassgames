// The Windows engine: Podman on WSL 2 (src/engine_win.ts, and the Podman parts of src/engine.ts, engine_manage.ts,
// host_supervisor.ts). Everything runs on fakes: a fake WSL, a fake `podman machine`, and a fake elevated prompt.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { engineArgs, resolveEngine, defaultKind, podmanPaths } from "../src/engine.ts";
import { makeEngineManager, type EngineManager } from "../src/engine_manage.ts";
import {
  alreadyRunning, APPLIED_MARK, CONTAINERS_CONF, elevateCommand, elevatedScript, ensureMachine, ensureWsl, HOST_GATEWAY_IP, machineInitArgs, parseMachineList, checkMsiPath, plain, psQuote,
  restartPending, RESTART_MESSAGE, writeFileCommand, wslInstalled, type MachineDeps, type RestartNote,
} from "../src/engine_win.ts";
import { bareId, parseInspect, runArgs, type RunSettings } from "../src/host_core.ts";
import { makeRun, type Run, type RunResult } from "../src/host_run.ts";
import { tick } from "../src/host_supervisor.ts";
import type { HostState } from "../src/host_state.ts";
import { assetFor, TOOLS } from "../src/tools.ts";
import { PWSH_SKIP, pwsh } from "./fixtures/pwsh.ts";

const tmp = (): string => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ggd-win-")));
const ok = (out = ""): RunResult => ({ ok: true, out, err: "" });
const bad = (err = "no", code = 1): RunResult => ({ ok: false, out: "", err, code });

// ---------- the engine's words ----------

test("Windows hosts default to Podman; its calls name ggd's own machine, and the few docker flags that differ are mapped once, in the engine layer", () => {
  assert.equal(defaultKind("win32"), "podman");
  const e = resolveEngine({ kind: "podman", machine: "glassgames" }, { platform: "win32", home: "/h", env: {}, arch: "x64" });
  assert.equal(e.kind, "podman");
  assert.equal(e.managed, true);
  assert.deepEqual(e.prefix, ["--connection", "glassgames"]);
  assert.match(e.cli, /podman-6\.2\.1[\\/]usr[\\/]bin[\\/]podman\.exe$/);
  assert.equal(e.env.CONTAINERS_MACHINE_PROVIDER, "wsl", "never Hyper-V, which needs admin");
  for (const k of ["CONTAINER_HOST", "CONTAINER_CONNECTION", "CONTAINERS_CONF", "DOCKER_HOST"]) assert.ok(k in e.env && e.env[k] === undefined, `${k} from the person's shell is cleared`);

  // The connection is named on every call, so the person's own default machine is never reached.
  assert.deepEqual(engineArgs(e, ["ps"]), ["--connection", "glassgames", "ps"]);
  // podman info has its own structure: .ServerVersion is .Version.Version there.
  assert.deepEqual(engineArgs(e, ["info", "--format", "{{.ServerVersion}}"]), ["--connection", "glassgames", "info", "--format", "{{.Version.Version}}"]);
  // Images are built in docker format, so a HEALTHCHECK in the Dockerfile is kept.
  assert.deepEqual(engineArgs(e, ["build", "-t", "x", "."]), ["--connection", "glassgames", "build", "--format", "docker", "-t", "x", "."]);
  // Everything else about the studio's calls is the same words as docker's.
  const s: RunSettings = { image: "glassgames:0.1.0", platform: "win32", hostname: "glassgames", tags: [], port: 8791, mirrorRoot: "C:\\Users\\a\\m", mirrorNames: ["g"], hubJson: "C:\\Users\\a\\h.json", tokenFile: "C:\\Users\\a\\t" };
  const run = runArgs(s);
  assert.ok(run.includes("host.docker.internal:host-gateway"), "unchanged: containers.conf in the machine makes host-gateway the loopback address");
  assert.deepEqual(engineArgs(resolveEngine({ kind: "docker" }, { platform: "win32", home: "/h", env: {}, arch: "x64" }), run), run, "Docker Desktop's calls are not touched");
  assert.deepEqual(engineArgs(undefined, ["ps"]), ["ps"]);
  assert.match(podmanPaths("/e", "m", { root: "/t", target: { platform: "win32", arch: "x64" } }).bin, /usr[\\/]bin$/);
});

test("the pinned Podman zip carries podman.exe with gvproxy.exe and win-sshproxy.exe beside it; the pinned WSL installer is the Microsoft MSI", () => {
  const z = assetFor(TOOLS.podman, { platform: "win32", arch: "x64" });
  assert.equal(z.format, "zip");
  assert.match(z.url, /podman-remote-release-windows_amd64\.zip$/);
  assert.equal(z.sha256, "a42468966997bade4e161b8a5aac96f757f4f88e5d5aa8a4ccaa4e3c089bd55d", "the v6.2.1 release's shasums line");
  assert.equal(z.exe, "podman-6.2.1/usr/bin/podman.exe");
  const w = assetFor(TOOLS.wsl, { platform: "win32", arch: "x64" });
  assert.equal(w.format, "binary");
  assert.match(w.url, /microsoft\/WSL\/releases\/download\/3\.0\.5\/wsl\.3\.0\.5\.0\.x64\.msi$/);
  assert.equal(w.sha256, "2313efc5873e3f8552f42e77f950fabd913c0289078fa89d2100f3421a525eaa");
  assert.throws(() => assetFor(TOOLS.podman, { platform: "darwin", arch: "arm64" }), /no pinned build/);
});

test("a Podman container is read the way a Docker one is: any state but running is stopped, and image IDs compare without sha256:", () => {
  const one = (State: Record<string, string>, Image = "abc") => JSON.stringify([{ State, Image, Config: { Image: "localhost/glassgames:0.1.0", Labels: { "dev.glassgames.run": "k" } } }]);
  assert.equal(parseInspect(one({ Status: "running", StartedAt: "t" })).state, "running");
  for (const st of ["exited", "stopped", "created", "configured", "paused"]) assert.equal(parseInspect(one({ Status: st })).state, "stopped", st);
  assert.equal(parseInspect(one({ Status: "running" })).image, "localhost/glassgames:0.1.0");
  assert.equal(bareId("sha256:abc\n"), "abc");
  assert.equal(bareId("abc"), bareId("sha256:abc"));
});

// ---------- WSL ----------

test("WSL is told from the inbox stub by a version number and a path, never by words (every language)", () => {
  const stub = { version: { code: 0, text: "Copyright (c) Microsoft Corporation. All rights reserved.\nThe Windows Subsystem for Linux is not installed." }, installedProgram: false };
  assert.equal(wslInstalled(stub), false);
  assert.equal(wslInstalled({ version: { code: 1, text: "" }, installedProgram: false }), false);
  const utf16 = [..."WSL version: 3.0.5.0\r\n"].join("\0") + "\0";
  assert.equal(plain(utf16), "WSL version: 3.0.5.0\n");
  assert.equal(wslInstalled({ version: { code: 0, text: utf16 }, installedProgram: false }), true);
  assert.equal(wslInstalled({ version: { code: 1, text: "" }, installedProgram: true }), true, "the installer's program is there");
});

const JOB = { sha256: "2313efc5873e3f8552f42e77f950fabd913c0289078fa89d2100f3421a525eaa", msiexec: "C:\\Windows\\System32\\msiexec.exe", dism: "C:\\Windows\\System32\\dism.exe" };

/** The script's one variable part, decoded: what the elevated process reads as data. */
const dataOf = (script: string): Record<string, unknown> => JSON.parse(Buffer.from(/FromBase64String\('([A-Za-z0-9+/=]+)'\)/.exec(script)![1], "base64").toString("utf8"));

test("the elevated script is one fixed text that reads the installer's path, hash and programs as base64 data, holds the installer open, quotes the path for msiexec, and enables the platform only when it is off", () => {
  const msi = "C:\\Users\\Jane Doe\\.glassgames\\tools\\wsl\\3.0.5\\wsl.msi";
  const on = elevatedScript({ ...JOB, msi, enableVmp: true });
  const off = elevatedScript({ ...JOB, msi, enableVmp: false });
  assert.deepEqual(dataOf(on), { msi, sha: JOB.sha256, msiexec: JOB.msiexec, dism: JOB.dism, vmp: true, lp: "wsl-install" });
  assert.equal(dataOf(off).vmp, false);
  // The path, the hash and the programs are not in the script's text at all.
  for (const word of ["Jane Doe", JOB.sha256, "msiexec.exe", "System32", "SystemRoot"]) assert.ok(!on.includes(word), `${word} isn't code text`);
  assert.match(on, /File\]::Open\(\$a\.msi, 'Open', 'Read', 'Read'\)/, "read share only: nothing can rewrite it while it's checked and installed");
  // The path is inside quotes in ONE argument string: Windows PowerShell 5.1 joins an argument array on spaces, which would cut `Jane Doe` in two.
  assert.ok(on.includes(`-ArgumentList ('/i \\"' + $a.msi + '\\" /qn /norestart /l*v \\"' + $log + '\\"')`) || on.includes(`'/i \"' + $a.msi + '\" /qn /norestart`), on);
  assert.doesNotMatch(on, /-ArgumentList @\(/, "no argument array");
  assert.match(on, /CreateNew/, "the log is made new, never written through something planted");
  assert.match(on, /featurename:VirtualMachinePlatform \/all \/norestart/);
  assert.deepEqual(on.replace(/FromBase64String\('[^']*'\)/, "X"), off.replace(/FromBase64String\('[^']*'\)/, "X"), "one script for both: the choice is data");
  assert.equal(psQuote("a'b"), "'a''b'");
});

test("PowerShell's other quote characters (U+2018 U+2019 U+201A U+201B) are escaped too, and a tools folder holding one is refused", async () => {
  for (const q of ["\u2018", "\u2019", "\u201A", "\u201B", "'"]) assert.equal(psQuote(`x${q}y`), `'x${q}${q}y'`, q.codePointAt(0)!.toString(16));
  const { toolsRoot } = await import("../src/tools.ts");
  for (const q of ["\u2018", "\u2019", "\u201A", "\u201B", "'"]) assert.throws(() => toolsRoot({ GLASSGAMES_TOOLS_HOME: `/x/${q}; evil ${q}` }), /can't hold a single quote/, q.codePointAt(0)!.toString(16));
  assert.equal(toolsRoot({ GLASSGAMES_TOOLS_HOME: "/x/ok" }), "/x/ok");
});

const NASTY = [
  "C:\\Users\\Jane Doe\\wsl.msi", "C:\\Users\\O\u2019Brien\\wsl.msi", "C:\\Users\\a\u2018; Remove-Item C:\\ -Recurse; \u2018b\\wsl.msi", "C:\\Users\\$env:USERNAME\\wsl.msi",
  "C:\\Users\\a`b\\wsl.msi", "C:\\Users\\a;b\\wsl.msi", "C:\\Users\\a'; calc; '\\wsl.msi", "C:\\Users\\a\"b\\wsl.msi", "C:\\Users\\$(calc)\\wsl.msi",
];

test("the generated scripts parse as the same single statement list for nasty paths: spaces, quotes of every kind, $, backtick and ; are data, never code (PowerShell's own parser)", { skip: PWSH_SKIP }, async () => {
  const dir = tmp();
  const check = (name: string, script: string): { count: number; commands: string[]; errors: number } => {
    const f = path.join(dir, name);
    fs.writeFileSync(f, script);
    const out = pwsh(`$t=$null;$e=$null;$ast=[System.Management.Automation.Language.Parser]::ParseFile('${f}',[ref]$t,[ref]$e);$cmds=$ast.FindAll({param($n) $n -is [System.Management.Automation.Language.CommandAst]},$true)|ForEach-Object{$_.GetCommandName()};ConvertTo-Json -Compress @{count=$ast.EndBlock.Statements.Count;errors=@($e).Count;commands=@($cmds)}`);
    return JSON.parse(out);
  };
  const base = check("base.ps1", elevatedScript({ ...JOB, msi: "C:\\x\\wsl.msi", enableVmp: true }));
  assert.equal(base.errors, 0);
  assert.ok(base.count > 3);
  for (const [i, msi] of NASTY.entries()) {
    const got = check(`n${i}.ps1`, elevatedScript({ ...JOB, msi, enableVmp: true }));
    assert.deepEqual(got, base, `the script for ${JSON.stringify(msi)} has the same statements and the same commands`);
    assert.deepEqual(dataOf(elevatedScript({ ...JOB, msi, enableVmp: true })).msi, msi, "and the path comes back exactly");
  }
  // The wrapper that shows the prompt parses cleanly too, for a PowerShell path with every quote in it.
  const { args } = elevateCommand({ SystemRoot: "C:\\Windows" }, elevatedScript({ ...JOB, msi: NASTY[1], enableVmp: false }));
  assert.equal(check("outer.ps1", Buffer.from(args.at(-1)!, "base64").toString("utf16le")).errors, 0);
  // psQuote's output is one string literal in PowerShell's parser, for every quote character.
  const lit = (x: string) => check("q.ps1", `$z = ${psQuote(x)}`);
  for (const x of ["a\u2018b", "a\u2019 ; calc ; \u2018", "a\u201Ab", "a\u201Bb", "a'b"]) assert.deepEqual(lit(x), { count: 1, errors: 0, commands: [] }, x);
});

test("the installer's path must be in a strict allow-list: spaces and an apostrophe are fine; a double quote, $, backtick, ; % and anything not a drive path are not", () => {
  for (const ok_ of ["C:\\Users\\Jane Doe\\.glassgames\\tools\\wsl\\3.0.5\\wsl.msi", "D:\\Users\\O\u2019Brien\\t\\wsl.msi"]) assert.equal(checkMsiPath(ok_), ok_);
  for (const bad_ of ["C:\\Users\\a`b\\wsl.msi", "C:\\Users\\a;b\\wsl.msi", "C:\\Users\\$x\\wsl.msi", "C:\\Users\\a\"b\\wsl.msi", "C:\\Users\\%TEMP%\\wsl.msi", "\\\\server\\share\\wsl.msi", "C:\\a\\..\\wsl.msi", "C:\\a\\wsl.exe", "/tmp/wsl.msi", "C:\\a\\b:c\\wsl.msi"]) assert.throws(() => checkMsiPath(bad_), /isn't one GlassGames will run as administrator/, bad_);
});

test("the elevation wrapper finds a declined prompt by the Win32 error code in the exception chain, not by its words; a wait that runs out ends the child and exits 1460", () => {
  const { args } = elevateCommand({ SystemRoot: "C:\\Windows" }, "exit 0");
  const outer = Buffer.from(args.at(-1)!, "base64").toString("utf16le");
  assert.match(outer, /\$e -is \[System\.ComponentModel\.Win32Exception\] -and \$e\.NativeErrorCode -eq 1223/);
  assert.match(outer, /\$e = \$e\.InnerException/);
  assert.doesNotMatch(outer, /canceled|cancelled|-match/i, "no English text is matched");
  assert.match(outer, /WaitForExit\(\d+\)\) \{ try \{ \$p\.Kill\(\) \} catch \{ \}; exit 1460/);
});

test("the Windows folder must be a drive's own Windows folder: a SystemRoot an unprivileged process can point anywhere is refused, so the elevated script's msiexec and dism are the real ones", async () => {
  const { systemRoot, winTool } = await import("../src/winsys.ts");
  assert.equal(winTool("msiexec.exe", { SystemRoot: "C:\\Windows" }), "C:\\Windows\\System32\\msiexec.exe");
  for (const bad_ of ["C:\\Users\\me\\evil", "C:\\Users\\me\\Windows", "D:\\Temp", "C:\\Windows\\Temp", "C:\\Windows2"]) assert.throws(() => systemRoot({ SystemRoot: bad_ }), /isn't the Windows folder of a drive/, bad_);
  assert.equal(systemRoot({ windir: "d:\\windows\\" }), "d:\\windows");
});

interface World {
  wsl: boolean;
  vmp: string;
  /** The elevated process's exit code. */
  elevated: number;
  calls: string[];
  now: number;
  uptime: number;
}

function wslDeps(w: World, note: RestartNote, consent = true) {
  const run: Run = async (cmd, args) => {
    const tool = path.basename(cmd.replace(/\\/g, "/"));
    w.calls.push(`${tool} ${args[0] ?? ""}`.trim());
    if (tool === "wsl.exe") return w.wsl ? ok("WSL version: 3.0.5.0\n") : ok("The Windows Subsystem for Linux is not installed.");
    if (tool === "powershell.exe") {
      if (args.includes("-EncodedCommand")) {
        const text = Buffer.from(args.at(-1)!, "base64").toString("utf16le");
        if (/RunAs/.test(text)) {
          w.calls.push("UAC");
          if (w.elevated === 0 || w.elevated === 3010) ((w.wsl = true), (w.vmp = "1"));
          return w.elevated === 0 ? ok() : bad("", w.elevated);
        }
      }
      return ok(w.vmp);
    }
    return ok();
  };
  return {
    run, env: { SystemRoot: "C:\\Windows", ProgramFiles: "C:\\Program Files" } as NodeJS.ProcessEnv, exists: () => false, out: (l: string) => w.calls.push(`say: ${l}`),
    installer: async () => (w.calls.push("download+verify"), { path: "C:\\t\\wsl.msi", sha256: "h" }), forget: () => void w.calls.push("forget"), readLog: () => "MSI (s): the log's last line", consent: async () => (w.calls.push("consent"), consent), restartNote: note,
  };
}
const world = (o: Partial<World> = {}): World => ({ wsl: false, vmp: "1", elevated: 0, calls: [], now: 1_000_000, uptime: 600, ...o });
const noteOf = (w: World): RestartNote => ({ file: path.join(tmp(), "wsl-restart-pending"), now: () => w.now, uptime: () => w.uptime });

test("WSL already there: nothing is downloaded or elevated", async () => {
  const w = world({ wsl: true });
  assert.deepEqual(await ensureWsl(wslDeps(w, noteOf(w))), { restart: false });
  assert.deepEqual(w.calls, ["wsl.exe --version", "powershell.exe -NoProfile"], "the version, and whether the platform is on");
});

test("WSL missing: consent first, then the installer is downloaded and verified, THEN the one prompt; a PC with the platform on enables nothing else", async () => {
  const w = world();
  await ensureWsl(wslDeps(w, noteOf(w)));
  const order = w.calls.filter((c) => !c.startsWith("say:"));
  // (The PowerShell calls: reading whether the Virtual Machine Platform is on, then the one elevated process.)
  assert.deepEqual(order, ["wsl.exe --version", "powershell.exe -NoProfile", "consent", "download+verify", "powershell.exe -NoProfile", "UAC"]);
  assert.equal(order.filter((c) => c === "UAC").length, 1, "exactly one elevation");
  assert.ok(w.calls.some((c) => /Allow GlassGames to install WSL/.test(c)));
});

test("without consent (the supervisor, an unattended run, a joiner) nothing is downloaded and nothing is elevated", async () => {
  const w = world();
  await assert.rejects(ensureWsl(wslDeps(w, noteOf(w), false)), /needs your permission.*--allow-wsl/);
  assert.ok(!w.calls.includes("download+verify") && !w.calls.includes("UAC"));
});

test("a restart Windows asks for is reported, remembered until Windows has restarted, and never forced; then hosting goes on", async () => {
  const w = world({ elevated: 3010, vmp: "2" });
  const note = noteOf(w);
  await assert.rejects(ensureWsl(wslDeps(w, note)), (e: Error) => e.message === RESTART_MESSAGE);
  assert.equal(w.calls.filter((c) => c === "UAC").length, 1);
  // Same boot: it doesn't prompt again.
  w.calls.length = 0;
  w.now += 60_000;
  w.uptime += 60;
  await assert.rejects(ensureWsl(wslDeps(w, note)), (e: Error) => e.message === RESTART_MESSAGE);
  assert.deepEqual(w.calls, [], "no probe, no prompt");
  assert.equal(restartPending(note), true);
  // After a restart (uptime is small again): the note is cleared and WSL is ready.
  w.uptime = 30;
  w.now += 3_600_000;
  assert.deepEqual(await ensureWsl(wslDeps(w, note)), { restart: false });
  assert.equal(restartPending(note), false);
  assert.ok(!(w.calls as string[]).includes("UAC"), "WSL answers now: nothing to install");
});

test("a declined prompt, a changed installer and a failed install each say what to do", async () => {
  for (const [code, re] of [[1223, /prompt was declined/], [90, /isn't the file that was checked/], [1603, /installing WSL failed \(code 1603/]] as const) {
    const w = world({ elevated: code });
    await assert.rejects(ensureWsl(wslDeps(w, noteOf(w))), re, String(code));
    assert.equal(restartPending(noteOf(w)), false);
  }
});

// ---------- the machine ----------

test("machine list: the machine by name (a default one carries a star), running or not, with its networking", () => {
  const list = JSON.stringify([{ Name: "other", Running: true }, { Name: "glassgames*", Running: false, UserModeNetworking: true }]);
  assert.deepEqual(parseMachineList(list, "glassgames"), { exists: true, running: false, userModeNetworking: true });
  assert.deepEqual(parseMachineList("[]", "glassgames"), { exists: false, running: false });
  assert.deepEqual(parseMachineList("not json", "glassgames"), { exists: false, running: false });
  assert.deepEqual(machineInitArgs("glassgames"), ["machine", "init", "glassgames", "--user-mode-networking"]);
});

test("`machine start` on a running machine exits 125 'already running': that is fine; any other failure is not", () => {
  assert.equal(alreadyRunning(ok()), true);
  assert.equal(alreadyRunning(bad("Error: unable to start \"glassgames\": already running", 125)), true);
  assert.equal(alreadyRunning(bad("Error: something else", 125)), false);
  assert.equal(alreadyRunning(bad("already running", 1)), false);
});

interface Machine {
  exists: boolean;
  running: boolean;
  userMode: boolean;
  conf?: string;
  /** The ownership marker GlassGames writes into a machine it made. */
  owned?: string;
  /** The marker set once a restart has applied the config. */
  applied?: string;
  /** The machine's podman rejects its containers.conf. */
  rejectsConf?: boolean;
  /** `machine stop` fails this many more times. */
  stopFails?: number;
  /** Podman's connections, and whether `machine init` makes the new machine the default. */
  connections?: { Name: string; Default: boolean }[];
  initTakesDefault?: boolean;
  calls: string[][];
}

const FAKE_CLI = "/t/podman/6.2.1/podman-6.2.1/usr/bin/podman.exe";
const CONF_P = "~/.config/containers/containers.conf";
const OWNED_P = "~/.config/containers/glassgames-owned";
const APPLIED_P = "~/.config/containers/glassgames-conf-applied";

/** A machine of ours, fully set up. */
const mine = (o: Partial<Machine> = {}): Machine => ({ exists: true, running: false, userMode: true, conf: CONTAINERS_CONF, owned: "glassgames\n", applied: APPLIED_MARK, calls: [], ...o });

function machineRun(m: Machine): Run {
  return async (cmd, args) => {
    if (cmd === "docker") return m.running ? ok("6.2.1") : bad("Cannot connect to Podman");
    if (cmd !== FAKE_CLI) return ok();
    m.calls.push(args);
    if (args[0] === "system") {
      if (args[2] === "list") return ok(JSON.stringify(m.connections ?? []));
      if (args[2] === "default") return ((m.connections = (m.connections ?? []).map((c) => ({ ...c, Default: c.Name === args[3] }))), ok());
    }
    if (args[0] !== "machine") return ok();
    const sub = args[1];
    if (sub === "list") return ok(JSON.stringify(m.exists ? [{ Name: "glassgames", Running: m.running, UserModeNetworking: m.userMode }] : []));
    if (sub === "init") {
      m.exists = true;
      m.userMode = args.includes("--user-mode-networking");
      if (m.initTakesDefault) m.connections = [...(m.connections ?? []).map((c) => ({ ...c, Default: false })), { Name: "glassgames", Default: true }];
      return ok();
    }
    if (sub === "start") return m.running ? bad("Error: unable to start \"glassgames\": already running", 125) : ((m.running = true), ok());
    if (sub === "stop") return m.stopFails ? (m.stopFails--, bad("stop failed")) : ((m.running = false), ok());
    if (sub === "rm") return ((m.exists = false), (m.running = false), ok());
    if (sub === "ssh") {
      const c = args[3];
      if (c.includes(`rm -f ${APPLIED_P}`)) m.applied = undefined;
      const w = /echo ([A-Za-z0-9+/=]+) \| base64 -d > (\S+)/.exec(c);
      if (w) {
        const text = Buffer.from(w[1], "base64").toString();
        if (w[2] === CONF_P) m.conf = text;
        else if (w[2] === OWNED_P) m.owned = text;
        else if (w[2] === APPLIED_P) m.applied = text;
        return ok();
      }
      if (c === `cat ${CONF_P} && echo --- && cat ${APPLIED_P}`) return m.conf !== undefined && m.applied !== undefined ? ok(`${m.conf}---\n${m.applied}`) : bad("No such file");
      if (c === `cat ${OWNED_P}`) return m.owned === undefined ? bad("No such file") : ok(m.owned);
      if (c === `cat ${CONF_P}`) return m.conf === undefined ? bad("No such file") : ok(m.conf);
      if (c.startsWith("podman info")) return m.rejectsConf && m.conf !== undefined ? bad("Error: parsing containers.conf") : ok("amd64");
      if (c === `rm -f ${CONF_P}`) return ((m.conf = undefined), ok());
    }
    return ok();
  };
}

function machineDeps(m: Machine): { d: MachineDeps; answers: () => Promise<boolean>; out: string[] } {
  const engine = resolveEngine({ kind: "podman", machine: "glassgames", toolsHome: "/t" }, { platform: "win32", home: "/h", env: {}, arch: "x64" });
  assert.equal(engine.cli.replace(/\\/g, "/"), FAKE_CLI);
  const run = machineRun(m);
  const out: string[] = [];
  let t = 0;
  return { d: { run, engine, out: (l) => out.push(l), now: () => (t += 1), sleep: async () => undefined, waitMs: 5, pollMs: 1 }, answers: async () => (await run("docker", ["info"])).ok, out };
}

test("first use: the machine is made with user-mode networking, started, given its containers.conf by base64 (checked), and restarted once to apply it", async () => {
  const m: Machine = { exists: false, running: false, userMode: false, calls: [] };
  const { d, answers, out } = machineDeps(m);
  await ensureMachine(d, answers, { create: true });
  const subs = m.calls.filter((c) => c[0] === "machine").map((c) => c[1]);
  assert.deepEqual(subs, ["list", "init", "start", "ssh", "ssh", "ssh", "ssh", "ssh", "stop", "start", "ssh", "ssh"]);
  assert.deepEqual(m.calls.find((c) => c[1] === "init"), ["machine", "init", "glassgames", "--user-mode-networking"]);
  assert.equal(m.conf, CONTAINERS_CONF);
  assert.match(CONTAINERS_CONF, new RegExp(`host_containers_internal_ip="${HOST_GATEWAY_IP.replace(/\./g, "\\.")}"`));
  // The file went over as base64 (no quoting of its content on any command line) and was loaded by podman before the restart.
  const write = m.calls.find((c) => c[1] === "ssh" && c[3].includes("base64 -d") && c[3].includes("containers.conf"))!;
  assert.ok(!write[3].includes("host_containers_internal_ip"), "the content is only in its base64 form");
  const iLoad = m.calls.findIndex((c) => c[1] === "ssh" && c[3].startsWith("podman info"));
  assert.equal(m.owned, "glassgames\n", "a machine GlassGames made is marked as its own");
  assert.equal(m.applied, APPLIED_MARK, "and the config is marked applied once the restart worked");
  const iStop = m.calls.findIndex((c) => c[1] === "stop");
  assert.ok(iLoad > 0 && iStop > iLoad, "verified before the restart");
  assert.equal(m.running, true);
  assert.match(out.join("\n"), /first time/);
  // The next start finds the file right and neither writes nor restarts.
  m.calls.length = 0;
  m.running = false;
  await ensureMachine(d, answers, { create: true });
  assert.ok(!m.calls.some((c) => c[1] === "stop" || (c[1] === "ssh" && c[3].includes("base64"))), JSON.stringify(m.calls));
});

test("a running machine ('already running', exit 125) is fine, and a containers.conf that podman rejects is removed and reported, never left to break the API socket", async () => {
  const m = mine({ running: true });
  const a = machineDeps(m);
  await ensureMachine(a.d, a.answers);
  assert.ok(m.calls.some((c) => c[1] === "start"), "start was asked and its 125 tolerated");

  const broken = mine({ rejectsConf: true, conf: undefined, applied: undefined });
  const b = machineDeps(broken);
  await assert.rejects(ensureMachine(b.d, b.answers), /didn't check out.*removed/);
  assert.equal(broken.conf, undefined, "the bad file is gone");
  assert.ok(!broken.calls.some((c) => c[1] === "stop"), "and nothing was restarted on it");
});

test("a machine made without user-mode networking is refused: the container couldn't reach the bridge from it", async () => {
  const m = mine({ userMode: false });
  const { d, answers } = machineDeps(m);
  await assert.rejects(ensureMachine(d, answers, { create: true }), /without user-mode networking.*remove --purge/);
});

test("the base64 write command round-trips the file", () => {
  const cmd = writeFileCommand("~/.config/containers/containers.conf", CONTAINERS_CONF);
  const b64 = /echo (\S+) \|/.exec(cmd)![1];
  assert.equal(Buffer.from(b64, "base64").toString(), CONTAINERS_CONF);
});

// ---------- the manager and the supervisor on Windows ----------

interface Win {
  m: Machine;
  w: World;
  fetched: string[];
  calls: string[];
  mgr: EngineManager;
  home: string;
}

function winManager(o: { wsl?: boolean; machine?: Partial<Machine>; elevated?: number } = {}): Win {
  const home = tmp();
  const w = world({ wsl: o.wsl ?? true, ...(o.elevated !== undefined ? { elevated: o.elevated } : {}) });
  const m: Machine = { exists: false, running: false, userMode: false, calls: [], ...(o.machine ?? {}) };
  const fetched: string[] = [];
  const calls: string[] = [];
  const mRun = machineRun(m);
  const wRun = wslDeps(w, { file: "", now: () => 0, uptime: () => 0 }).run;
  const have = new Set<string>();
  const env = { GLASSGAMES_ENGINE_HOME: path.join(home, "eng"), GLASSGAMES_TOOLS_HOME: "/t", SystemRoot: "C:\\Windows", ProgramFiles: "C:\\Program Files" };
  const run: Run = async (cmd, args) => {
    calls.push(`${path.basename(cmd.replace(/\\/g, "/"))} ${args.join(" ")}`);
    if (cmd === "docker" || cmd === FAKE_CLI) return mRun(cmd, args);
    return wRun(cmd, args);
  };
  const mgr = makeEngineManager({
    platform: "win32", home, env, run, recorded: () => ({ hasHost: false }), arch: "x64", sleep: async () => undefined, waitMs: 10, pollMs: 1,
    now: () => w.now, uptime: () => w.uptime, exists: () => false,
    installed: (n) => have.has(n), ensure: async (n) => (fetched.push(n), have.add(n), { path: n === "wsl" ? "C:\\t\\wsl.msi" : FAKE_CLI }),
  });
  return { m, w, fetched, calls, mgr, home };
}

test("starting the Windows engine: Podman is fetched once (no WSL work when WSL is there), the machine comes up, and a second start does nothing", async () => {
  const t = winManager();
  t.mgr.choose(undefined);
  await t.mgr.start([], () => undefined, { create: true });
  assert.deepEqual(t.fetched, ["podman"], "no installer, no WSL download");
  assert.ok(!t.w.calls.includes("UAC"));
  assert.equal(t.m.running, true);
  const n = t.m.calls.length;
  await t.mgr.start([], () => undefined);
  assert.equal(t.m.calls.length, n, "answering already: only the one docker info");
  assert.deepEqual(await t.mgr.missingInside(["C:\\Users\\x\\f"]), [], "WSL shares every drive");
});

test("a host on a PC without WSL needs consent: without it nothing is fetched but Podman's own check, with it one prompt installs WSL and hosting goes on", async () => {
  const t = winManager({ wsl: false });
  t.mgr.choose(undefined);
  await assert.rejects(t.mgr.start([], () => undefined), /needs your permission/);
  assert.deepEqual(t.fetched, [], "no download");
  await t.mgr.start([], () => undefined, { allowWsl: async () => true, create: true });
  assert.deepEqual(t.fetched, ["wsl", "podman"]);
  assert.equal(t.w.calls.filter((c) => c === "UAC").length, 1);
  assert.equal(t.m.running, true);
  assert.ok(t.m.calls.some((c) => c[1] === "init"));
});

test("with a restart pending the engine says so and starts nothing", async () => {
  const t = winManager({ wsl: false, elevated: 3010 });
  t.mgr.choose(undefined);
  await assert.rejects(t.mgr.start([], () => undefined, { allowWsl: async () => true }), (e: Error) => e.message === RESTART_MESSAGE);
  assert.equal(t.m.exists, false, "no machine before Windows restarts");
  assert.ok(!t.fetched.includes("podman"));
});

test("remove --purge deletes the machine (and only the studio's)", async () => {
  const t = winManager({ machine: mine({ running: true }) });
  t.mgr.choose(undefined);
  const out: string[] = [];
  const mgr = makeEngineManager({ platform: "win32", home: t.home, env: { GLASSGAMES_ENGINE_HOME: path.join(t.home, "eng"), GLASSGAMES_TOOLS_HOME: "/t" }, run: machineRun(t.m), recorded: () => ({ hasHost: false }), exists: () => true });
  mgr.choose(undefined);
  await mgr.destroy((l) => out.push(l));
  assert.deepEqual(t.m.calls.find((c) => c[1] === "rm"), ["machine", "rm", "--force", "glassgames"]);
  assert.match(out.join(""), /Deleted the studio's engine/);
});

test("after a sign-in the supervisor starts the machine and, in the same check, the stopped container (a Podman machine doesn't restart containers itself)", async () => {
  const t = winManager({ machine: mine() });
  const logs: string[] = [];
  let container = "exited";
  const mRun = machineRun(t.m);
  const run: Run = async (cmd, args) => {
    if (cmd === "docker") {
      if (!t.m.running) return bad("Cannot connect");
      if (args[0] === "inspect") return ok(JSON.stringify([{ State: { Status: container }, Image: "i", Config: { Labels: {} } }]));
      if (args[0] === "start") return ((container = "running"), ok());
      return ok("6.2.1");
    }
    return mRun(cmd, args);
  };
  const run2 = run;
  const home = t.home;
  const mgr = makeEngineManager({ platform: "win32", home, env: { GLASSGAMES_ENGINE_HOME: path.join(home, "eng"), GLASSGAMES_TOOLS_HOME: "/t" }, run: run2, recorded: () => ({ record: { kind: "podman", machine: "glassgames", toolsHome: "/t" }, hasHost: true }), installed: () => true, ensure: async (n) => ({ path: n }), exists: () => true, now: () => 1, uptime: () => 5000, sleep: async () => undefined, waitMs: 10, pollMs: 1 });
  const state: HostState = { enabled: true, people: {}, engine: { kind: "podman", machine: "glassgames", toolsHome: "/t" }, run: { image: "glassgames:0.1.0", platform: "win32", hostname: "glassgames", tags: [], port: 8791, mirrorRoot: "C:\\m", mirrorNames: ["g"], hubJson: "C:\\h.json", tokenFile: "C:\\t" } };
  const r = await tick({ run: run2, engine: mgr, state: () => state, log: (l) => logs.push(l), memo: {} });
  assert.equal(r, "started");
  assert.equal(container, "running");
  assert.deepEqual(logs.filter((l) => /engine|stopped|started/.test(l) && !/Starting the studio/.test(l)), ["host: the engine isn't running: starting it", "host: engine started", "host: glassgames-host is stopped: starting it", "host: started"]);
  // The machine was started with the 125-tolerant path and never asked for admin: no UAC at all.
  assert.ok(!t.w.calls.includes("UAC"));
});

test("a missing Podman program is a clear 'isn't installed yet', not a crash (the Run of a Podman engine)", async () => {
  const engine = resolveEngine({ kind: "podman" }, { platform: "win32", home: "/nonexistent-home", env: {}, arch: "x64" });
  const run = makeRun(() => engine);
  const r = await run("docker", ["info"]);
  assert.equal(r.ok, false);
  assert.equal(r.missing, true);
  assert.match(r.err, /Podman \(GlassGames' own engine\).*isn't installed yet/);
});

test("the Run of a Podman engine passes the engine's words: its machine named, and podman's info format (ggd 0.3.0 left them out, so host up never saw the engine answer)", { skip: process.platform === "win32" && "the fake podman is a shell script" }, async () => {
  const dir = tmp();
  const cli = path.join(dir, "podman");
  // A fake podman that prints what it was given.
  fs.writeFileSync(cli, '#!/bin/sh\necho "args=$*"\n', { mode: 0o755 });
  const engine = { ...resolveEngine({ kind: "podman", machine: "glassgames" }, { platform: "win32", home: dir, env: {}, arch: "x64" }), cli };
  const run = makeRun(() => engine);
  const info = await run("docker", ["info", "--format", "{{.ServerVersion}}"]);
  assert.ok(info.ok, info.err);
  assert.equal(info.out.trim(), "args=--connection glassgames info --format {{.Version.Version}}");
  const ps = await run("docker", ["ps", "-a"]);
  assert.equal(ps.out.trim(), "args=--connection glassgames ps -a");
});

test("a large installer is streamed to disk and its hash is checked before it is kept: a different file leaves nothing behind", async () => {
  const { ensureTool, installed, sha256 } = await import("../src/tools.ts");
  const root = tmp();
  const bytes = Buffer.from("pretend this is 350 MB");
  const table = { wsl: { ...TOOLS.wsl, assets: { "win32-x64": { ...TOOLS.wsl.assets["win32-x64"]!, sha256: sha256(bytes) } } } };
  const target = { platform: "win32" as const, arch: "x64" };
  await assert.rejects(ensureTool("wsl", { root, target, table, downloadFile: async (_u, dest) => (fs.writeFileSync(dest, "other"), sha256(Buffer.from("other"))) }), /has the SHA-256 .*not the pinned/);
  assert.deepEqual(fs.readdirSync(path.join(root, "wsl")), [], "no staging folder left");
  const got = await ensureTool("wsl", { root, target, table, downloadFile: async (_u, dest, progress) => (fs.writeFileSync(dest, bytes), progress(bytes.length, bytes.length), sha256(bytes)) });
  assert.equal(fs.readFileSync(got.path, "utf8"), "pretend this is 350 MB");
  assert.equal(installed("wsl", { root, target, table })?.path, got.path);
});

// ---------- review fixes ----------

/** The data the elevated script was given, from the command that was run (outer script, then the inner one it starts). */
function elevatedData(args: string[]): Record<string, unknown> {
  const outer = Buffer.from(args.at(-1)!, "base64").toString("utf16le");
  const inner = Buffer.from(/'-EncodedCommand', '([A-Za-z0-9+/=]+)'/.exec(outer)![1], "base64").toString("utf16le");
  return dataOf(inner);
}

test("a failed or changed installer is deleted so the next try fetches a fresh one; a declined prompt and a restart keep it; a failure shows the installer's log", async () => {
  for (const [code, forgets] of [[90, true], [1603, true], [1460, true], [1223, false], [3010, false]] as const) {
    const w = world({ elevated: code });
    await assert.rejects(ensureWsl(wslDeps(w, noteOf(w))), /./, String(code));
    assert.equal((w.calls as string[]).includes("forget"), forgets, `code ${code}`);
  }
  const w = world({ elevated: 1603 });
  await assert.rejects(ensureWsl(wslDeps(w, noteOf(w))), /code 1603[\s\S]*log ends:\nMSI \(s\): the log's last line/);
  const t = world({ elevated: 1460 });
  await assert.rejects(ensureWsl(wslDeps(t, noteOf(t))), /timed out/);
});

test("a timeout is reported as a timeout, not as code 1: both kinds of Run say so", async () => {
  const run = makeRun(() => undefined);
  const slow = ["-e", "setTimeout(() => {}, 20000)"];
  assert.equal((await run(process.execPath, slow, { timeoutMs: 300 })).timedOut, true);
  const inherited = await run(process.execPath, slow, { timeoutMs: 300, inherit: true });
  assert.deepEqual([inherited.ok, inherited.timedOut], [false, true]);
  assert.equal((await run(process.execPath, ["-e", "0"], { timeoutMs: 20_000 })).timedOut, undefined);
});

test("WSL present but the Virtual Machine Platform off: without consent it stops with that message and fetches nothing; with it the one prompt only turns the platform on", async () => {
  const w = world({ wsl: true, vmp: "2" });
  await assert.rejects(ensureWsl(wslDeps(w, noteOf(w), false)), /Virtual Machine Platform turned on.*--allow-wsl/);
  assert.ok(!w.calls.includes("download+verify") && !w.calls.includes("UAC"));

  const seen: string[][] = [];
  const deps = wslDeps(w, noteOf(w));
  const inner = deps.run;
  await assert.rejects(ensureWsl({ ...deps, run: async (c, a, o) => (a.includes("-EncodedCommand") && seen.push(a), inner(c, a, o)) }), /./).catch(() => undefined);
  const data = elevatedData(seen.at(-1)!);
  assert.deepEqual([data.msi, data.vmp], ["", true], "no installer, only the platform");
  assert.ok(!w.calls.includes("download+verify"), "WSL is there: nothing to download");
});

test("the machine is made only by `ggd host up`: without create (the supervisor) a missing machine is reported and `machine init` never runs; init has a timeout", async () => {
  const gone: Machine = { exists: false, running: false, userMode: false, calls: [] };
  const a = machineDeps(gone);
  await assert.rejects(ensureMachine(a.d, a.answers), /isn't there: run ggd host up/);
  assert.ok(!gone.calls.some((c) => c[1] === "init"));

  const t = winManager({ machine: { exists: false } });
  t.mgr.choose(undefined);
  await assert.rejects(t.mgr.start([], () => undefined), /isn't there: run ggd host up/);
  assert.ok(!t.m.calls.some((c) => c[1] === "init"), "start without create never inits");

  const m: Machine = { exists: false, running: false, userMode: false, calls: [] };
  const opts: Record<string, unknown>[] = [];
  const b = machineDeps(m);
  const inner = b.d.run;
  await ensureMachine({ ...b.d, run: async (c, args, o) => (args[1] === "init" && opts.push({ ...o }), inner(c, args, o)) }, b.answers, { create: true });
  assert.equal(opts.length, 1);
  assert.ok(typeof opts[0].timeoutMs === "number" && (opts[0].timeoutMs as number) >= 10 * 60_000, "a timeout is given");
});

test("a restart that fails after the config was written leaves it unapplied: the next run restarts again, and only a restart that worked sets the marker", async () => {
  const m = mine({ conf: undefined, applied: undefined, stopFails: 1 });
  const { d, answers } = machineDeps(m);
  await assert.rejects(ensureMachine(d, answers, { create: true }), /couldn't stop the engine/);
  assert.equal(m.conf, CONTAINERS_CONF);
  assert.equal(m.applied, undefined, "written, not applied");
  m.calls.length = 0;
  await ensureMachine(d, answers, { create: true });
  assert.ok(m.calls.some((c) => c[1] === "stop"), "restarted again though the file was already right");
  assert.equal(m.applied, APPLIED_MARK);
  m.calls.length = 0;
  await ensureMachine(d, answers, { create: true });
  assert.ok(!m.calls.some((c) => c[1] === "stop"), "and then it is left alone");
});

test("a machine that exists but GlassGames didn't make is never adopted; a machine named podman-machine-default is never ggd's", async () => {
  const theirs = mine({ owned: undefined, conf: undefined, applied: undefined });
  const { d, answers } = machineDeps(theirs);
  await assert.rejects(ensureMachine(d, answers, { create: true }), /GlassGames didn't make it/);
  assert.equal(theirs.conf, undefined, "nothing was written into it");
  const { chooseEngine, cleanEngine } = await import("../src/engine.ts");
  assert.throws(() => chooseEngine({ platform: "win32", hasHost: false, env: { GLASSGAMES_PODMAN_MACHINE: "podman-machine-default" } }), /not podman-machine-default/);
  assert.deepEqual(cleanEngine({ kind: "podman", machine: "podman-machine-default" }), { kind: "podman" });
});

test("a machine init that makes glassgames the default connection is put back to the person's own default", async () => {
  const m: Machine = { exists: false, running: false, userMode: false, calls: [], initTakesDefault: true, connections: [{ Name: "podman-machine-default", Default: true }] };
  const { d, answers } = machineDeps(m);
  await ensureMachine(d, answers, { create: true });
  assert.deepEqual(m.connections!.filter((c) => c.Default).map((c) => c.Name), ["podman-machine-default"]);
  // With none before, there is nothing to put back (it can't be unset): it is left, and calls name the machine anyway.
  const n: Machine = { exists: false, running: false, userMode: false, calls: [], initTakesDefault: true };
  const e = machineDeps(n);
  await ensureMachine(e.d, e.answers, { create: true });
  assert.ok(!n.calls.some((c) => c[0] === "system" && c[2] === "default"));
});

test("podman's connections file is steered by nothing in the person's shell, and tar comes from the checked Windows folder", async () => {
  const e = resolveEngine({ kind: "podman" }, { platform: "win32", home: "/h", env: {}, arch: "x64" });
  assert.ok("PODMAN_CONNECTIONS_CONF" in e.env && e.env.PODMAN_CONNECTIONS_CONF === undefined);
  const { tarProgram } = await import("../src/tools.ts");
  assert.equal(tarProgram("win32", { SystemRoot: "C:\\Windows" }), "C:\\Windows\\System32\\tar.exe");
  assert.throws(() => tarProgram("win32", { SystemRoot: "C:\\Users\\me\\x" }), /isn't the Windows folder/);
  assert.equal(tarProgram("darwin"), "/usr/bin/tar");
});

test("a download that fails mid-stream has its file closed before the error is thrown (so deleting the staging folder can't fail with EBUSY on Windows and hide it)", async () => {
  const http = await import("node:http");
  const server = http.createServer((_q, res) => {
    res.writeHead(200, { "content-length": "100000" });
    res.write("x".repeat(1000));
    setTimeout(() => res.socket!.destroy(), 50);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { realDownloadFile } = await import("../src/tools.ts");
  const real = fs.createWriteStream;
  let stream: fs.WriteStream | undefined;
  (fs as { createWriteStream: unknown }).createWriteStream = (...a: Parameters<typeof fs.createWriteStream>) => (stream = real(...a));
  try {
    await assert.rejects(realDownloadFile(`http://127.0.0.1:${(server.address() as { port: number }).port}/f`, path.join(tmp(), "f.bin"), () => undefined));
    assert.ok(stream && stream.closed, "closed, not only destroyed");
  } finally {
    (fs as { createWriteStream: unknown }).createWriteStream = real;
    server.close();
  }
});
