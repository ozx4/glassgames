// "The GlassGames service": the bridge process also keeps the shared studio's container up, while `ggd host up` has
// said it should be (the host state's `enabled`, which `ggd host down` clears). Every minute it checks that Docker is
// reachable and the container runs; a stopped one is started, a missing one is made again from the saved settings
// (the same `runArgs` `ggd host up` uses). Each action is one log line, and no line carries a secret: the
// settings hold paths, never a key or token. It also looks at pending invites (host_invite.ts), at most every two minutes
// and only when some are pending and a key file is kept; an accepted one is added to the people and applied, which
// restarts the container (the log line says so).
import fs from "node:fs";
import { CONTAINER, decide, parseInspect, runArgs, type Observed } from "./host_core.ts";
import os from "node:os";
import { bindSources } from "./engine.ts";
import { makeEngineManager, type EngineManager } from "./engine_manage.ts";
import { firstLine, makeRun, type Run } from "./host_run.ts";
import { inviteTick } from "./host_invite.ts";
import { hostDir, readState, recordedEngine, type HostState } from "./host_state.ts";
import { realFetch, type Fetch } from "./setup_tailscale.ts";

export interface SupervisorDeps {
  run: Run;
  /** The container engine (src/engine.ts): GlassGames' own is started here when it isn't running (after a restart, a `colima stop`). */
  engine?: EngineManager;
  state: () => HostState;
  log: (line: string) => void;
  /** What is at a path: tests fake it. */
  kind?: (p: string) => "file" | "dir" | "none";
  /** The last waiting note logged: the same one every minute is one line, not sixty an hour. */
  memo?: { note?: string };
}

/** Gather what the decision needs; Docker is asked only while the host is meant to be up. */
async function observe(d: SupervisorDeps, s: HostState): Promise<Observed> {
  const base: Observed = { engineManaged: d.engine?.engine().managed === true, enabled: s.enabled, hasRun: !!s.run, dockerUp: false, container: "missing", imageThere: false };
  if (!s.enabled) return base;
  base.dockerUp = (await d.run("docker", ["info", "--format", "{{.ServerVersion}}"], { timeoutMs: 15_000 })).ok;
  if (!base.dockerUp) return base;
  const inspect = await d.run("docker", ["inspect", "--type", "container", CONTAINER], { timeoutMs: 15_000 });
  base.container = inspect.ok ? parseInspect(inspect.out).state : "missing";
  if (base.container === "missing" && s.run) base.imageThere = (await d.run("docker", ["image", "inspect", s.run.image], { timeoutMs: 15_000 })).ok;
  return base;
}

/** One check. Returns the line it logged, if any (for tests). */
export async function tick(d: SupervisorDeps, again = true): Promise<string | undefined> {
  const s = d.state();
  const todo = decide(await observe(d, s));
  // `ggd host down` may have landed while Docker was being asked: act only if the host is still meant to be up.
  if (todo.action !== "none" && !d.state().enabled) return undefined;
  if (todo.action === "engine") {
    if (todo.note !== d.memo?.note) d.log(`host: ${todo.note}`);
    if (d.memo) d.memo.note = undefined;
    let result: string;
    try {
      // The folders the container binds, from the saved settings: the VM is started sharing them.
      await d.engine!.start(s.run ? bindSources(s.run) : [], (l) => d.log(`host: engine: ${l}`));
      result = "engine started";
    } catch (e) {
      result = `engine start failed: ${firstLine((e as Error).message)}`;
    }
    d.log(`host: ${result}`);
    // A Podman machine doesn't bring containers back when it starts (its restart service is off): start the container in
    // this same check, so a sign-in costs one tick, not two. Colima's VM restarts its containers itself, as before.
    if (again && result === "engine started" && d.engine!.engine().kind === "podman") return (await tick(d, false)) ?? result;
    return result;
  }
  if (todo.action === "none") {
    if (todo.note !== d.memo?.note) {
      if (todo.note) d.log(`host: ${todo.note}`);
      if (d.memo) d.memo.note = todo.note;
    }
    return todo.note;
  }
  if (todo.note) d.log(`host: ${todo.note}`);
  if (d.memo) d.memo.note = undefined;
  let result: string;
  if (todo.action === "start") {
    const r = await d.run("docker", ["start", CONTAINER], { timeoutMs: 60_000 });
    result = r.ok ? "started" : `start failed: ${firstLine(r.err)}`;
  } else result = await create(d, s);
  d.log(`host: ${result}`);
  return result;
}

