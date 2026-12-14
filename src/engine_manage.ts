// The half of the engine layer that does things: install the managed engine's programs, start its VM with the folders
// the studio's container binds, and say whether a folder is really there inside it. Everything runs through the
// injected Run and fs functions, so test/engine.test.ts holds it with fakes and never starts a VM.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chooseEngine, colimaStartArgs, engineHome, planMounts, resolveEngine, resourcesFor, socketPathProblem, type ChoiceInput, type Engine, type EngineKind, type EngineRecord, type Resources } from "./engine.ts";
import { assetFor, ensureTool, forgetTool, installed, toolsRoot, TOOLS, type EnsureOptions } from "./tools.ts";
import { ensureMachine, ensureWsl, machineInfo, type MachineDeps, type RestartNote } from "./engine_win.ts";
import { firstLine, type Run } from "./host_run.ts";
import { withLock, type LockOptions } from "./lock.ts";

/**
 * The architecture of the computer, not of this process: a ggd run under Rosetta on an Apple-silicon Mac reports x64,
 * but its tools and VM should be arm64 (`sysctl.proc_translated` is 1 then).
 */
export function nativeArch(platform: NodeJS.Platform, arch: string, translated: () => string = () => {
  try {
    return execFileSync("/usr/sbin/sysctl", ["-n", "sysctl.proc_translated"], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return "0";
  }
}): string {
  return platform === "darwin" && arch === "x64" && translated().trim() === "1" ? "arm64" : arch;
}

/** The pinned programs (src/tools.ts) the managed engine runs on. */
export const ENGINE_TOOLS = ["lima", "colima", "docker"] as const;
/** The pinned programs the Windows engine runs on: podman.exe, with its helpers beside it. (WSL's own installer is fetched only when a host's PC lacks WSL.) */
export const WIN_ENGINE_TOOLS = ["podman"] as const;

const VZ = "com.apple.security.virtualization";
const ENTITLEMENTS = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>com.apple.security.network.client</key><true/>
<key>com.apple.security.network.server</key><true/>
<key>${VZ}</key><true/>
</dict></plist>
`;

/**
 * Lima's vz driver needs limactl to carry the virtualization entitlement. The release binary does (ad hoc signed, with
 * network.client, network.server and virtualization; checked for 2.2.1), so this normally changes nothing; should a
 * future release lack it, limactl is signed again ad hoc with the entitlement, which needs no certificate or admin.
 */
export async function ensureVirtualization(run: Run, limactl: string, out: (l: string) => void): Promise<void> {
  const have = await run("/usr/bin/codesign", ["-d", "--entitlements", "-", limactl], { timeoutMs: 60_000 });
  if (`${have.out}${have.err}`.includes(VZ)) return;
  out("limactl has no virtualization entitlement: signing it on this Mac (ad hoc).");
  const plist = `${limactl}.entitlements`;
  fs.writeFileSync(plist, ENTITLEMENTS);
  try {
    const r = await run("/usr/bin/codesign", ["--force", "--sign", "-", "--entitlements", plist, limactl], { timeoutMs: 60_000 });
    if (!r.ok) throw new Error(`couldn't sign limactl: ${firstLine(r.err)}`);
  } finally {
    fs.rmSync(plist, { force: true });
  }
}

export interface EngineManagerDeps {
  platform: NodeJS.Platform;
  home: string;
  env: NodeJS.ProcessEnv;
  /** The engine-aware Run (host_run.ts, makeRun over this manager's `engine()`), also used for colima's own commands. */
  run: Run;
  /** The engine recorded in the host state (read each time: the state may change under a running service). */
  recorded: () => { record?: EngineRecord; hasHost: boolean };
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Fetch a pinned tool (real: src/tools.ts, downloads and checks hashes); tests give their own. */
  ensure?: (name: string, o: EnsureOptions) => Promise<{ path: string }>;
  /** Whether a tool is installed already. */
  installed?: (name: string) => boolean;
  exists?: (f: string) => boolean;
  realpath?: (p: string) => string;
  arch?: string;
  /** `os.release()` (Darwin 22 is macOS 13); tests. */
  osRelease?: () => string;
  /** Lock options for the engine lock (tests: no waiting, a fake pid check). */
  lock?: LockOptions;
  /** How long `colima start` may run before it is ended (default 15 minutes). */
  startTimeoutMs?: number;
  resources?: Resources;
  /** Tests keep their engine folders in long temp paths: skip the check that Lima's sockets fit. */
  noSocketCheck?: boolean;
  /** Windows: seconds since Windows started (os.uptime), for noticing a restart; tests fake it. */
  uptime?: () => number;
  /** How long to wait for the engine to answer after it was started. */
  waitMs?: number;
  pollMs?: number;
}

