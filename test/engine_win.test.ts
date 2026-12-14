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
  alreadyRunning, CONTAINERS_CONF, elevateCommand, elevatedScript, ensureMachine, ensureWsl, HOST_GATEWAY_IP, machineInitArgs, parseMachineList, plain, psQuote,
  restartPending, RESTART_MESSAGE, writeFileCommand, wslInstalled, type MachineDeps, type RestartNote,
} from "../src/engine_win.ts";
import { bareId, parseInspect, runArgs, type RunSettings } from "../src/host_core.ts";
import { makeRun, type Run, type RunResult } from "../src/host_run.ts";
import { tick } from "../src/host_supervisor.ts";
import type { HostState } from "../src/host_state.ts";
import { assetFor, TOOLS } from "../src/tools.ts";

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

test("the elevated script holds the installer open while it hashes it, runs msiexec /qn /norestart, turns the Virtual Machine Platform on only when it is off, and is passed as an encoded command", () => {
  const msi = "C:\\Users\\O'Brien\\.glassgames\\tools\\wsl\\3.0.5\\wsl.msi";
  const hash = "2313efc5873e3f8552f42e77f950fabd913c0289078fa89d2100f3421a525eaa";
  const withVmp = elevatedScript(msi, hash, true);
  assert.match(withVmp, /File\]::Open\('C:\\Users\\O''Brien\\.*wsl\.msi', 'Open', 'Read', 'Read'\)/, "read share only: nothing can rewrite it while it's checked and installed");
  assert.ok(withVmp.includes(`-ne '${hash}'`));
  assert.match(withVmp, /msiexec\.exe'\) -ArgumentList @\('\/i', '.*wsl\.msi', '\/qn', '\/norestart'\)/);
  assert.match(withVmp, /featurename:VirtualMachinePlatform', '\/all', '\/norestart'/);
  assert.doesNotMatch(elevatedScript(msi, hash, false), /dism/i, "the platform is already on: nothing else is enabled");
  assert.equal(psQuote("a'b"), "'a''b'");

  const { cmd, args } = elevateCommand({ SystemRoot: "C:\\Windows" }, withVmp);
  assert.match(cmd, /WindowsPowerShell[\\/]v1\.0[\\/]powershell\.exe$/);
  assert.equal(args[args.indexOf("-EncodedCommand") - 0], "-EncodedCommand");
  const outer = Buffer.from(args.at(-1)!, "base64").toString("utf16le");
  assert.match(outer, /-Verb RunAs/, "ShellExecute's runas: the one UAC prompt");
  assert.match(outer, /1223/, "a no at the prompt is told apart");
  const innerB64 = /'-EncodedCommand', '([A-Za-z0-9+/=]+)'/.exec(outer)![1];
  assert.equal(Buffer.from(innerB64, "base64").toString("utf16le"), withVmp);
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
          if (w.elevated === 0 || w.elevated === 3010) w.wsl = true;
          return w.elevated === 0 ? ok() : bad("", w.elevated);
        }
      }
      return ok(w.vmp);
    }
    return ok();
  };
  return {
    run, env: { SystemRoot: "C:\\Windows", ProgramFiles: "C:\\Program Files" } as NodeJS.ProcessEnv, exists: () => false, out: (l: string) => w.calls.push(`say: ${l}`),
    installer: async () => (w.calls.push("download+verify"), { path: "C:\\t\\wsl.msi", sha256: "h" }), consent: async () => (w.calls.push("consent"), consent), restartNote: note,
  };
}
const world = (o: Partial<World> = {}): World => ({ wsl: false, vmp: "1", elevated: 0, calls: [], now: 1_000_000, uptime: 600, ...o });
const noteOf = (w: World): RestartNote => ({ file: path.join(tmp(), "wsl-restart-pending"), now: () => w.now, uptime: () => w.uptime });

test("WSL already there: nothing is downloaded or elevated", async () => {
  const w = world({ wsl: true });
  assert.deepEqual(await ensureWsl(wslDeps(w, noteOf(w))), { restart: false });
  assert.deepEqual(w.calls, ["wsl.exe --version"]);
});

