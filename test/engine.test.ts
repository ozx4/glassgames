import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { longestSocket, socketPathProblem, chooseEngine, cleanEngine, colimaPaths, colimaStartArgs, bindSources, engineHome, parseKind, planMounts, resolveEngine, resourcesFor, type EngineRecord } from "../src/engine.ts";
import { makeEngineManager, type EngineManager } from "../src/engine_manage.ts";
import { assetFor, ensureTool, installed, plannedPath, sha256, toolPath, TOOLS, toolsRoot, LICENSE_ASSETS, type ToolSpec } from "../src/tools.ts";
import { LICENSE_FILES } from "../src/self.ts";
import { hostCommand, type HostDeps } from "../src/host.ts";
import { runArgs, type RunSettings } from "../src/host_core.ts";
import { engineProcessEnv, makeRun, type Run, type RunResult } from "../src/host_run.ts";
import { hostDir, readState, recordedEngine, writeState, type HostState } from "../src/host_state.ts";
import { tick } from "../src/host_supervisor.ts";

const tmp = (): string => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ggd-engine-")));
const ok = (out = ""): RunResult => ({ ok: true, out, err: "" });
const bad = (err = "no"): RunResult => ({ ok: false, out: "", err });

// ---------- which engine ----------

test("a new Mac host gets GlassGames' own Colima, a new Windows host its own Podman, a new Linux host the docker it has; --engine docker keeps Docker Desktop or OrbStack available", () => {
  assert.deepEqual(chooseEngine({ platform: "darwin", hasHost: false }), { record: { kind: "colima", profile: "glassgames" }, why: "new host" });
  assert.equal(chooseEngine({ platform: "linux", hasHost: false }).record.kind, "docker");
  assert.deepEqual(chooseEngine({ platform: "win32", hasHost: false }), { record: { kind: "podman", machine: "glassgames" }, why: "new host" });
  assert.equal(chooseEngine({ platform: "win32", hasHost: false, flag: "docker" }).record.kind, "docker", "--engine docker keeps Docker Desktop on Windows");
  assert.deepEqual(chooseEngine({ platform: "darwin", hasHost: false, flag: "docker" }), { record: { kind: "docker" }, why: "chosen" });
  for (const v of ["docker", "desktop", "orbstack", "Docker"]) assert.equal(parseKind(v), "docker");
  assert.equal(parseKind("colima"), "colima");
  assert.equal(parseKind(undefined), undefined);
  assert.equal(parseKind("podman"), "podman");
  assert.throws(() => parseKind("kubernetes"), /colima .* podman .* or docker/);
  assert.throws(() => chooseEngine({ platform: "linux", hasHost: false, flag: "colima" }), /for a Mac/);
  assert.throws(() => chooseEngine({ platform: "darwin", hasHost: false, flag: "podman" }), /for Windows/);
});

test("a host made before engines were recorded (0.2.x) stays on Docker; a recorded engine wins; moving a host to another engine is refused, never done", () => {
  const legacy = chooseEngine({ platform: "darwin", hasHost: true });
  assert.deepEqual(legacy, { record: { kind: "docker" }, why: "existing host" });
  assert.equal(chooseEngine({ platform: "darwin", hasHost: true, recorded: { kind: "colima", profile: "glassgames" } }).record.kind, "colima");
  assert.equal(chooseEngine({ platform: "darwin", hasHost: true, flag: "docker" }).record.kind, "docker", "the same engine again is fine");
  assert.throws(() => chooseEngine({ platform: "darwin", hasHost: true, flag: "colima" }), /its data and its Tailscale sign-in are.*ggd host remove/);
  assert.throws(() => chooseEngine({ platform: "darwin", hasHost: true, recorded: { kind: "colima" }, flag: "docker" }), /ggd host remove/);
  // A throwaway profile for side-by-side runs, validated.
  assert.equal(chooseEngine({ platform: "darwin", hasHost: false, env: { GLASSGAMES_COLIMA_PROFILE: "ggtest" } }).record.profile, "ggtest");
  assert.throws(() => chooseEngine({ platform: "darwin", hasHost: false, env: { GLASSGAMES_COLIMA_PROFILE: "../x" } }), /profile name/);
});

test("the host state keeps the engine: written, read back, and a host file without one reads as a host to keep on Docker", () => {
  const dir = tmp();
  const run: RunSettings = { image: "glassgames:0.1.0", platform: "darwin", hostname: "glassgames", tags: [], port: 8791, mirrorRoot: "/m", mirrorNames: ["g"], hubJson: "/h/hub.json", tokenFile: "/d/t" };
  writeState(dir, { enabled: true, people: {}, run });
  assert.deepEqual(recordedEngine(dir), { hasHost: true }, "0.2.x state: settings, no engine");
  assert.equal(chooseEngine({ platform: "darwin", ...recordedEngine(dir) }).record.kind, "docker");
  const rec: EngineRecord = { kind: "colima", profile: "glassgames", mounts: ["/Volumes/Games/mirror"] };
  writeState(dir, { enabled: true, people: {}, run, engine: rec });
  assert.deepEqual(readState(dir).engine, rec);
  assert.deepEqual(recordedEngine(dir), { record: rec, hasHost: true });
  assert.deepEqual(recordedEngine(tmp()), { hasHost: false }, "no state at all: a new host");
  // Junk is dropped, never trusted.
  assert.deepEqual(cleanEngine({ kind: "podman", machine: "Bad Name", profile: "x" }), { kind: "podman" });
  assert.equal(cleanEngine({ kind: "kubernetes" }), undefined);
  assert.deepEqual(cleanEngine({ kind: "colima", profile: "Bad Name", mounts: ["rel", "/ok", "/a:b", 3] }), { kind: "colima", mounts: ["/ok"] });
  assert.deepEqual(cleanEngine({ kind: "docker", context: "desktop-linux", profile: "x" }), { kind: "docker", context: "desktop-linux" });
});

// ---------- how it is reached ----------

test("the managed engine is reached by its own socket and its own folders, whatever the person's shell says, and never by their context", () => {
  const home = "/Users/x";
  const shell = { HOME: home, PATH: "/usr/bin:/opt/homebrew/bin", DOCKER_HOST: "unix:///Users/x/.colima/default/docker.sock", DOCKER_CONTEXT: "colima", DOCKER_CONFIG: "/Users/x/.docker", COLIMA_HOME: "/Users/x/.colima" };
  const e = resolveEngine({ kind: "colima", profile: "glassgames" }, { platform: "darwin", home, env: shell });
  const c = colimaPaths(engineHome(shell, home), "glassgames", { root: toolsRoot(shell, home) });
  assert.equal(e.cli, c.docker);
  assert.ok(e.cli.startsWith("/Users/x/.glassgames/tools/"));
  assert.equal(e.env.DOCKER_HOST, `unix://${c.socket}`);
  assert.equal(e.env.COLIMA_HOME, c.home, "not the person's ~/.colima");
  assert.notEqual(e.env.COLIMA_HOME, shell.COLIMA_HOME);
  assert.equal(e.env.DOCKER_CONTEXT, undefined);
  assert.ok("DOCKER_CONTEXT" in e.env, "named, so it is removed from the child's environment");
  assert.equal(e.env.DOCKER_CONFIG, c.dockerConfig, "not ~/.docker: its credential helper may be Docker Desktop's");
  assert.ok(e.env.PATH!.startsWith(`${path.dirname(c.limactl)}:`), "ggd's own copy of limactl first (colima finds it on the PATH)");
  const child = engineProcessEnv(e, {}, shell, "darwin");
  assert.equal(child.DOCKER_CONTEXT, undefined);
  assert.ok(!("DOCKER_CONTEXT" in child));
  assert.equal(child.DOCKER_HOST, `unix://${c.socket}`);
  assert.equal(child.COLIMA_HOME, c.home);
  // The state file's profile is what is used.
  assert.ok(resolveEngine({ kind: "colima", profile: "ggtest" }, { platform: "darwin", home, env: {} }).env.DOCKER_HOST!.endsWith("/vm/ggtest/docker.sock"));
  assert.equal(engineHome({ GLASSGAMES_ENGINE_HOME: "/tmp/e" }, home), "/tmp/e");
  assert.equal(engineHome({ GLASSGAMES_ENGINE_HOME: "relative" }, home), "/Users/x/.glassgames/engine");
  // Lima's sockets sit inside it: the default is short enough for a long login name, and a folder that is too deep is refused with the fix.
  assert.ok(longestSocket(colimaPaths(engineHome({}, "/Users/" + "x".repeat(20)), "glassgames").home, "glassgames").length < 104);
  assert.match(socketPathProblem(colimaPaths("/a/very/long/folder/".repeat(4) + "engine", "glassgames"), "glassgames")!, /GLASSGAMES_ENGINE_HOME/);
});

