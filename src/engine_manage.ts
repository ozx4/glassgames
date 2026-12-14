// The half of the engine layer that does things: install the managed engine's programs, start its VM with the folders
// the studio's container binds, and say whether a folder is really there inside it. Everything runs through the
// injected Run and fs functions, so test/engine.test.ts holds it with fakes and never starts a VM.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { toolsRoot } from "./tools.ts";
import { chooseEngine, colimaStartArgs, planMounts, resolveEngine, resourcesFor, socketPathProblem, type ChoiceInput, type Engine, type EngineKind, type EngineRecord, type Resources } from "./engine.ts";
import { ensureTool, installed, type EnsureOptions } from "./tools.ts";
import { firstLine, type Run } from "./host_run.ts";

/** The pinned programs (src/tools.ts) the managed engine runs on. */
export const ENGINE_TOOLS = ["lima", "colima", "docker"] as const;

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
  resources?: Resources;
  /** Tests keep their engine folders in long temp paths: skip the check that Lima's sockets fit. */
  noSocketCheck?: boolean;
  /** How long to wait for the engine to answer after it was started. */
  waitMs?: number;
  pollMs?: number;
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
  start(sources: BindSource[], out: (line: string) => void): Promise<void>;
  /** Of these host paths, the ones the engine can't see (always none for an engine that shares the whole disk). */
  missingInside(paths: string[]): Promise<string[]>;
  /** Delete the managed engine's VM and its disk (`ggd host remove --purge`): the studio's volumes go with it. Nothing for an engine the person runs. */
  destroy(out: (line: string) => void): Promise<void>;
  /** The folders outside the home folder the VM has to share for these sources. */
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
  const engine = (): Engine => resolveEngine(record(), { platform: d.platform, home: d.home, env: d.env });
  const plan = (sources: BindSource[]) => planMounts(sources, d.home, d.realpath);

  /** colima's own commands: its programs at ggd's folder, the engine's environment. */
  const colima = (e: Engine, args: string[], o: { timeoutMs?: number; inherit?: boolean } = {}) => d.run(e.colima!.colima, args, { ...o, env: e.env });

  const answers = async (): Promise<boolean> => (await d.run("docker", infoArgs, { timeoutMs: 20_000 })).ok;

  async function missingInside(paths: string[]): Promise<string[]> {
    const e = engine();
    if (!e.managed) return [];
    const missing: string[] = [];
    for (const p of paths) {
      const r = await colima(e, ["ssh", "--profile", e.profile!, "--", "test", "-e", p], { timeoutMs: 60_000 });
      if (!r.ok) missing.push(p);
    }
    return missing;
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
    async destroy(out) {
      const e = engine();
      if (!e.managed || !exists(e.colima!.colima)) return;
      const r = await colima(e, ["delete", "--force", "--profile", e.profile!], { timeoutMs: 5 * 60_000 });
      out(r.ok ? "Deleted the studio's engine (its VM and disk)." : `Couldn't delete the engine: ${firstLine(r.err)}`);
    },
    async start(sources, out) {
      const e = engine();
      if (!e.managed) return;
      const c = e.colima!;
      const profile = e.profile!;
      const mp = plan(sources);
      if (mp.refused.length) throw new Error(`the studio's engine can't share ${mp.refused.map((r) => `${r.source} (${r.why})`).join("; ")}`);
      const tooDeep = d.noSocketCheck ? undefined : socketPathProblem(c, profile);
      if (tooDeep) throw new Error(tooDeep);

      const target = { platform: d.platform, arch: d.arch ?? process.arch };
      const root = toolsRoot(d.env, d.home);
      const have = d.installed ?? ((n: string) => installed(n, { root, target, ...(d.exists ? { exists: d.exists } : {}) }) !== undefined);
      const missing = ENGINE_TOOLS.filter((n) => !have(n));
      if (missing.length) {
        if (d.platform !== "darwin") throw new Error(`the managed engine has no build for ${d.platform} ${target.arch}: use --engine docker`);
        out("Setting up the studio's engine: fetching its programs once (free and open source: Colima, Lima, the Docker CLI).");
        for (const n of missing) await (d.ensure ?? ensureTool)(n, { root, target, out });
        await ensureVirtualization(d.run, c.limactl, out);
      }
      fs.mkdirSync(c.home, { recursive: true, mode: 0o700 });
      fs.mkdirSync(c.dockerConfig, { recursive: true, mode: 0o700 });

      // Running, answering and sharing every folder: nothing to do. A VM that runs without a folder (a new place for
      // the mirror, say) is restarted with it, because the container would otherwise see an empty folder there.
      const running = (await colima(e, ["status", "--profile", profile], { timeoutMs: 30_000 })).ok;
      if (running && (await answers())) {
        if ((await missingInside(mp.mounts)).length === 0) return;
        out("The studio's engine doesn't share every folder the studio needs: restarting it (this ends sessions in the studio).");
        const r = await colima(e, ["stop", "--profile", profile], { timeoutMs: 5 * 60_000 });
        if (!r.ok) throw new Error(`couldn't stop the engine to share a folder: ${firstLine(r.err)}`);
      }
      // The first start of a profile fetches a Linux image (a few minutes); later ones boot what is on disk (seconds).
      const first = !exists(path.join(c.home, "_lima", `colima-${profile}`));
      out(first ? "Starting the studio's engine (the first start fetches a Linux image and takes a few minutes)..." : "Starting the studio's engine...");
      const res = d.resources ?? resourcesFor(os.cpus().length, os.totalmem());
      const started = await colima(e, colimaStartArgs(profile, d.home, mp.mounts, res), { inherit: true });
      if (!started.ok) throw new Error(`the engine didn't start (colima ${started.err || "failed"}): colima status --profile ${profile} with COLIMA_HOME=${c.home} says more`);
      const until = now() + (d.waitMs ?? 120_000);
      while (!(await answers())) {
        if (now() >= until) throw new Error("the engine started but docker doesn't answer in it yet: run ggd host up again");
        await sleep(d.pollMs ?? 2_000);
      }
      const gone = await missingInside(mp.mounts);
      if (gone.length) throw new Error(`the engine started without ${gone.join(", ")}: the studio would see them empty, so it isn't started`);
    },
  };
}