export interface StartOptions {
  /**
   * Windows: may WSL be installed (the one admin prompt) if this PC lacks it? Asked only when it does, after the
   * installer has been downloaded and checked. Absent: never (the supervisor, `ggd host remove`, anything unattended).
   */
  allowWsl?: () => Promise<boolean>;
  /** Windows: make the machine if it isn't there. Only `ggd host up` says so; the supervisor reports a missing machine instead. */
  create?: boolean;
}

export interface BindSource {
  path: string;
  dir?: boolean;
}

export interface EngineManager {
  /** The record in use: the one `use` set, else the host state's, else the platform's default. */
  record(): EngineRecord;
  /** Settle which engine this command uses (up does, with `--engine`); throws when it would move a host. */
  choose(flag: EngineKind | undefined): { record: EngineRecord; why: "recorded" | "existing host" | "new host" | "chosen" };
  /** Use this record from now on in this process (up keeps the docker context it found, say). */
  adopt(record: EngineRecord): void;
  engine(): Engine;
  /**
   * Make the engine answer. A managed engine's programs are fetched if they aren't there, its VM is started (with
   * the home folder and every folder a bind comes from outside it shared) or restarted when a folder is missing from
   * it; one the person runs is only checked. `docker info` is the test.
   */
  start(sources: BindSource[], out: (line: string) => void, o?: StartOptions): Promise<void>;
  /** Of these host paths, the ones the engine can't see (always none for an engine that shares the whole disk). */
  missingInside(paths: string[]): Promise<string[]>;
  /** Stop the managed engine's VM (`ggd host down`, `remove`): it holds 4 to 6 GiB while it runs. Nothing for an engine the person runs. */
  stop(out: (line: string) => void): Promise<void>;
  /** Delete the managed engine's VM and its disk (`ggd host remove --purge`): the studio's volumes go with it. Nothing for an engine the person runs. */
  destroy(out: (line: string) => void): Promise<void>;
  /** Whether there is an engine to start (Podman: its program and its machine; any other managed one: yes). */
  present(): Promise<boolean>;
  /** The folders the VM has to share for these sources (and no others). */
  mountsFor(sources: BindSource[]): string[];
}

const infoArgs = ["info", "--format", "{{.ServerVersion}}"];