test("WSL missing: consent first, then the installer is downloaded and verified, THEN the one prompt; a PC with the platform on enables nothing else", async () => {
  const w = world();
  await ensureWsl(wslDeps(w, noteOf(w)));
  const order = w.calls.filter((c) => !c.startsWith("say:"));
  // (The two PowerShell calls: reading whether the Virtual Machine Platform is on, then the one elevated process.)
  assert.deepEqual(order, ["wsl.exe --version", "consent", "download+verify", "powershell.exe -NoProfile", "powershell.exe -NoProfile", "UAC"]);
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
  /** The machine's podman rejects its containers.conf. */
  rejectsConf?: boolean;
  calls: string[][];
}

const FAKE_CLI = "/t/podman/6.2.1/podman-6.2.1/usr/bin/podman.exe";

function machineRun(m: Machine): Run {
  return async (cmd, args) => {
    if (cmd === "docker") return m.running ? ok("6.2.1") : bad("Cannot connect to Podman");
    if (cmd !== FAKE_CLI) return ok();
    m.calls.push(args);
    if (args[0] !== "machine") return ok();
    const sub = args[1];
    if (sub === "list") return ok(JSON.stringify(m.exists ? [{ Name: "glassgames", Running: m.running, UserModeNetworking: m.userMode }] : []));
    if (sub === "init") return ((m.exists = true), (m.userMode = args.includes("--user-mode-networking")), ok());
    if (sub === "start") return m.running ? bad("Error: unable to start \"glassgames\": already running", 125) : ((m.running = true), ok());
    if (sub === "stop") return ((m.running = false), ok());
    if (sub === "rm") return ((m.exists = false), (m.running = false), ok());
    if (sub === "ssh") {
      const c = args[3];
      const w = /echo ([A-Za-z0-9+/=]+) \| base64 -d > /.exec(c);
      if (w) return ((m.conf = Buffer.from(w[1], "base64").toString()), ok());
      if (c.startsWith("cat ")) return m.conf === undefined ? bad("No such file") : ok(m.conf);
      if (c.startsWith("podman info")) return m.rejectsConf ? bad("Error: parsing containers.conf") : ok("amd64");
      if (c.startsWith("rm ")) return ((m.conf = undefined), ok());
    }
    return ok();
  };
}

function machineDeps(m: Machine): { d: MachineDeps; answers: () => Promise<boolean>; out: string[] } {
  const engine = resolveEngine({ kind: "podman", machine: "glassgames" }, { platform: "win32", home: "/h", env: { GLASSGAMES_TOOLS_HOME: "/t" }, arch: "x64" });
  assert.equal(engine.cli.replace(/\\/g, "/"), FAKE_CLI);
  const run = machineRun(m);
  const out: string[] = [];
  let t = 0;
  return { d: { run, engine, out: (l) => out.push(l), now: () => (t += 1), sleep: async () => undefined, waitMs: 5, pollMs: 1 }, answers: async () => (await run("docker", ["info"])).ok, out };
}

test("first use: the machine is made with user-mode networking, started, given its containers.conf by base64 (checked), and restarted once to apply it", async () => {
  const m: Machine = { exists: false, running: false, userMode: false, calls: [] };
  const { d, answers, out } = machineDeps(m);
  await ensureMachine(d, answers);
  const subs = m.calls.filter((c) => c[0] === "machine").map((c) => c[1]);
  assert.deepEqual(subs, ["list", "init", "start", "ssh", "ssh", "ssh", "ssh", "stop", "start"]);
  assert.deepEqual(m.calls.find((c) => c[1] === "init"), ["machine", "init", "glassgames", "--user-mode-networking"]);
  assert.equal(m.conf, CONTAINERS_CONF);
  assert.match(CONTAINERS_CONF, new RegExp(`host_containers_internal_ip="${HOST_GATEWAY_IP.replace(/\./g, "\\.")}"`));
  // The file went over as base64 (no quoting of its content on any command line) and was loaded by podman before the restart.
  const write = m.calls.find((c) => c[1] === "ssh" && c[3].includes("base64 -d"))!;
  assert.ok(!write[3].includes("host_containers_internal_ip"), "the content is only in its base64 form");
  const iLoad = m.calls.findIndex((c) => c[1] === "ssh" && c[3].startsWith("podman info"));
  const iStop = m.calls.findIndex((c) => c[1] === "stop");
  assert.ok(iLoad > 0 && iStop > iLoad, "verified before the restart");
  assert.equal(m.running, true);
  assert.match(out.join("\n"), /first time/);
  // The next start finds the file right and neither writes nor restarts.
  m.calls.length = 0;
  m.running = false;
  await ensureMachine(d, answers);
  assert.ok(!m.calls.some((c) => c[1] === "stop" || (c[1] === "ssh" && c[3].includes("base64"))), JSON.stringify(m.calls));
});

test("a running machine ('already running', exit 125) is fine, and a containers.conf that podman rejects is removed and reported, never left to break the API socket", async () => {
  const m: Machine = { exists: true, running: true, userMode: true, conf: CONTAINERS_CONF, calls: [] };
  const a = machineDeps(m);
  await ensureMachine(a.d, a.answers);
  assert.ok(m.calls.some((c) => c[1] === "start"), "start was asked and its 125 tolerated");

  const broken: Machine = { exists: true, running: false, userMode: true, rejectsConf: true, calls: [] };
  const b = machineDeps(broken);
  await assert.rejects(ensureMachine(b.d, b.answers), /didn't check out.*removed/);
  assert.equal(broken.conf, undefined, "the bad file is gone");
  assert.ok(!broken.calls.some((c) => c[1] === "stop"), "and nothing was restarted on it");
});

test("a machine made without user-mode networking is refused: the container couldn't reach the bridge from it", async () => {
  const m: Machine = { exists: true, running: false, userMode: false, calls: [] };
  const { d, answers } = machineDeps(m);
  await assert.rejects(ensureMachine(d, answers), /without user-mode networking/);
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
  await t.mgr.start([], () => undefined);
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
  await t.mgr.start([], () => undefined, { allowWsl: async () => true });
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
  const t = winManager({ machine: { exists: true, running: true, userMode: true } });
  t.mgr.choose(undefined);
  const out: string[] = [];
  const mgr = makeEngineManager({ platform: "win32", home: t.home, env: { GLASSGAMES_ENGINE_HOME: path.join(t.home, "eng"), GLASSGAMES_TOOLS_HOME: "/t" }, run: machineRun(t.m), recorded: () => ({ hasHost: false }), exists: () => true });
  mgr.choose(undefined);
  await mgr.destroy((l) => out.push(l));
  assert.deepEqual(t.m.calls.find((c) => c[1] === "rm"), ["machine", "rm", "--force", "glassgames"]);
  assert.match(out.join(""), /Deleted the studio's engine/);
});

test("after a sign-in the supervisor starts the machine and, in the same check, the stopped container (a Podman machine doesn't restart containers itself)", async () => {
  const t = winManager({ machine: { exists: true, running: false, userMode: true, conf: CONTAINERS_CONF } });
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
  const mgr = makeEngineManager({ platform: "win32", home, env: { GLASSGAMES_ENGINE_HOME: path.join(home, "eng"), GLASSGAMES_TOOLS_HOME: "/t" }, run: run2, recorded: () => ({ record: { kind: "podman", machine: "glassgames" }, hasHost: true }), installed: () => true, ensure: async (n) => ({ path: n }), exists: () => true, now: () => 1, uptime: () => 5000, sleep: async () => undefined, waitMs: 10, pollMs: 1 });
  const state: HostState = { enabled: true, people: {}, engine: { kind: "podman", machine: "glassgames" }, run: { image: "glassgames:0.1.0", platform: "win32", hostname: "glassgames", tags: [], port: 8791, mirrorRoot: "C:\\m", mirrorNames: ["g"], hubJson: "C:\\h.json", tokenFile: "C:\\t" } };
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