test("the person's own Docker keeps their environment; the context recorded when the host was made is pinned, so `docker context use` later doesn't move the studio", () => {
  const a = resolveEngine({ kind: "docker" }, { platform: "darwin", home: "/Users/x", env: {} });
  assert.deepEqual({ cli: a.cli, managed: a.managed, env: a.env }, { cli: "docker", managed: false, env: {} });
  const b = resolveEngine({ kind: "docker", context: "desktop-linux" }, { platform: "darwin", home: "/Users/x", env: {} });
  assert.deepEqual(b.env, { DOCKER_CONTEXT: "desktop-linux" });
  const child = engineProcessEnv(b, {}, { PATH: "/usr/bin", DOCKER_CONTEXT: "colima" }, "darwin");
  assert.equal(child.DOCKER_CONTEXT, "desktop-linux");
  assert.ok(child.PATH!.includes("/Applications/Docker.app/Contents/Resources/bin"), "Docker Desktop's CLI folder, as before");
});

test("makeRun runs the engine's docker by its absolute path with the engine's environment; docker that isn't installed yet says so", async () => {
  const dir = tmp();
  const e = resolveEngine({ kind: "colima", profile: "glassgames" }, { platform: "darwin", home: dir, env: { GLASSGAMES_ENGINE_HOME: dir } });
  const run = makeRun(() => e);
  const r = await run("docker", ["info"]);
  assert.equal(r.ok, false);
  assert.equal(r.missing, true);
  assert.match(r.err, /isn't installed yet/);
  // A fake docker that prints what it was given: the environment reaches it.
  fs.mkdirSync(path.dirname(e.cli), { recursive: true });
  fs.writeFileSync(e.cli, '#!/bin/sh\necho "host=$DOCKER_HOST ctx=${DOCKER_CONTEXT-unset} args=$*"\n', { mode: 0o755 });
  process.env.DOCKER_CONTEXT = "someone-elses";
  try {
    const out = await run("docker", ["ps", "-a"]);
    assert.ok(out.ok, out.err);
    assert.equal(out.out.trim(), `host=unix://${e.colima!.socket} ctx=unset args=ps -a`);
  } finally {
    delete process.env.DOCKER_CONTEXT;
  }
});

// ---------- what the VM must share ----------

test("the VM shares only the folders the container binds, wherever they are, and never the home folder", () => {
  const home = tmp();
  const outside = tmp();
  fs.mkdirSync(path.join(home, ".ssh"), { recursive: true });
  const inside = path.join(home, ".config", "glassgames", "host");
  fs.mkdirSync(inside, { recursive: true });
  const p = planMounts([{ path: path.join(inside, "hub.json") }, { path: path.join(home, ".local", "mirror"), dir: true }, { path: path.join(outside, "data", "bridge.token") }]);
  assert.deepEqual(p.refused, []);
  assert.deepEqual(p.mounts, [inside, path.join(home, ".local", "mirror"), path.join(outside, "data")].sort());
  assert.ok(!p.mounts.includes(home) && !p.mounts.some((m) => home.startsWith(m + path.sep) || m === path.join(home, ".ssh")), "not the home folder, so not ~/.ssh");
  // Nested folders collapse into the outer one; a file's folder, not the file, is shared.
  assert.deepEqual(planMounts([{ path: outside, dir: true }, { path: path.join(outside, "x", "hub.json") }]).mounts, [outside]);
  // The VM sees the real disk: a symlink to a folder elsewhere is that folder.
  const target = tmp();
  fs.symlinkSync(target, path.join(home, "link"));
  assert.deepEqual(planMounts([{ path: path.join(home, "link", "m"), dir: true }]).mounts, [path.join(target, "m")]);
});

test("a source too broad to share, a single file that would share a whole volume or the home folder, or not a plain absolute path, is refused with a reason", () => {
  for (const bad of ["/hub.json", "/Users/hub.json", "relative/hub.json", "/a:b/hub.json", "/a,b/hub.json", "/Volumes/Games/hub.json", "/Users/me/hub.json"]) {
    const p = planMounts([{ path: bad }], (x) => x);
    assert.equal(p.refused.length, 1, bad);
    assert.equal(p.mounts.length, 0, bad);
  }
  assert.match(planMounts([{ path: "/Volumes/Games/hub.json" }], (x) => x).refused[0].why, /whole|too broad .* one file/);
  assert.deepEqual(planMounts([{ path: "/Volumes/Games", dir: true }], (x) => x).mounts, ["/Volumes/Games"], "a folder the studio is told to use is shared as asked");
  assert.deepEqual(planMounts([{ path: "/Volumes/Games/studio/hub.json" }], (x) => x).mounts, ["/Volumes/Games/studio"]);
  const m = makeManager({ platform: "darwin", recorded: { hasHost: false } });
  assert.throws(() => m.mountsFor([{ path: "/hub.json" }]), /can't share/);
});

test("colima starts as a GlassGames profile with vz and the docker runtime, never activated, sharing only the folders given, read-only", () => {
  const args = colimaStartArgs("glassgames", ["/Volumes/G/m", "/Users/x/.config/glassgames/host"], { cpus: 2, memoryGiB: 4, diskGiB: 100 });
  assert.deepEqual(args.slice(0, 3), ["start", "--profile", "glassgames"]);
  for (const want of ["--vm-type vz", "--runtime docker", "--activate=false", "--ssh-config=false", "--mount /Volumes/G/m", "--mount /Users/x/.config/glassgames/host", "--cpus 2", "--memory 4", "--disk 100"]) assert.ok(args.join(" ").includes(want), want);
  assert.deepEqual(args.filter((a, i) => args[i - 1] === "--mount"), ["/Volumes/G/m", "/Users/x/.config/glassgames/host"], "no home folder among the mounts");
  assert.ok(!args.some((a) => a.includes(":w")), "every bind the studio makes is read-only, so the VM's shares are too");
  assert.ok(!args.includes("--activate"), "only the explicit =false");
  assert.deepEqual(resourcesFor(16, 64 * 2 ** 30), { cpus: 4, memoryGiB: 6, diskGiB: 100 });
  assert.deepEqual(resourcesFor(4, 8 * 2 ** 30), { cpus: 2, memoryGiB: 4, diskGiB: 100 });
});

test("the container's run arguments are the same on every engine and every bind is read-only: the engine is chosen by the environment, not by the arguments", () => {
  const s: RunSettings = { image: "glassgames:0.1.0", platform: "darwin", hostname: "glassgames", tags: [], port: 8791, mirrorRoot: "/m/hub-mirror", mirrorNames: ["g"], hubJson: "/h/hub.json", tokenFile: "/d/bridge.token", authKeyFile: "/h/ts-authkey" };
  const args = runArgs(s);
  assert.ok(args.join(" ").includes("--add-host host.docker.internal:host-gateway"), "Colima resolves it to the Mac, as Docker Desktop does");
  assert.ok(args.join(" ").includes("--cap-add NET_ADMIN") && args.join(" ").includes("--device /dev/net/tun"));
  const binds = args.filter((a, i) => args[i - 1] === "-v" && a.startsWith("/"));
  assert.equal(binds.length, 4);
  assert.ok(binds.every((b) => b.endsWith(":ro")));
  // The folders the VM must share are exactly the binds' sources.
  assert.deepEqual(bindSources(s).map((b) => b.path), ["/m/hub-mirror", "/h/hub.json", "/d/bridge.token", "/h/ts-authkey"]);
});

// ---------- starting the engine ----------

/** Stand-ins for src/tools.ts: nothing is installed until ensure runs once per tool. */
function fakeTools(counter?: { n: number }) {
  const have = new Set<string>();
  return { installed: (n: string) => have.has(n), ensure: async (n: string) => (counter && counter.n++, have.add(n), { path: n }) };
}
const VZ_OUT = ok("[Key] com.apple.security.virtualization");

/** A manager over a fake colima: records every command, with the VM's state in `vm`. */
function makeManager(o: { platform?: NodeJS.Platform; home?: string; recorded: { record?: EngineRecord; hasHost: boolean }; vm?: { running: boolean; mounts: string[]; docker: boolean }; calls?: string[][]; installed?: { n: number }; visibleOnlyMounted?: boolean }): EngineManager {
  const home = o.home ?? tmp();
  const vm = o.vm ?? { running: false, mounts: [], docker: false };
  const calls = o.calls ?? [];
  const env = { GLASSGAMES_ENGINE_HOME: path.join(home, "eng") };
  let mgr!: EngineManager;
  const run: Run = async (cmd, args) => {
    calls.push([path.basename(cmd), ...args]);
    const tool = path.basename(cmd);
    if (tool === "codesign") return VZ_OUT;
    if (tool === "colima") {
      if (args[0] === "status") return vm.running ? ok() : bad("not running");
      if (args[0] === "stop") return ((vm.running = false), (vm.docker = false), ok());
      if (args[0] === "delete") return ((vm.running = false), ok());
      if (args[0] === "start") {
        vm.running = vm.docker = true;
        vm.mounts = args.flatMap((a, i) => (args[i - 1] === "--mount" ? [a] : []));
        return ok();
      }
      if (args[0] === "ssh") {
        const p = args.at(-1)!;
        return vm.mounts.some((m) => p === m || p.startsWith(`${m}/`)) ? ok() : bad("");
      }
    }
    if (tool === "docker" || cmd === "docker") return args[0] === "info" ? (vm.docker ? ok("28") : bad("Cannot connect")) : ok();
    return ok();
  };
  mgr = makeEngineManager({
    platform: o.platform ?? "darwin", home, env, run, recorded: () => o.recorded, arch: "arm64", noSocketCheck: true, sleep: async () => undefined, waitMs: 10, pollMs: 1,
    resources: { cpus: 2, memoryGiB: 4, diskGiB: 100 },
    ...fakeTools(o.installed),
  });
  return mgr;
}

test("starting the managed engine fetches its programs once, starts the profile with --activate=false and the outside folder, and leaves the docker context alone", async () => {
  const home = tmp();
  const outside = tmp();
  const calls: string[][] = [];
  const installed = { n: 0 };
  const m = makeManager({ home, calls, installed, recorded: { hasHost: false } });
  m.choose(undefined);
  const out: string[] = [];
  const sources = [{ path: path.join(home, ".config", "glassgames", "host", "hub.json") }, { path: path.join(outside, "bridge.token") }, { path: path.join(outside, "mirror"), dir: true }];
  await m.start(sources, (l) => out.push(l));
  assert.equal(installed.n, 3, "colima, Lima and docker, once each");
  const start = calls.find((c) => c[0] === "colima" && c[1] === "start")!;
  assert.ok(start.includes("--activate=false") && start.includes("--profile") && start.includes("glassgames"));
  assert.deepEqual(start.flatMap((a, i) => (start[i - 1] === "--mount" ? [a] : [])), [path.join(home, ".config", "glassgames", "host"), outside].sort(), "the folders the container binds, not the home folder");
  assert.match(out.join("\n"), /first start fetches a Linux image/);
  // No call anywhere reads or changes the docker context, or touches another profile.
  assert.ok(!calls.some((c) => c.includes("context") || c.includes("use") || c.includes("default")), JSON.stringify(calls));
  assert.ok(calls.filter((c) => c[0] === "colima").every((c) => c[0] !== "colima" || !c.includes("--profile") || c[c.indexOf("--profile") + 1] === "glassgames"));
  // Running and sharing everything: a second start does nothing but ask.
  const n = calls.filter((c) => c[1] === "start").length;
  await m.start(sources, () => undefined);
  assert.equal(calls.filter((c) => c[1] === "start").length, n);
  assert.equal(installed.n, 3, "the programs are fetched once");
});

test("a folder the running VM doesn't share restarts it with the folder, and one it still can't see stops the studio from starting, never an empty folder", async () => {
  const home = tmp();
  const outside = tmp();
  const calls: string[][] = [];
  const vm = { running: true, mounts: [home], docker: true };
  const m = makeManager({ home, calls, vm, recorded: { record: { kind: "colima", profile: "glassgames" }, hasHost: true } });
  m.choose(undefined);
  // Tools exist already (a previous install).
  await m.start([], () => undefined);
  const out: string[] = [];
  await m.start([{ path: path.join(outside, "hub.json") }], (l) => out.push(l));
  assert.match(out.join("\n"), /restarting it/);
  assert.ok(calls.some((c) => c[0] === "colima" && c[1] === "stop"));
  assert.deepEqual(vm.mounts, [outside], "restarted with exactly the folders asked for");
  assert.deepEqual(await m.missingInside([path.join(outside, "hub.json")]), []);
  assert.deepEqual(await m.missingInside(["/nowhere/hub.json"]), ["/nowhere/hub.json"]);

  // A VM that comes up without the folder it was asked for: refused.
  const stripped = makeManagerWithStartDroppingMounts(home);
  await assert.rejects(stripped.start([{ path: path.join(outside, "hub.json") }], () => undefined), /started without .*empty/);
});

function makeManagerWithStartDroppingMounts(home: string): EngineManager {
  const env = { GLASSGAMES_ENGINE_HOME: path.join(home, "eng2") };
  const run: Run = async (cmd, args) => {
    const tool = path.basename(cmd);
    if (tool === "codesign") return VZ_OUT;
    if (tool === "colima" && args[0] === "status") return bad();
    if (tool === "colima" && args[0] === "ssh") return bad();
    return ok("28");
  };
  return makeEngineManager({
    platform: "darwin", home, env, run, recorded: () => ({ hasHost: false }), arch: "arm64", noSocketCheck: true, sleep: async () => undefined, waitMs: 10, pollMs: 1, resources: { cpus: 2, memoryGiB: 4, diskGiB: 100 },
    ...fakeTools(),
  });
}

test("a docker engine is only checked, never started or installed, by the manager", async () => {
  const calls: string[][] = [];
  const m = makeManager({ platform: "linux", calls, recorded: { hasHost: true } });
  assert.equal(m.engine().kind, "docker");
  await m.start([{ path: "/x/hub.json" }], () => undefined);
  assert.deepEqual(calls, []);
  assert.deepEqual(await m.missingInside(["/x"]), [], "it shares the whole disk as far as ggd can tell");
});

// ---------- the supervisor and `ggd host up` on the engine ----------

const SETTINGS: RunSettings = { image: "glassgames:0.1.0", platform: "darwin", hostname: "glassgames", tags: [], port: 8791, mirrorRoot: "/m/hub-mirror", mirrorNames: ["g"], hubJson: "/h/hub.json", tokenFile: "/d/bridge.token" };

test("after a restart the supervisor starts the managed engine itself, then the container comes back on the next tick", async () => {
  const home = tmp();
  const vm = { running: false, mounts: [] as string[], docker: false };
  const calls: string[][] = [];
  const m = makeManager({ home, vm, calls, recorded: { record: { kind: "colima", profile: "glassgames" }, hasHost: true } });
  const logs: string[] = [];
  let containerUp = false;
  // The supervisor's Run: docker answers only while the VM runs; the container is gone with the VM's restart.
  const run: Run = async (cmd, args) => {
    calls.push([path.basename(cmd), ...args]);
    if (cmd === "docker") {
      if (!vm.docker) return bad("Cannot connect");
      if (args[0] === "info") return ok("28");
      if (args[0] === "inspect" && args[1] === "--type" && args[2] === "container") return containerUp ? ok(JSON.stringify([{ State: { Status: "running" }, Config: { Labels: {} }, Image: "i" }])) : bad("none");
      if (args[0] === "start") return ((containerUp = true), ok());
      return ok();
    }
    return ok();
  };
  const mine = { ...SETTINGS, mirrorRoot: path.join(home, "hub-mirror"), hubJson: path.join(home, "hub.json"), tokenFile: path.join(home, "bridge.token") };
  const state: HostState = { enabled: true, people: {}, run: mine, engine: { kind: "colima", profile: "glassgames" } };
  const memo = {};
  const base = { run, engine: m, state: () => state, log: (l: string) => logs.push(l), memo };
  const r = await tick(base);
  assert.equal(r, "engine started");
  assert.ok(calls.some((c) => c[0] === "colima" && c[1] === "start" && c.includes("--activate=false")));
  assert.deepEqual(logs.filter((l) => /engine started|isn't running/.test(l)), ["host: the engine isn't running: starting it", "host: engine started"]);
  assert.equal(await tick({ ...base, kind: (p) => (p.endsWith("hub-mirror") ? "dir" : "file") }), "made again", "Docker answers now: the missing container is made again, on folders the VM shares");
});

test("a docker-engine host's supervisor still only waits for Docker: it never starts Docker Desktop or a VM", async () => {
  const calls: string[][] = [];
  const m = makeManager({ platform: "darwin", calls, recorded: { hasHost: true } });
  const logs: string[] = [];
  const run: Run = async (cmd, args) => (calls.push([cmd, ...args]), bad("Cannot connect"));
  const state: HostState = { enabled: true, people: {}, run: SETTINGS };
  assert.equal(await tick({ run, engine: m, state: () => state, log: (l) => logs.push(l) }), "docker isn't reachable: waiting");
  assert.ok(calls.every((c) => c[0] === "docker"));
});

test("the supervisor won't make the container on a folder the VM can't see", async () => {
  const m = makeManager({ platform: "darwin", recorded: { record: { kind: "colima", profile: "glassgames" }, hasHost: true }, vm: { running: true, mounts: [], docker: true } });
  const run: Run = async (cmd, args) => {
    if (cmd === "docker" && args[0] === "info") return ok("28");
    if (cmd === "docker" && args[0] === "inspect" && args[1] === "--type" && args[2] === "container") return bad("none");
    if (cmd === "docker" && args[0] === "image") return ok();
    if (cmd === "docker" && args[0] === "run") assert.fail("must not run");
    return ok();
  };
  const state: HostState = { enabled: true, people: {}, run: SETTINGS, engine: { kind: "colima", profile: "glassgames" } };
  const r = await tick({ run, engine: m, state: () => state, log: () => undefined, kind: (p) => (p.endsWith("hub-mirror") ? "dir" : "file") });
  assert.match(r!, /can't make it: the engine can't see .*hub-mirror/);
});

function hostSetup(platform: "darwin" | "linux" | "win32", env: NodeJS.ProcessEnv = {}, o: { blind?: boolean; failStart?: boolean; onStart?: () => void } = {}) {
  const home = tmp();
  const data = path.join(home, "data");
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, "bridge.token"), "x".repeat(43), { mode: 0o600 });
  const configFile = path.join(home, "hub.json");
  fs.writeFileSync(configFile, JSON.stringify({ people: { "owner@github": "owner" }, sources: [{ id: "g", repo: path.join(home, "g"), command: ["x"] }], project: { refs: ["repo:g"], phases: [] }, github: "o/g", dataDir: data }));
  const calls: string[][] = [];
  const vm = { running: false, mounts: [] as string[], docker: false };
  const full = { XDG_CONFIG_HOME: path.join(home, "cfg"), ...env };
  const dir = hostDir(full, home);
  const tailscale = JSON.stringify({ BackendState: "Running", Self: { Online: true, DNSName: "glassgames.t.ts.net." } });
  const holder: { m?: EngineManager } = {};
  let made = "";
  const run: Run = async (cmd, args) => {
    calls.push([path.basename(cmd), ...args]);
    if (cmd === "/usr/bin/codesign") return VZ_OUT;
    if (cmd === "docker") {
      if (args[0] === "info") return vm.docker || platform !== "darwin" || holder.m?.engine().kind === "docker" ? ok("28") : bad("Cannot connect");
      if (args[0] === "context") return ok("desktop-linux\n");
      if (args[0] === "run") return ((made = JSON.stringify([{ State: { Status: "running" }, Config: { Image: "glassgames:0.1.0", Labels: { "dev.glassgames.run": args[args.indexOf("--label") + 1].split("=")[1], "dev.glassgames.context": "h" } }, Image: "sha256:img" }])), ok("abc"));
      if (args[0] === "inspect") return args[1] === "--type" ? (made ? ok(made) : bad("none")) : ok("sha256:img");
      if (args[0] === "image") return ok("sha256:img\n");
      if (args[0] === "exec") return ok(tailscale);
      return ok();
    }
    const tool = path.basename(cmd);
    if (tool === "colima") {
      if (args[0] === "status") return vm.running ? ok() : bad();
      if (args[0] === "start" && o.onStart) o.onStart();
      if (args[0] === "start" && o.failStart) return bad("exit status 1");
      if (args[0] === "start") return ((vm.running = vm.docker = true), (vm.mounts = args.flatMap((a, i) => (args[i - 1] === "--mount" ? [a] : []))), ok());
      if (args[0] === "ssh") return !o.blind && vm.mounts.some((m) => args.at(-1)!.startsWith(m)) ? ok() : bad();
    }
    return ok();
  };
  const time = { t: Date.parse("2026-12-10T12:00:00Z") };
  holder.m = makeEngineManager({
    exists: () => true, platform, home, env: { GLASSGAMES_ENGINE_HOME: path.join(home, "eng"), ...full }, run, recorded: () => recordedEngine(dir), arch: "arm64", noSocketCheck: true, sleep: async () => undefined, waitMs: 10, pollMs: 1, resources: { cpus: 2, memoryGiB: 4, diskGiB: 100 },
    ...fakeTools(),
  });
  const out: string[] = [];
  const deps: HostDeps = {
    run, engine: holder.m, fetch: async () => { throw new Error("no network"); }, out: (l) => out.push(l), platform, home, env: full, now: () => time.t, sleep: async (ms) => void (time.t += ms),
    tty: false, ask: async () => "", uid: 501, packaged: false, version: "0.1.0", context: { dir: () => "/src", hash: () => "h" }, mirrorRoot: path.join(home, "hub-mirror"),
    service: { ensure: async () => "installed", probe: async () => ({ loaded: "running", running: true, answers: true, where: "127.0.0.1:8791", logs: "log" }) },
    wait: { docker: 1000, service: 1000, login: 1000, poll: 100 },
  };
  return { home, dir, configFile, deps, calls, vm, out };
}

test("host up on a new Mac host starts GlassGames' own engine, records it, and never touches the docker context", async () => {
  const t = hostSetup("darwin");
  assert.equal(await hostCommand(["up"], { config: t.configFile }, t.deps), 0, t.out.join("\n"));
  assert.ok(t.calls.some((c) => c[0] === "colima" && c[1] === "start"));
  const kept = readState(t.dir).engine!;
  assert.deepEqual({ kind: kept.kind, profile: kept.profile, engineHome: kept.engineHome }, { kind: "colima", profile: "glassgames", engineHome: path.join(t.home, "eng") }, "the engine's folder is recorded, so the service finds the same VM");
  assert.deepEqual(kept.mounts, [path.join(t.dir), path.join(t.home, "data"), path.join(t.home, "hub-mirror")].sort());
  assert.ok(!t.calls.some((c) => c[0] === "docker" && c[1] === "context"), "no docker context call at all");
  assert.ok(t.calls.some((c) => c[0] === "docker" && c[1] === "run"));
  assert.match(t.out.join("\n"), /Colima, GlassGames' own/);
  const status = await hostCommand(["status", "--json"], { config: t.configFile, json: true }, t.deps);
  assert.equal(status, 0);
  assert.match(t.out.join("\n"), /"engine": "Colima/);
});

test("host up on a new Windows host chooses its own Podman and records the machine (the engine answers: no WSL step, no prompt); --engine docker keeps Docker Desktop", async () => {
  const t = hostSetup("win32");
  assert.equal(await hostCommand(["up"], { config: t.configFile }, t.deps), 0, t.out.join("\n"));
  assert.deepEqual(readState(t.dir).engine, { kind: "podman", machine: "glassgames", engineHome: path.join(t.home, "eng") }, "the engine's folders are recorded with it, like Colima's");
  assert.match(t.out.join("\n"), /Podman, GlassGames' own/);
  assert.ok(t.calls.some((c) => c[0] === "docker" && c[1] === "run"));
  assert.ok(!t.calls.some((c) => c[0] === "docker" && c[1] === "context"), "no docker context call");
  const d = hostSetup("win32");
  assert.equal(await hostCommand(["up"], { config: d.configFile, engine: "docker" }, d.deps), 0, d.out.join("\n"));
  assert.equal(readState(d.dir).engine?.kind, "docker");
});

test("host up for a folder outside the home folder shares it with the VM (a config home outside $HOME)", async () => {
  const outside = tmp();
  const t = hostSetup("darwin", { XDG_CONFIG_HOME: path.join(outside, "cfg") });
  assert.equal(await hostCommand(["up"], { config: t.configFile }, t.deps), 0, t.out.join("\n"));
  const start = t.calls.find((c) => c[0] === "colima" && c[1] === "start")!;
  assert.ok(start.includes(path.join(outside, "cfg", "glassgames", "host")), start.join(" "));
  assert.ok(readState(t.dir).engine?.mounts?.includes(path.join(outside, "cfg", "glassgames", "host")));
});

test("host up refuses to start the studio when the engine can't see its config (never on an empty folder)", async () => {
  // The VM comes up but shares nothing.
  const t = hostSetup("darwin", {}, { blind: true });
  await assert.rejects(hostCommand(["up"], { config: t.configFile }, t.deps), /started without|can't see/);
  assert.ok(!t.calls.some((c) => c[0] === "docker" && c[1] === "run"));
});

test("a host made under Docker Desktop (0.2.x: settings, no engine) keeps running there: up records docker and its context, starts no VM, and --engine colima is refused", async () => {
  const t = hostSetup("darwin");
  writeState(t.dir, { enabled: true, people: {}, run: { ...SETTINGS, hubJson: path.join(t.dir, "hub.json"), tokenFile: path.join(t.home, "data", "bridge.token"), mirrorRoot: t.deps.mirrorRoot } });
  assert.equal(await hostCommand(["up"], { config: t.configFile }, t.deps), 0, t.out.join("\n"));
  assert.deepEqual(readState(t.dir).engine, { kind: "docker", context: "desktop-linux" });
  assert.ok(!t.calls.some((c) => c[0] === "colima"), "no VM");
  assert.ok(t.calls.some((c) => c[0] === "docker" && c[1] === "context" && c[2] === "show"), "reads the context once, to pin it");
  assert.ok(!t.calls.some((c) => c[0] === "docker" && c[1] === "context" && c[2] === "use"));
  await assert.rejects(hostCommand(["up"], { config: t.configFile, engine: "colima" }, t.deps), /where its data and its Tailscale sign-in are/);
  // The pinned context is what its docker calls use from now on.
  assert.equal(t.deps.engine!.engine().env.DOCKER_CONTEXT, "desktop-linux");
});

test("--engine docker on a new Mac host chooses Docker Desktop or OrbStack: no VM, and its context is recorded", async () => {
  const t = hostSetup("darwin");
  assert.equal(await hostCommand(["up"], { config: t.configFile, engine: "docker" }, t.deps), 0, t.out.join("\n"));
  assert.ok(!t.calls.some((c) => c[0] === "colima"));
  assert.equal(readState(t.dir).engine?.kind, "docker");
  await assert.rejects(hostCommand(["up"], { config: t.configFile, engine: "kubernetes" }, t.deps), /--engine kubernetes/);
});

// ---------- the programs (src/tools.ts) ----------

test("the pinned table: every tool has a license file that ships, and every asset an https URL naming its version, a SHA-256, and a program inside it", () => {
  for (const spec of Object.values(TOOLS)) {
    assert.ok(spec.license && spec.homepage.startsWith("https://"), spec.name);
    assert.ok(spec.licenseFiles.length > 0, `${spec.name} ships its license text`);
    for (const f of spec.licenseFiles) {
      assert.ok(fs.existsSync(path.join(import.meta.dirname, "..", "assets", "licenses", f)), `${f} exists`);
      assert.ok((LICENSE_FILES as readonly string[]).includes(f), `${f} is embedded in a packaged ggd (src/self.ts)`);
    }
    for (const [key, a] of Object.entries(spec.assets)) {
      assert.match(a!.sha256, /^[0-9a-f]{64}$/, `${spec.name} ${key}`);
      assert.ok(a!.url.startsWith("https://") && a!.url.includes(spec.version), `${spec.name} ${key}: the URL names the version`);
      assert.ok(a!.exe && !path.isAbsolute(a!.exe) && !a!.exe.includes(".."));
    }
  }
  assert.deepEqual([...LICENSE_ASSETS].sort(), [...LICENSE_FILES].sort());
  for (const n of ["colima", "lima", "docker"]) for (const k of ["darwin-arm64", "darwin-x64"] as const) assert.ok(TOOLS[n].assets[k], `${n} ${k}`);
  assert.throws(() => assetFor(TOOLS.colima, { platform: "linux", arch: "arm64" }), /no pinned build for linux arm64/);
});

function fakeSpec(files: Record<string, Buffer>, over: Partial<ToolSpec["assets"]> = {}) {
  const body = files["https://example.test/tool.tgz"];
  const bin = Buffer.from("raw-tool");
  const spec: ToolSpec = {
    name: "demo", version: "1.2.3", license: "MIT", licenseFiles: ["colima-LICENSE.txt"], homepage: "https://example.test",
    assets: { "darwin-arm64": { url: "https://example.test/tool.tgz", sha256: sha256(body), format: "tar.gz", exe: "bin/demo" }, "win32-x64": { url: "https://example.test/demo.exe", sha256: sha256(bin), format: "binary", exe: "demo.exe" }, ...over },
  };
  return { spec, table: { demo: spec }, bin };
}

test("ensureTool fetches, checks the pinned hash, unpacks beside upstream's layout, writes the marker last, and a second call fetches nothing", async () => {
  const root = tmp();
  const archive = Buffer.from("archive-bytes");
  const { table, bin } = fakeSpec({ "https://example.test/tool.tgz": archive });
  const log: string[] = [];
  let downloads = 0;
  const deps = {
    root, table,
    download: async (url: string) => (downloads++, url.endsWith("demo.exe") ? bin : archive),
    unpack: async (_file: string, format: string, into: string) => {
      log.push(`unpack ${format}`);
      fs.mkdirSync(path.join(into, "bin"), { recursive: true });
      fs.writeFileSync(path.join(into, "bin", "demo"), "program");
    },
    out: (l: string) => log.push(l),
  };
  const t = await ensureTool("demo", { ...deps, target: { platform: "darwin", arch: "arm64" } });
  assert.equal(t.path, path.join(root, "demo", "1.2.3", "bin", "demo"));
  assert.equal(fs.readFileSync(t.path, "utf8"), "program");
  assert.ok(fs.statSync(t.path).mode & 0o100, "executable");
  assert.ok(fs.existsSync(path.join(t.dir, "LICENSES", "colima-LICENSE.txt")));
  assert.equal(fs.readFileSync(path.join(t.dir, ".verified"), "utf8").trim(), sha256(archive));
  assert.deepEqual(log.filter((l) => l.startsWith("unpack")), ["unpack tar.gz"]);
  assert.ok(!fs.readdirSync(path.join(root, "demo")).some((f) => f.includes("staging")), "no staging folder is left");
  // The same table, installed: nothing is fetched again.
  await ensureTool("demo", { ...deps, target: { platform: "darwin", arch: "arm64" } });
  assert.equal(downloads, 1);
  // A bare binary (Windows' exe, colima) is written and made executable without unpacking.
  const w = await ensureTool("demo", { ...deps, target: { platform: "win32", arch: "x64" } });
  assert.equal(fs.readFileSync(w.path, "utf8"), "raw-tool");
  assert.equal(w.path, path.join(root, "demo", "1.2.3", "demo.exe"));
});

test("ensureTool refuses a download whose SHA-256 isn't the pin, installs nothing and leaves nothing behind; a pin naming a missing program is refused", async () => {
  const root = tmp();
  const { table } = fakeSpec({ "https://example.test/tool.tgz": Buffer.from("the real one") });
  let unpacked = false;
  await assert.rejects(
    ensureTool("demo", { root, table, target: { platform: "darwin", arch: "arm64" }, download: async () => Buffer.from("swapped"), unpack: async () => void (unpacked = true) }),
    /has the SHA-256 .*, not the pinned [0-9a-f]{64}: nothing was installed/,
  );
  assert.equal(unpacked, false, "never unpacked");
  assert.deepEqual(fs.existsSync(path.join(root, "demo")) ? fs.readdirSync(path.join(root, "demo")) : [], []);
  await assert.rejects(ensureTool("nope", { root, table }), /no pinned tool named nope/);
  await assert.rejects(ensureTool("demo", { root, table, target: { platform: "linux", arch: "arm64" } }), /no pinned build for linux arm64/);
  // The archive is right but the program isn't in it.
  await assert.rejects(ensureTool("demo", { root, table, target: { platform: "darwin", arch: "arm64" }, download: async () => Buffer.from("the real one"), unpack: async () => undefined }), /bin\/demo isn't in the download/);
  assert.deepEqual(fs.readdirSync(path.join(root, "demo")), [], "and nothing is left half-installed");
  assert.equal(installed("colima", { root, target: { platform: "darwin", arch: "arm64" } }), undefined);
});

test("installed() trusts only a marker that names the pinned hash and a program that is there; plannedPath names the place before the install", () => {
  const root = tmp();
  const target = { platform: "darwin" as const, arch: "arm64" };
  const want = plannedPath("lima", { root, target });
  assert.equal(want, path.join(root, "lima", "2.2.1", "bin", "limactl"));
  assert.equal(toolPath("lima", { root, target }), undefined);
  fs.mkdirSync(path.dirname(want), { recursive: true });
  fs.writeFileSync(want, "x");
  assert.equal(toolPath("lima", { root, target }), undefined, "no marker: not installed");
  fs.writeFileSync(path.join(root, "lima", "2.2.1", ".verified"), "0".repeat(64));
  assert.equal(toolPath("lima", { root, target }), undefined, "a marker for another hash: not installed");
  fs.writeFileSync(path.join(root, "lima", "2.2.1", ".verified"), `${assetFor(TOOLS.lima, target).sha256}\n`);
  assert.equal(toolPath("lima", { root, target }), want);
  assert.equal(toolsRoot({ GLASSGAMES_TOOLS_HOME: "/x/t" }, "/Users/u"), "/x/t");
  assert.equal(toolsRoot({}, "/Users/u"), "/Users/u/.glassgames/tools");
});

test("limactl without the virtualization entitlement is signed ad hoc with it; one that has it is left as released", async () => {
  const { ensureVirtualization } = await import("../src/engine_manage.ts");
  const dir = tmp();
  const limactl = path.join(dir, "limactl");
  fs.writeFileSync(limactl, "x");
  const seen: string[][] = [];
  const have: Run = async (_c, args) => (seen.push(args), { ok: true, out: "", err: "[Key] com.apple.security.virtualization" });
  await ensureVirtualization(have, limactl, () => undefined);
  assert.equal(seen.length, 1, "only looked");
  const signed: string[][] = [];
  const lacks: Run = async (_c, args) => (args[0] === "--force" ? (signed.push(args), ok()) : ok("nothing"));
  await ensureVirtualization(lacks, limactl, () => undefined);
  assert.deepEqual(signed[0].slice(0, 4), ["--force", "--sign", "-", "--entitlements"]);
  assert.ok(!fs.existsSync(`${limactl}.entitlements`), "the plist is removed");
});

// ---------- review fixes ----------

import { spawnSync } from "node:child_process";
import http from "node:http";
import { withLock } from "../src/lock.ts";
import { bridgePort, parsePort, stateUnreadable } from "../src/host_state.ts";
import { definition } from "../src/bridge_service.ts";
import { routeDocker } from "../src/setup.ts";
import { makeDownload } from "../src/tools.ts";
import { nativeArch } from "../src/engine_manage.ts";
import { runProcess } from "../src/host_run.ts";

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test("1: the engine lock keeps two ggd processes from starting or stopping the VM at once (a two-process repro), and takes over from a holder that died", async () => {
  const dir = tmp();
  const lock = path.join(dir, "engine.lock");
  const log = path.join(dir, "log.txt");
  const script = path.join(dir, "worker.ts");
  fs.writeFileSync(script, `import fs from "node:fs";\nimport { withLock } from ${JSON.stringify(path.join(import.meta.dirname, "..", "src", "lock.ts"))};\nconst [lock, log, name] = process.argv.slice(2);\nawait withLock(lock, async () => {\n  fs.appendFileSync(log, name + " in\\n");\n  await new Promise((r) => setTimeout(r, 400));\n  fs.appendFileSync(log, name + " out\\n");\n}, { waitMs: 20000 });\n`);
  const run = (name: string) => new Promise<void>((resolve) => import("node:child_process").then(({ spawn }) => spawn(process.execPath, [script, lock, log, name], { stdio: "inherit" }).on("exit", () => resolve())));
  await Promise.all([run("a"), run("b"), run("c")]);
  const lines = fs.readFileSync(log, "utf8").trim().split("\n");
  assert.equal(lines.length, 6);
  for (let i = 0; i < lines.length; i += 2) assert.equal(lines[i].split(" ")[0], lines[i + 1].split(" ")[0], `no overlap: ${lines.join(", ")}`);
  assert.ok(!fs.existsSync(lock), "released");
  // A lock whose holder died is taken over, not waited on for ever; one held by a live process is waited for, then refused with its pid.
  fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock, "pid"), "999999");
  assert.equal(await withLock(lock, () => "took over", { alive: () => false, waitMs: 1000 }), "took over");
  fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock, "pid"), "4242");
  const told: (number | undefined)[] = [];
  await assert.rejects(withLock(lock, () => "no", { alive: () => true, waitMs: 30, sleep: async () => void (await new Promise((r) => setTimeout(r, 20))), onWait: (p) => told.push(p) }), /held by another ggd \(process 4242\)/);
  assert.deepEqual(told, [4242]);
});

test("1: manager.start holds the engine lock: a second start waits for the first to finish before it looks at the VM", async () => {
  const home = tmp();
  const events: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const vm = { running: false, docker: false };
  const mk = (name: string, first: boolean) => {
    const run: Run = async (cmd, args) => {
      const tool = path.basename(cmd);
      if (tool === "codesign") return VZ_OUT;
      if (tool === "colima" && args[0] === "status") return (events.push(`${name} status`), vm.running ? ok() : bad());
      if (tool === "colima" && args[0] === "start") {
        events.push(`${name} start`);
        if (first) await gate;
        vm.running = vm.docker = true;
        events.push(`${name} started`);
        return ok();
      }
      if (cmd === "docker" && args[0] === "info") return vm.docker ? ok("28") : bad();
      return ok();
    };
    return makeEngineManager({ platform: "darwin", home, env: {}, run, recorded: () => ({ record: { kind: "colima", profile: "glassgames", engineHome: path.join(home, "e") }, hasHost: true }), arch: "arm64", noSocketCheck: true, sleep: async () => undefined, waitMs: 10, pollMs: 1, resources: { cpus: 2, memoryGiB: 4, diskGiB: 100 }, installed: () => true, osRelease: () => "25.0.0", lock: { sleep: async () => void (await new Promise((r) => setTimeout(r, 5))) } });
  };
  const a = mk("a", true);
  const b = mk("b", false);
  const src = [{ path: path.join(home, ".config", "glassgames", "host", "hub.json") }];
  const pa = a.start(src, () => undefined);
  await new Promise((r) => setTimeout(r, 50));
  const pb = b.start(src, () => undefined);
  await new Promise((r) => setTimeout(r, 80));
  assert.ok(!events.includes("b status"), `b waits: ${events.join(", ")}`);
  release();
  await Promise.all([pa, pb]);
  assert.deepEqual(events.filter((e) => /start/.test(e)), ["a start", "a started"], "the second start finds it running and starts nothing");
});

test("1: up switches the supervisor off before it touches the engine, and puts it back when the engine fails", async () => {
  const seen: (boolean | undefined)[] = [];
  const t = hostSetup("darwin", {}, { onStart: () => seen.push(readState(t.dir).enabled) });
  const run = { image: "glassgames:0.2.8", platform: "darwin" as const, hostname: "glassgames", tags: [], port: 8791, mirrorRoot: t.deps.mirrorRoot, mirrorNames: ["g"], hubJson: path.join(t.dir, "hub.json"), tokenFile: path.join(t.home, "data", "bridge.token") };
  writeState(t.dir, { enabled: true, people: {}, run, engine: { kind: "colima", profile: "glassgames" } });
  assert.equal(await hostCommand(["up"], { config: t.configFile }, t.deps), 0, t.out.join("\n"));
  assert.deepEqual(seen, [false], "the supervisor was off when the VM was started");
  assert.equal(readState(t.dir).enabled, true, "and on again after");
  // A failed engine start leaves a studio that was up looked after.
  const f = hostSetup("darwin", {}, { failStart: true });
  writeState(f.dir, { enabled: true, people: {}, run: { ...run, mirrorRoot: f.deps.mirrorRoot, hubJson: path.join(f.dir, "hub.json"), tokenFile: path.join(f.home, "data", "bridge.token") }, engine: { kind: "colima", profile: "glassgames" } });
  await assert.rejects(hostCommand(["up"], { config: f.configFile }, f.deps), /didn't start/);
  assert.equal(readState(f.dir).enabled, true, "restored");
});

test("2: a program past its deadline is ended with everything it started, with and without inherited output", async () => {
  const dir = tmp();
  for (const inherit of [false, true]) {
    const pidFile = path.join(dir, `child-${inherit}.pid`);
    const t0 = Date.now();
    const r = await runProcess("sh", ["-c", `sleep 30 & echo $! > ${pidFile}; wait`], {}, { timeoutMs: 300, inherit }, 200);
    assert.equal(r.ok, false);
    assert.equal(r.timedOut, true);
    assert.match(r.err, /timed out after 0 seconds and was ended|timed out after/);
    assert.ok(Date.now() - t0 < 5000, "returned soon after the deadline, not after the child");
    const child = Number(fs.readFileSync(pidFile, "utf8"));
    await new Promise((r2) => setTimeout(r2, 100));
    assert.equal(alive(child), false, `the grandchild (${child}) is gone (inherit=${inherit})`);
  }
  // A program that finishes in time is untouched; a missing one says so.
  assert.deepEqual((await runProcess("sh", ["-c", "echo hi"], {}, { timeoutMs: 5000 })).out, "hi\n");
  assert.equal((await runProcess("/nonexistent/prog", [], {}, {})).missing, true);
});

test("2: colima start is run with a deadline (15 minutes), inherited, and a hung start is an error rather than a held busy flag", async () => {
  const seen: { args: string[]; timeoutMs?: number; inherit?: boolean }[] = [];
  const home = tmp();
  const run: Run = async (cmd, args, o) => {
    const tool = path.basename(cmd);
    if (tool === "codesign") return VZ_OUT;
    if (tool === "colima" && args[0] === "start") return (seen.push({ args, ...(o?.timeoutMs !== undefined ? { timeoutMs: o.timeoutMs } : {}), ...(o?.inherit ? { inherit: true } : {}) }), { ok: false, out: "", err: "timed out after 900 seconds and was ended", timedOut: true });
    return tool === "colima" ? bad() : bad();
  };
  const m = makeEngineManager({ platform: "darwin", home, env: {}, run, recorded: () => ({ record: { kind: "colima", profile: "glassgames", engineHome: path.join(home, "e") }, hasHost: true }), arch: "arm64", noSocketCheck: true, installed: () => true, osRelease: () => "25.0.0" });
  await assert.rejects(m.start([{ path: path.join(home, ".config", "glassgames", "host", "hub.json") }], () => undefined), /didn't start .*timed out/);
  assert.equal(seen[0].timeoutMs, 15 * 60_000);
  assert.equal(seen[0].inherit, true);
});

test("3: ensureTool never deletes an install another process finished while it downloaded, installs once under the lock, and sweeps staging folders of dead processes", async () => {
  const root = tmp();
  const bytes = Buffer.from("#!/bin/sh\necho hi\n");
  const table: Record<string, ToolSpec> = { t: { name: "t", version: "1", license: "MIT", licenseFiles: [], homepage: "https://x.test", assets: { "darwin-arm64": { url: "https://x.test/t", sha256: sha256(bytes), format: "binary", exe: "t" } } } };
  const target = { platform: "darwin" as const, arch: "arm64" };
  let aDone = false;
  let unpacked = 0;
  const B = ensureTool("t", { root, table, target, download: async () => {
    await ensureTool("t", { root, table, target, download: async () => bytes });
    aDone = true;
    fs.writeFileSync(path.join(root, "t", "1", "in-use-marker"), "A's live install");
    return bytes;
  }, unpack: async () => void unpacked++ });
  const b = await B;
  assert.equal(aDone, true);
  assert.ok(fs.existsSync(path.join(root, "t", "1", "in-use-marker")), "A's files survived B");
  assert.equal(b.path, path.join(root, "t", "1", "t"));
  // Two at once: both download, one places the files.
  const root2 = tmp();
  const archive = Buffer.from("zz");
  const tbl2: Record<string, ToolSpec> = { u: { ...table.t, name: "u", assets: { "darwin-arm64": { url: "https://x.test/u", sha256: sha256(archive), format: "tar.gz", exe: "bin/u" } } } };
  let places = 0;
  const unpack = async (_f: string, _fmt: string, into: string) => {
    places++;
    await new Promise((r) => setTimeout(r, 50));
    fs.mkdirSync(path.join(into, "bin"), { recursive: true });
    fs.writeFileSync(path.join(into, "bin", "u"), "x");
  };
  const both = await Promise.all([1, 2, 3].map(() => ensureTool("u", { root: root2, table: tbl2, target, download: async () => archive, unpack })));
  assert.equal(places, 1, "one placed the files; the others used them");
  assert.ok(both.every((x) => x.path === both[0].path));
  // A staging folder left by a killed install is swept; one of a live process is not.
  fs.mkdirSync(path.join(root2, "u", "1.staging-999999"), { recursive: true });
  fs.mkdirSync(path.join(root2, "u", "1.staging-1"), { recursive: true });
  fs.rmSync(path.join(root2, "u", "1"), { recursive: true, force: true });
  await ensureTool("u", { root: root2, table: tbl2, target, download: async () => archive, unpack });
  assert.ok(!fs.existsSync(path.join(root2, "u", "1.staging-999999")), "dead pid's staging folder swept");
  assert.ok(fs.existsSync(path.join(root2, "u", "1.staging-1")), "a live pid's is left");
});

test("4: limactl's entitlement is checked on every start, so a signing that failed once is tried again", async () => {
  const home = tmp();
  const limactl = path.join(home, "lima", "bin", "limactl");
  let signs = 0;
  let fail = true;
  const run: Run = async (cmd, args) => {
    const tool = path.basename(cmd);
    if (tool === "codesign" && args[0] === "-d") return ok("nothing");
    if (tool === "codesign" && args[0] === "--force") return ++signs && fail ? bad("no space") : ok();
    if (tool === "colima" && args[0] === "status") return ok();
    if (cmd === "docker") return ok("28");
    return ok();
  };
  const m = makeEngineManager({ platform: "darwin", home, env: {}, run, recorded: () => ({ record: { kind: "colima", profile: "glassgames", engineHome: path.join(home, "e"), toolsHome: path.join(home, "tools") }, hasHost: true }), arch: "arm64", noSocketCheck: true, installed: () => true, osRelease: () => "25.0.0" });
  const planned = m.engine().colima!.limactl;
  fs.mkdirSync(path.dirname(planned), { recursive: true });
  fs.writeFileSync(planned, "x");
  void limactl;
  await assert.rejects(m.start([], () => undefined), /couldn't sign limactl/);
  fail = false;
  await m.start([], () => undefined);
  assert.equal(signs, 2, "tried again on the next start, with the tools already installed");
});

test("5: setup's docker calls go to the host's engine-aware Run, every other program to setup's own", async () => {
  const seen: string[] = [];
  const host: Run = async (cmd) => (seen.push(`host ${cmd}`), ok());
  const other = async (cmd: string) => (seen.push(`setup ${cmd}`), ok());
  const run = routeDocker(() => host, other);
  await run("docker", ["inspect"]);
  await run("gh", ["--version"]);
  assert.deepEqual(seen, ["host docker", "setup gh"]);
});

test("6: a studio keeps the engine its shell pointed at: DOCKER_CONTEXT is pinned, a local DOCKER_HOST socket is recorded, a remote one is refused, and the supervisor (no shell) follows the record", async () => {
  const ctx = hostSetup("darwin", { DOCKER_CONTEXT: "orbstack" });
  assert.equal(await hostCommand(["up", "--engine", "docker"], { config: ctx.configFile, engine: "docker" }, ctx.deps), 0, ctx.out.join("\n"));
  assert.deepEqual(readState(ctx.dir).engine, { kind: "docker", context: "orbstack" });
  const sock = hostSetup("darwin", { DOCKER_HOST: "unix:///Users/me/.rd/docker.sock" });
  assert.equal(await hostCommand(["up"], { config: sock.configFile, engine: "docker" }, sock.deps), 0, sock.out.join("\n"));
  assert.deepEqual(readState(sock.dir).engine, { kind: "docker", host: "unix:///Users/me/.rd/docker.sock" });
  // The service has neither variable: the record is all it has.
  const e = resolveEngine(readState(sock.dir).engine!, { platform: "darwin", home: sock.home, env: {} });
  assert.equal(e.env.DOCKER_HOST, "unix:///Users/me/.rd/docker.sock");
  assert.ok("DOCKER_CONTEXT" in e.env && e.env.DOCKER_CONTEXT === undefined);
  const remote = hostSetup("darwin", { DOCKER_HOST: "tcp://build.example:2375" });
  await assert.rejects(hostCommand(["up"], { config: remote.configFile, engine: "docker" }, remote.deps), /isn't a local socket/);
  assert.equal(readState(remote.dir).engine, undefined);
  assert.deepEqual(cleanEngine({ kind: "docker", host: "tcp://x:1" }), { kind: "docker" });
});

test("7: the bridge port is validated, and every process takes it from the same place (variable, else the host's state, else 8791)", () => {
  for (const bad of ["-5", "70000", "3.5", "1e3", "0x1F90", "", " 8791", "80", "1023", "08791a"]) assert.throws(() => parsePort(bad), /whole number from 1024 to 65535/, JSON.stringify(bad));
  assert.equal(parsePort("1024"), 1024);
  assert.equal(parsePort("65535"), 65535);
  const dir = tmp();
  const host = path.join(dir, "glassgames", "host");
  assert.equal(bridgePort({}, host), 8791);
  writeState(host, { enabled: false, people: {}, run: { image: "i", platform: "darwin", hostname: "g", tags: [], port: 8893, mirrorRoot: "/m", mirrorNames: ["g"], hubJson: "/h", tokenFile: "/t" } });
  assert.equal(bridgePort({}, host), 8893, "setup and the service, with no variable, use the host's port");
  assert.equal(bridgePort({ GLASSGAMES_BRIDGE_PORT: "9000" }, host), 9000);
  assert.throws(() => bridgePort({ GLASSGAMES_BRIDGE_PORT: "-5" }, host), /1024 to 65535/);
  // The service definition ggd bridge install writes uses it too.
  assert.match(definition({ config: "/c/hub.json", home: dir, platform: "darwin", env: { XDG_CONFIG_HOME: dir } }).text, /<string>8893<\/string>/);
});

test("7: the engine's and the tools' folders are recorded with the host, so setup, the service and the supervisor find the same VM and tools without the variables", async () => {
  const t = hostSetup("darwin", { GLASSGAMES_TOOLS_HOME: "/tmp/gg-tools-x" });
  const ensured: string[] = [];
  const mgr = makeEngineManager({ platform: "darwin", home: t.home, env: { GLASSGAMES_ENGINE_HOME: "/tmp/gg-eng-x", GLASSGAMES_TOOLS_HOME: "/tmp/gg-tools-x" }, run: async () => ok(), recorded: () => ({ hasHost: false }), osRelease: () => "25.0.0" });
  const rec = mgr.choose(undefined).record;
  assert.deepEqual(rec, { kind: "colima", profile: "glassgames", engineHome: "/tmp/gg-eng-x", toolsHome: "/tmp/gg-tools-x" });
  void t; void ensured;
  // Resolved from the record alone (a launchd job's empty environment), the paths are the same.
  const e = resolveEngine(rec, { platform: "darwin", home: "/Users/x", env: {} });
  assert.equal(e.colima!.home, "/tmp/gg-eng-x/vm");
  assert.equal(e.colima!.limactl, "/tmp/gg-tools-x/lima/2.2.1/bin/limactl");
  // A record already made keeps its folders when a later command's environment differs.
  const again = chooseEngine({ platform: "darwin", hasHost: true, recorded: rec, env: { GLASSGAMES_ENGINE_HOME: "/tmp/other" } });
  assert.equal(again.record.engineHome, "/tmp/gg-eng-x");
  // The tools are fetched into the recorded tools folder.
  let root = "";
  const m2 = makeEngineManager({ platform: "darwin", home: "/Users/x", env: {}, run: async () => bad(), recorded: () => ({ record: rec, hasHost: true }), arch: "arm64", noSocketCheck: true, osRelease: () => "25.0.0", installed: () => false, ensure: async (n, o) => ((root = o.root!), { path: n }), startTimeoutMs: 1 });
  await m2.start([], () => undefined).catch(() => undefined);
  assert.equal(root, "/tmp/gg-tools-x");
  assert.deepEqual(cleanEngine({ ...rec, engineHome: "relative", toolsHome: "/ok" }), { kind: "colima", profile: "glassgames", toolsHome: "/ok" });
});

test("8: the engine is started sharing only the studio's folders; a VM still sharing something else (an older start) is restarted", async () => {
  const home = tmp();
  const hostDirIn = path.join(home, ".config", "glassgames", "host");
  const mirror = path.join(home, ".local", "mirror");
  fs.mkdirSync(hostDirIn, { recursive: true });
  fs.mkdirSync(mirror, { recursive: true });
  const calls: string[][] = [];
  const vm = { running: true, mounts: [home], docker: true };
  const m = makeManager({ home, calls, vm, recorded: { record: { kind: "colima", profile: "glassgames", mounts: [home] }, hasHost: true } });
  const out: string[] = [];
  await m.start([{ path: path.join(hostDirIn, "hub.json") }, { path: mirror, dir: true }], (l) => out.push(l));
  assert.match(out.join("\n"), /doesn't share exactly the folders/);
  assert.deepEqual(vm.mounts, [hostDirIn, mirror].sort());
  assert.ok(!vm.mounts.includes(home), "the home folder (~/.ssh, ~/.aws) isn't in the VM");
  assert.equal(path.join(home, ".ssh").startsWith(vm.mounts[0]), false);
});

test("9: host remove with no recorded host starts no engine and downloads nothing; an unreadable state is said, not taken for a new host", async () => {
  const t = hostSetup("darwin");
  assert.equal(await hostCommand(["remove"], { config: t.configFile }, t.deps), 0);
  assert.match(t.out.join("\n"), /No studio is recorded/);
  assert.ok(!t.calls.some((c) => c[0] === "colima" || c[0] === "docker"), JSON.stringify(t.calls));
  const bad = hostSetup("darwin");
  fs.mkdirSync(bad.dir, { recursive: true });
  fs.writeFileSync(path.join(bad.dir, "state.json"), "{ not json");
  assert.equal(stateUnreadable(bad.dir), true);
  assert.equal(await hostCommand(["remove"], { config: bad.configFile }, bad.deps), 1);
  assert.match(bad.out.join("\n"), /can't be read/);
  assert.ok(!bad.calls.some((c) => c[0] === "colima" || c[0] === "docker"));
  await assert.rejects(hostCommand(["up"], { config: bad.configFile }, bad.deps), /can't be read/);
  assert.ok(fs.readFileSync(path.join(bad.dir, "state.json"), "utf8").startsWith("{ not json"), "left as it was");
});

test("nit: down and remove (without --purge) stop the VM, remove --purge deletes it", async () => {
  const t = hostSetup("darwin");
  assert.equal(await hostCommand(["up"], { config: t.configFile }, t.deps), 0, t.out.join("\n"));
  t.calls.length = 0;
  await hostCommand(["down"], { config: t.configFile }, t.deps);
  assert.ok(t.calls.some((c) => c[0] === "colima" && c[1] === "stop"), "down stops the VM");
  t.vm.running = true;
  t.vm.docker = true;
  t.calls.length = 0;
  await hostCommand(["remove"], { config: t.configFile }, t.deps);
  assert.ok(t.calls.some((c) => c[0] === "colima" && c[1] === "stop"));
  const p = hostSetup("darwin");
  await hostCommand(["up"], { config: p.configFile }, p.deps);
  p.calls.length = 0;
  await hostCommand(["remove"], { config: p.configFile, purge: true }, p.deps);
  assert.ok(p.calls.some((c) => c[0] === "colima" && c[1] === "delete"));
});

test("nit: a download that stalls or can't connect ends with an error naming the URL and the cause", async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-length": "100" });
    res.write("part");
    // then nothing
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  try {
    await assert.rejects(makeDownload(200)(`http://127.0.0.1:${port}/f`, () => undefined), new RegExp(`downloading http://127.0.0.1:${port}/f failed: no data for 0 seconds`));
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
  await assert.rejects(makeDownload(200)(`http://127.0.0.1:${port}/f`, () => undefined), /downloading http:\/\/127\.0\.0\.1:\d+\/f failed: .+/);
});

test("nit: an Apple-silicon Mac under Rosetta gets arm64 tools; macOS older than 13 is told so", async () => {
  assert.equal(nativeArch("darwin", "x64", () => "1\n"), "arm64");
  assert.equal(nativeArch("darwin", "x64", () => "0\n"), "x64");
  assert.equal(nativeArch("darwin", "arm64", () => "1"), "arm64");
  assert.equal(nativeArch("linux", "x64", () => "1"), "x64");
  const home = tmp();
  const m = makeEngineManager({ platform: "darwin", home, env: {}, run: async () => ok(), recorded: () => ({ hasHost: false }), osRelease: () => "21.6.0", noSocketCheck: true });
  await assert.rejects(m.start([], () => undefined), /needs macOS 13 or newer .*macOS 12/);
});

test("host remove --purge on a Podman engine: an engine that can't start, or a machine that isn't there, never stops the removal; the machine is deleted and the host state cleared", async () => {
  for (const present of [true, false]) {
    const t = hostSetup("win32");
    writeState(t.dir, { enabled: true, people: {}, engine: { kind: "podman", machine: "glassgames" }, run: { ...SETTINGS, platform: "win32", hubJson: path.join(t.dir, "hub.json"), tokenFile: path.join(t.home, "data", "bridge.token"), mirrorRoot: t.deps.mirrorRoot } });
    const log: string[] = [];
    const engine = {
      engine: () => ({ kind: "podman", managed: true, label: "Podman", cli: "podman", env: {} }),
      present: async () => present,
      start: async () => { log.push("start"); throw new Error("the Podman machine glassgames was made without user-mode networking"); },
      destroy: async () => void log.push("destroy"),
      record: () => ({ kind: "podman" }),
    } as unknown as EngineManager;
    const deps: HostDeps = { ...t.deps, engine, run: async () => bad("Cannot connect") };
    assert.equal(await hostCommand(["remove"], { config: t.configFile, purge: true }, deps), 0, t.out.join("\n"));
    assert.deepEqual(log, present ? ["start", "destroy"] : ["destroy"], present ? "tried to start, then destroyed anyway" : "no machine: nothing to start");
    assert.ok(!fs.existsSync(path.join(t.dir, "state.json")) && !fs.existsSync(t.dir), "the host state is gone");
    if (present) assert.match(t.out.join("\n"), /engine didn't start .*user-mode networking.*removing what can be removed/);
  }
  // A Docker engine that isn't reachable still stops the removal, as before.
  const d = hostSetup("win32");
  writeState(d.dir, { enabled: true, people: {}, engine: { kind: "docker" }, run: { ...SETTINGS, platform: "win32", hubJson: path.join(d.dir, "hub.json"), tokenFile: path.join(d.home, "data", "bridge.token"), mirrorRoot: d.deps.mirrorRoot } });
  const docker = { engine: () => ({ kind: "docker", managed: false }), destroy: async () => undefined } as unknown as EngineManager;
  assert.equal(await hostCommand(["remove"], { config: d.configFile }, { ...d.deps, engine: docker, run: async () => bad("Cannot connect") }), 1);
});