const kindOf = (p: string): "file" | "dir" | "none" => {
  const st = fs.statSync(p, { throwIfNoEntry: false });
  return !st ? "none" : st.isDirectory() ? "dir" : st.isFile() ? "file" : "none";
};

async function create(d: SupervisorDeps, s: HostState): Promise<string> {
  const kind = d.kind ?? kindOf;
  let args: string[];
  try {
    args = runArgs(s.run!);
  } catch (e) {
    return `can't make it: ${(e as Error).message}`;
  }
  // Docker makes a missing mount source itself, as root: an empty folder where a file belongs, or a root-owned mirror
  // or socket folder the bridge (running as the owner) can no longer write. So every source must already be there.
  const r0 = s.run!;
  const files = [r0.hubJson, r0.tokenFile, ...(r0.authKeyFile ? [r0.authKeyFile] : [])].filter((f) => kind(f) !== "file");
  const dirs = [r0.mirrorRoot, ...(r0.socketDir ? [r0.socketDir] : [])].filter((f) => kind(f) !== "dir");
  const need = [...files, ...dirs];
  if (need.length) return `can't make it: ${need.join(", ")} is missing; run ggd host up`;
  // A managed engine's VM shows a folder it wasn't given as an empty one: never make the container on that.
  const unseen = (await d.engine?.missingInside([r0.mirrorRoot, r0.hubJson, r0.tokenFile, ...(r0.authKeyFile ? [r0.authKeyFile] : [])])) ?? [];
  if (unseen.length) return `can't make it: the engine can't see ${unseen.join(", ")}; run ggd host up`;
  const r = await d.run("docker", args, { timeoutMs: 120_000 });
  return r.ok ? "made again" : `make failed: ${firstLine(r.err)}`;
}

/** Start checking every minute (the bridge's main calls this). One check at a time; never throws. */
export function startSupervisor(o: { intervalMs?: number; run?: Run; log?: (l: string) => void; dir?: string; fetch?: Fetch; config?: string; now?: () => number } = {}): NodeJS.Timeout {
  const dir = o.dir ?? hostDir();
  const log = o.log ?? ((l: string) => console.log(l));
  // The engine is read from the host state on every call: `ggd host up` may have recorded another one since.
  let engine!: EngineManager;
  const run = o.run ?? makeRun(() => engine.engine());
  engine = makeEngineManager({ platform: process.platform, home: os.homedir(), env: process.env, run, recorded: () => recordedEngine(dir) });
  const d: SupervisorDeps = { run, ...(o.run ? {} : { engine }), state: () => readState(dir), log };
  // An accepted invite goes through the same code `ggd host people add` uses (loaded when first needed: host.ts reaches the bridge).
  const invites = { memo: {} as { at?: number; note?: string } };
  const lookAtInvites = (): Promise<void> =>
    inviteTick({
      dir, fetch: o.fetch ?? realFetch, now: o.now ?? Date.now, memo: invites.memo, log,
      apply: async (s) => {
        const { applyPeople } = await import("./host.ts");
        if (!o.config) throw new Error("the service doesn't know hub.json's path");
        await applyPeople({ run, out: (l) => log(`host: ${l}`) }, { config: o.config }, dir, s, false);
      },
    });
  let busy = false;
  const memo = {};
  // After a failed start or make, wait longer each time (2, 4, 8... up to 16 checks): a container that can't come up
  // isn't hammered every minute, and the log doesn't fill.
  let failures = 0;
  let skip = 0;
  const once = async () => {
    if (busy) return;
    busy = true;
    try {
      if (skip > 0) skip--;
      else {
        try {
          // The same waiting note every minute is one line, not sixty an hour.
          const result = await tick({ ...d, memo });
          if (result && /failed|can't make it/.test(result)) skip = Math.min(16, 2 ** ++failures) - 1;
          else if (result) failures = 0;
        } catch (e) {
          log(`host: check failed: ${firstLine((e as Error).message)}`);
        }
      }
      await lookAtInvites(); // never throws
    } finally {
      busy = false;
    }
  };
  void once();
  return setInterval(() => void once(), o.intervalMs ?? 60_000).unref();
}