export function makeEngineManager(d: EngineManagerDeps): EngineManager {
  const exists = d.exists ?? fs.existsSync;
  const sleep = d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = d.now ?? Date.now;
  let chosen: EngineRecord | undefined;

  const record = (): EngineRecord => {
    if (chosen) return chosen;
    const r = d.recorded();
    return chooseEngine({ platform: d.platform, ...(r.record ? { recorded: r.record } : {}), hasHost: r.hasHost, env: d.env }).record;
  };
  const engine = (): Engine => resolveEngine(record(), { platform: d.platform, home: d.home, env: d.env, ...(d.arch ? { arch: d.arch } : {}) });
  const plan = (sources: BindSource[]) => planMounts(sources, d.realpath);
  const toolsRootOf = (): string => record().toolsHome ?? toolsRoot({}, d.home);
  /** One start, stop or delete of the VM at a time, across processes: `ggd host up`, a second `up`, the service's supervisor. */
  const engineHomeOf = (): string => record().engineHome ?? engineHome({}, d.home);
  const locked = <T>(e: Engine, out: (l: string) => void, fn: () => Promise<T>): Promise<T> =>
    withLock(path.join(e.colima?.dir ?? e.podman!.dir, "engine.lock"), fn, { onWait: (pid) => out(`Another ggd${pid ? ` (process ${pid})` : ""} is starting or stopping the studio's engine: waiting for it.`), ...(d.lock ?? {}) });

  /** colima's own commands: its programs at ggd's folder, the engine's environment. */
  const colima = (e: Engine, args: string[], o: { timeoutMs?: number; inherit?: boolean } = {}) => d.run(e.colima!.colima, args, { ...o, env: e.env });

  const answers = async (): Promise<boolean> => (await d.run("docker", infoArgs, { timeoutMs: 20_000 })).ok;

  async function missingInside(paths: string[]): Promise<string[]> {
    const e = engine();
    // A Podman machine on WSL sees every Windows drive (under /mnt), so a source is never missing inside it.
    if (!e.managed || e.kind === "podman") return [];
    const missing: string[] = [];
    for (const p of paths) {
      const r = await colima(e, ["ssh", "--profile", e.profile!, "--", "test", "-e", p], { timeoutMs: 60_000 });
      if (!r.ok) missing.push(p);
    }
    return missing;
  }

  /** Windows: WSL (a host's one admin prompt, only if missing), podman.exe, the machine. See src/engine_win.ts. */
  async function startPodman(e: Engine, out: (line: string) => void, o: StartOptions): Promise<void> {
    if (d.platform !== "win32") throw new Error("the Podman engine is for Windows: use --engine docker here");
    // Already answering: nothing to do (the supervisor and every `ggd host up` come through here).
    if ((await d.run("docker", infoArgs, { timeoutMs: 20_000 })).ok) return;
    const target = { platform: d.platform, arch: d.arch ?? process.arch };
    const root = toolsRootOf();
    const ensure = d.ensure ?? ensureTool;
    const home = engineHomeOf();

    let fetched = false;
    const restartNote: RestartNote = { file: path.join(home, "wsl-restart-pending"), now, uptime: d.uptime ?? os.uptime };
    await ensureWsl({
      run: d.run, env: d.env, exists, out, restartNote,
      installer: async () => {
        fetched = true;
        const t = await ensure("wsl", { root, target, out });
        return { path: t.path, sha256: wslHash(target) };
      },
      forget: () => forgetTool("wsl", { root }),
      consent: o.allowWsl ?? (async () => false),
    });
    // The installer is large and has done its job.
    if (fetched) forgetTool("wsl", { root });

    const have = d.installed ?? ((n: string) => installed(n, { root, target, ...(d.exists ? { exists: d.exists } : {}) }) !== undefined);
    const missing = WIN_ENGINE_TOOLS.filter((n) => !have(n));
    if (missing.length) {
      out("Setting up the studio's engine: fetching its programs once (free and open source: Podman).");
      for (const n of missing) await ensure(n, { root, target, out });
    }
    fs.mkdirSync(home, { recursive: true, mode: 0o700 });
    const md: MachineDeps = { run: d.run, engine: e, out, now, sleep, waitMs: d.waitMs ?? 180_000, pollMs: d.pollMs ?? 2_000 };
    // One start of the machine at a time, across processes (`ggd host up`, the service's supervisor, a second ggd).
    await locked(e, out, async () => {
      if ((await d.run("docker", infoArgs, { timeoutMs: 20_000 })).ok) return; // another ggd finished the start while this waited
      await ensureMachine(md, answers, { create: o.create === true });
    });
  }

  return {
    record,
    engine,
    adopt: (r) => void (chosen = r),
    choose(flag) {
      const r = d.recorded();
      const input: ChoiceInput = { platform: d.platform, ...(flag ? { flag } : {}), ...(r.record ? { recorded: r.record } : {}), hasHost: r.hasHost, env: d.env };
      const c = chooseEngine(input);
      chosen = c.record;
      return c;
    },
    mountsFor: (sources) => {
      const p = plan(sources);
      if (p.refused.length) throw new Error(`the studio's engine can't share ${p.refused.map((r) => `${r.source} (${r.why})`).join("; ")}`);
      return p.mounts;
    },
    missingInside,
    async present() {
      const e = engine();
      if (e.kind !== "podman") return true;
      if (!exists(e.cli)) return false;
      return (await machineInfo({ run: d.run, engine: e, out: () => undefined, now, sleep, waitMs: 0, pollMs: 0 })).exists;
    },
    async stop(out) {
      const e = engine();
      if (e.kind === "podman") {
        if (!exists(e.cli)) return;
        await locked(e, out, async () => {
          const r = await d.run(e.cli, ["machine", "stop", e.podman!.machine], { timeoutMs: 5 * 60_000, env: e.env });
          out(r.ok ? "Stopped the studio's engine (ggd host up starts it again)." : /not running|already stopped/i.test(r.err) ? "" : `Couldn't stop the engine: ${firstLine(r.err)}`);
        });
        return;
      }
      if (!e.managed || !exists(e.colima!.colima)) return;
      await locked(e, out, async () => {
        if (!(await colima(e, ["status", "--profile", e.profile!], { timeoutMs: 30_000 })).ok) return;
        const r = await colima(e, ["stop", "--profile", e.profile!], { timeoutMs: 5 * 60_000 });
        out(r.ok ? "Stopped the studio's engine (ggd host up starts it again)." : `Couldn't stop the engine: ${firstLine(r.err)}`);
      });
    },
    async destroy(out) {
      const e = engine();
      if (e.kind === "podman") {
        if (!exists(e.cli)) return;
        await locked(e, out, async () => {
          const r = await d.run(e.cli, ["machine", "rm", "--force", e.podman!.machine], { timeoutMs: 5 * 60_000, env: e.env });
          out(r.ok ? "Deleted the studio's engine (its Podman machine and disk)." : `Couldn't delete the engine: ${firstLine(r.err)}`);
        });
        return;
      }
      if (!e.managed || !exists(e.colima!.colima)) return;
      await locked(e, out, async () => {
        const r = await colima(e, ["delete", "--force", "--profile", e.profile!], { timeoutMs: 5 * 60_000 });
        out(r.ok ? "Deleted the studio's engine (its VM and disk)." : `Couldn't delete the engine: ${firstLine(r.err)}`);
      });
    },
    async start(sources, out, o = {}) {
      const e = engine();
      if (!e.managed) return;
      if (e.kind === "podman") return startPodman(e, out, o);
      const c = e.colima!;
      const profile = e.profile!;
      const mp = plan(sources);
      if (mp.refused.length) throw new Error(`the studio's engine can't share ${mp.refused.map((r) => `${r.source} (${r.why})`).join("; ")}`);
      const tooDeep = d.noSocketCheck ? undefined : socketPathProblem(c, profile);
      if (tooDeep) throw new Error(tooDeep);
      if (d.platform === "darwin") {
        const major = Number(/^(\d+)\./.exec((d.osRelease ?? os.release)())?.[1]);
        // Darwin 22 is macOS 13, the first with the virtualization features Lima's vz driver needs.
        if (Number.isFinite(major) && major < 22) throw new Error(`the studio's engine needs macOS 13 or newer (this Mac runs Darwin ${major}, macOS ${major >= 20 ? major - 9 : "12 or older"}): update macOS, or use --engine docker`);
      }

      const target = { platform: d.platform, arch: d.arch ?? nativeArch(d.platform, process.arch) };
      const root = toolsRootOf();
      const have = d.installed ?? ((n: string) => installed(n, { root, target, ...(d.exists ? { exists: d.exists } : {}) }) !== undefined);
      const missing = ENGINE_TOOLS.filter((n) => !have(n));
      if (missing.length) {
        if (d.platform !== "darwin") throw new Error(`the managed engine has no build for ${d.platform} ${target.arch}: use --engine docker`);
        out("Setting up the studio's engine: fetching its programs once (free and open source: Colima, Lima, the Docker CLI).");
        for (const n of missing) await (d.ensure ?? ensureTool)(n, { root, target, out });
      }
      // Every start, not only after a fetch: a signing that failed once (or a limactl replaced since) is put right here.
      await ensureVirtualization(d.run, c.limactl, out);
      fs.mkdirSync(c.home, { recursive: true, mode: 0o700 });
      fs.mkdirSync(c.dockerConfig, { recursive: true, mode: 0o700 });

      await locked(e, out, async () => {
        // Running, answering and sharing exactly the folders asked for: nothing to do. A VM running without a folder (a new
        // place for the mirror), or with one the studio no longer binds, is restarted: the container would otherwise see an
        // empty folder there, or the VM would show the co-devs' build commands more than it should.
        const running = (await colima(e, ["status", "--profile", profile], { timeoutMs: 30_000 })).ok;
        if (running && (await answers())) {
          const kept = d.recorded().record?.mounts;
          const same = !kept || (kept.length === mp.mounts.length && [...kept].sort().every((m, i) => m === [...mp.mounts].sort()[i]));
          if (same && (await missingInside(mp.mounts)).length === 0) return;
          out("The studio's engine doesn't share exactly the folders the studio needs: restarting it (this ends sessions in the studio).");
          const r = await colima(e, ["stop", "--profile", profile], { timeoutMs: 5 * 60_000 });
          if (!r.ok) throw new Error(`couldn't stop the engine to change its folders: ${firstLine(r.err)}`);
        }
        // The first start of a profile fetches a Linux image (a few minutes); later ones boot what is on disk (seconds).
        const first = !exists(path.join(c.home, "_lima", `colima-${profile}`));
        out(first ? "Starting the studio's engine (the first start fetches a Linux image and takes a few minutes)..." : "Starting the studio's engine...");
        const res = d.resources ?? resourcesFor(os.cpus().length, os.totalmem());
        const started = await colima(e, colimaStartArgs(profile, mp.mounts, res), { inherit: true, timeoutMs: d.startTimeoutMs ?? 15 * 60_000 });
        if (!started.ok) throw new Error(`the engine didn't start (colima ${firstLine(started.err) || "failed"}): colima status --profile ${profile} with COLIMA_HOME=${c.home} says more`);
        const until = now() + (d.waitMs ?? 120_000);
        while (!(await answers())) {
          if (now() >= until) throw new Error("the engine started but docker doesn't answer in it yet: run ggd host up again");
          await sleep(d.pollMs ?? 2_000);
        }
        const gone = await missingInside(mp.mounts);
        if (gone.length) throw new Error(`the engine started without ${gone.join(", ")}: the studio would see them empty, so it isn't started`);
      });
    },
  };
}

/** The pinned hash of the WSL installer for this computer: what the elevated step checks again, in its own process. */
const wslHash = (t: { platform: NodeJS.Platform; arch: string }): string => assetFor(TOOLS.wsl, t).sha256;
