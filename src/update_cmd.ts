// `ggd update`: the command around src/update.ts, with the studio and the bridge service.
//
//   ggd update [--check] [--yes] [--json] [--rollback]   update ggd in place (--check: only look; --rollback: the version before)
//   ggd update --auto                                    what the apps run: install only if the settings say so and nobody is connected
//   ggd update app [--json]                              download and verify the app's update and leave it staged (the apps replace themselves)
//   ggd update settings [--auto-check on|off] [--auto-install on|off] [--json]
//
// Options are read here, not by cli.ts's parser, which would take `--check` for a flag that has a value.
import path from "node:path";
import {
  APPLE_TEAM, assetNames, availability, cachedAvailability, cleanAside, compareVersions, dirsFor, effectiveSettings, fetchLatest, installKind, installRelease, platformCheck, readPrevious, readSettings, realFsx, Refused, rollback, stageApp,
  writeSettings, writeSkip, type Arch, type Availability, type Dirs, type Env, type Exec, type Fsx, type InstallKind, type Net, type PlatformCheck, type Settings, type Trust, type VersionOf,
} from "./update.ts";

/** The studio on this computer, as the update needs it. */
export interface StudioHost {
  /** This computer hosts a studio (ggd host up has been run). */
  hosting(): boolean;
  /** Who is in the studio now by presence's names; undefined when it can't be told (the container isn't reachable). */
  connected(): Promise<string[] | undefined>;
  /** The new ggd's `host up`: rebuilds the studio container, keeping its volumes. Exit code. */
  up(): Promise<number>;
}

export interface CmdDeps {
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  arch: Arch;
  home: string;
  /** The running ggd file. */
  exePath: string;
  packaged: boolean;
  current: string;
  now: () => number;
  out: (line: string) => void;
  net: Net;
  trust: Trust;
  base: string;
  tmpRoot: string;
  exec: Exec;
  versionOf: VersionOf;
  /** Where state and settings live; the default is by platform and home (tests name a temp folder). */
  dirs?: Dirs;
  /** Overrides the platform check (tests); the default is the real one for this platform. */
  check?: PlatformCheck;
  fsx?: Fsx;
  interactive: boolean;
  ask: (question: string) => Promise<string>;
  studio: StudioHost;
  /** Restart the bridge service so it runs the new file. */
  restartBridge: () => "restarted" | "not installed";
}

interface Args {
  sub?: "app" | "settings";
  check: boolean;
  yes: boolean;
  json: boolean;
  rollback: boolean;
  auto: boolean;
  ifDue: boolean;
  autoCheck?: boolean;
  autoInstall?: boolean;
}

const onOff = (v: string | undefined, flag: string): boolean => {
  if (v === "on" || v === "true" || v === "yes") return true;
  if (v === "off" || v === "false" || v === "no") return false;
  throw new Error(`${flag} takes on or off`);
};

export function parseUpdateArgs(argv: string[]): Args {
  const a: Args = { check: false, yes: false, json: false, rollback: false, auto: false, ifDue: false };
  for (let i = 0; i < argv.length; i++) {
    const x = argv[i];
    if (x === "app" || x === "settings") a.sub = x;
    else if (x === "--check") a.check = true;
    else if (x === "--yes" || x === "-y") a.yes = true;
    else if (x === "--json") a.json = true;
    else if (x === "--rollback") a.rollback = true;
    else if (x === "--auto") a.auto = true;
    else if (x === "--if-due") a.ifDue = true;
    else if (x === "--auto-check") a.autoCheck = onOff(argv[++i], x);
    else if (x === "--auto-install") a.autoInstall = onOff(argv[++i], x);
    else if (x.startsWith("--auto-check=")) a.autoCheck = onOff(x.split("=")[1], "--auto-check");
    else if (x.startsWith("--auto-install=")) a.autoInstall = onOff(x.split("=")[1], "--auto-install");
    else throw new Error(`ggd update doesn't know ${x} (ggd update [--check] [--yes] [--json] [--rollback] | app | settings)`);
  }
  return a;
}

/** The names in the studio's presence files (the container's /data/presence), keeping the ones seen in the last 20 seconds. */
export function parsePresence(text: string, now: number): string[] {
  const names = new Set<string>();
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const p = JSON.parse(line) as { name?: unknown; login?: unknown; at?: unknown };
      if (typeof p.at !== "number" || now - p.at > 20_000) continue;
      const n = typeof p.name === "string" && p.name ? p.name : typeof p.login === "string" ? p.login : "someone";
      names.add(n.replace(/[^\w .@+-]/g, "").slice(0, 30) || "someone");
    } catch {
      // A file being written.
    }
  }
  return [...names].sort();
}

const people = (names: string[]): string => (names.length === 0 ? "nobody" : names.length <= 4 ? names.join(", ") : `${names.slice(0, 4).join(", ")} and ${names.length - 4} more`);

export async function updateCommand(argv: string[], d: CmdDeps): Promise<number> {
  const a = parseUpdateArgs(argv);
  const dirs = d.dirs ?? dirsFor(d.platform, d.home, d.env);
  const settings = readSettings(dirs);
  const env: Env = { trust: d.trust, base: d.base, net: d.net, tmpRoot: d.tmpRoot };
  const kind = installKind({ packaged: d.packaged, platform: d.platform, exePath: d.exePath });
  const say = (l: string) => {
    if (!a.json) d.out(l);
  };
  const fail = (message: string, code = 1): number => {
    if (a.json) d.out(JSON.stringify({ ok: false, error: message }));
    else d.out(message);
    return code;
  };
  const json = (o: Record<string, unknown>): void => {
    if (a.json) d.out(JSON.stringify({ ok: true, ...o }));
  };
  try {
    if (a.sub === "settings") return settingsCommand(a, d, dirs, settings);
    if (d.platform === "win32") cleanAside(d.fsx ?? realFsx, d.exePath);
    if (a.sub === "app") return await appCommand(a, d, dirs, env, settings, say, json);
    if (a.rollback) return await rollbackCommand(a, d, dirs, kind, say, json);
    const found = await availability({ env, dirs, current: d.current, settings, process: d.env, now: d.now(), force: !(a.auto || a.ifDue) });
    const eff = effectiveSettings(settings, d.env);
    const base = { current: d.current, installKind: kind, available: found.available, source: found.source, ...(found.latest ? { latest: found.latest.version, notes: found.latest.notes, notesUrl: found.latest.notesUrl } : {}), ...(found.checkedAt ? { checkedAt: found.checkedAt } : {}), hosting: d.studio.hosting() };
    if (found.source === "failed" && !a.auto && !a.ifDue) return fail(`Couldn't look for a new version (${found.error ?? "no answer"}). Check the network and try again.`);
    if (a.check || a.ifDue) {
      json({ ...base, ...(found.error ? { error: found.error } : {}) });
      say(describe(found, kind));
      return 0;
    }
    if (!found.available) {
      json({ ...base, updated: false });
      say(found.latest && compareVersions(d.current, found.latest.version) === 1 ? `ggd ${d.current} is newer than the latest release (${found.latest.version}): nothing to do.` : `ggd ${d.current} is up to date.`);
      return 0;
    }
    const latest = found.latest!;
    if (kind === "source") return fail(`This ggd runs from a source checkout: update it with git pull. (GlassGames ${latest.version} is available.)`);
    if (kind === "app") {
      json({ ...base, updated: false, reason: "app" });
      say(`GlassGames ${latest.version} is available. This ggd is part of the GlassGames app, which updates it: open GlassGames and use its Update button. (ggd doesn't replace files inside a signed app.)`);
      return 0;
    }
    if (a.auto && !eff.autoInstall) {
      json({ ...base, updated: false, reason: "auto-install is off" });
      say(describe(found, kind));
      return 0;
    }
    // The studio's people: asked before the update starts, so an automatic one can decide on the same answer.
    const hosting = d.studio.hosting();
    const connected = hosting ? await d.studio.connected() : [];
    if (a.auto && hosting && (connected === undefined || connected.length > 0)) {
      json({ ...base, updated: false, reason: connected === undefined ? "can't tell who is connected" : "people are connected" });
      say(`GlassGames ${latest.version} is available; not installing automatically while ${connected === undefined ? "it can't be told whether anyone is connected" : `${people(connected)} ${connected.length === 1 ? "is" : "are"} connected`}.`);
      return 0;
    }
    say(`Updating ggd ${d.current} to ${latest.version}...`);
    const release = await fetchLatest(env);
    if (release.version !== latest.version) throw new Refused(`the release changed while checking (${latest.version}, then ${release.version}): run ggd update again`);
    let lastStep = -1;
    const result = await installRelease(
      {
        env, dirs, platform: d.platform, arch: d.arch, exePath: d.exePath, current: d.current, check: d.check ?? platformCheck(d.trust, d.platform, d.exec, d.env), versionOf: d.versionOf, ...(d.fsx ? { fsx: d.fsx } : {}), now: d.now,
        onProgress: (done, total) => {
          if (!total) return;
          const step = Math.floor((done / total) * 4);
          if (step > lastStep) say(`  downloaded ${Math.round((done / total) * 100)}%`), (lastStep = step);
        },
      },
      release,
    );
    writeSkip(dirs, undefined);
    say(`ok  signature, checksum and ${d.platform === "darwin" ? `Developer ID (${APPLE_TEAM}) and notarization` : d.platform === "win32" ? "Authenticode" : "version"} checked`);
    say(`ok  ggd is now ${result.to} (the previous ${result.from} is kept: ggd update --rollback)`);
    const after = await afterInstall(a, d, connected, say);
    json({ ...base, updated: true, from: result.from, to: result.to, ...after });
    return after.studioFailed ? 1 : 0;
  } catch (e) {
    if (e instanceof Refused) return fail(e.message);
    const code = (e as { code?: string }).code;
    if (code === "EACCES" || code === "EPERM" || code === "EROFS") return fail(`ggd update: can't write next to ${d.exePath} (${code}). Nothing was changed. ggd was installed somewhere only an administrator can change: run the installer again (install.sh puts it in ~/.local/bin), or update it the way it was installed.`);
    return fail(`ggd update: ${(e as Error).message}`);
  }
}

function describe(f: Availability, kind: InstallKind): string {
  if (f.source === "disabled") return `ggd ${f.current}. Automatic update checks are off (ggd update --check looks anyway).`;
  if (!f.latest) return `ggd ${f.current}. No release is known yet (the last look ${f.error ? `failed: ${f.error}` : "found none"}).`;
  if (!f.available) return `ggd ${f.current} is up to date (latest release ${f.latest.version}).`;
  const how = kind === "app" ? "open GlassGames and use its Update button" : kind === "source" ? "git pull" : "ggd update";
  return `GlassGames ${f.latest.version} is available (you have ${f.current}): ${how}.${f.latest.notes ? `\n\nWhat's new:\n${f.latest.notes.trim().slice(0, 1500)}` : `\nWhat's new: ${f.latest.notesUrl}`}`;
}

/** After the file is replaced: the bridge service runs the new one, and a studio hosted here is rebuilt by it, with the people's leave. */
async function afterInstall(a: Args, d: CmdDeps, connected: string[] | undefined, say: (l: string) => void): Promise<{ bridge: string; studio: string; studioFailed?: boolean }> {
  let bridge = "not installed";
  try {
    bridge = d.restartBridge();
  } catch (e) {
    bridge = `couldn't restart (${(e as Error).message}): run ggd bridge install`;
  }
  say(bridge === "restarted" ? "ok  the bridge service runs the new ggd" : `bridge service: ${bridge}`);
  if (!d.studio.hosting()) return { bridge, studio: "not hosted here" };
  const who = connected === undefined ? "who is connected can't be told" : `${people(connected)} connected`;
  const go = async (): Promise<boolean> => {
    if (connected !== undefined && connected.length === 0) return true;
    if (a.yes) {
      say(`Rebuilding the shared studio now (--yes): ${connected === undefined ? "it can't be told who is connected, so anyone in it" : people(connected)} will be dropped briefly and can reconnect when it is back.`);
      return true;
    }
    if (d.interactive && !a.json && !a.auto) {
      const r = await d.ask(`The studio on this computer runs the older code. Rebuilding it drops everyone in it for a minute or so (${who}). Rebuild it now? [y/N] `);
      return /^y/i.test(r.trim());
    }
    return false;
  };
  if (!(await go())) {
    say(`The studio still runs the older code (${who}). When it suits: ggd host up (or ggd update --yes next time).`);
    return { bridge, studio: "older code kept (people connected or not asked)" };
  }
  say("Rebuilding the shared studio (ggd host up; its volumes stay)...");
  const code = await d.studio.up();
  if (code !== 0) {
    say("The studio rebuild failed: ggd host status says why; ggd update --rollback returns to the previous ggd.");
    return { bridge, studio: "rebuild failed", studioFailed: true };
  }
  return { bridge, studio: "rebuilt" };
}

async function rollbackCommand(a: Args, d: CmdDeps, dirs: Dirs, kind: InstallKind, say: (l: string) => void, json: (o: Record<string, unknown>) => void): Promise<number> {
  if (kind !== "standalone") throw new Refused(kind === "app" ? "This ggd is part of the GlassGames app: reinstall the version you want from its disk image or installer." : "This ggd runs from a source checkout: use git.");
  const prev = readPrevious(dirs);
  if (!prev) throw new Refused("There is no earlier version kept: nothing to roll back to.");
  const hosting = d.studio.hosting();
  const connected = hosting ? await d.studio.connected() : [];
  say(`Rolling ggd ${d.current} back to ${prev.version}...`);
  const r = await rollback({ dirs, platform: d.platform, arch: d.arch, exePath: d.exePath, current: d.current, versionOf: d.versionOf, ...(d.fsx ? { fsx: d.fsx } : {}), now: d.now });
  // The automatic check won't offer the version just left again; ggd update still installs it when asked.
  writeSkip(dirs, r.from);
  say(`ok  ggd is now ${r.to} (the ${r.from} is kept: ggd update --rollback goes forward again)`);
  const after = await afterInstall(a, d, connected, say);
  json({ rolledBack: true, from: r.from, to: r.to, ...after });
  return after.studioFailed ? 1 : 0;
}

async function appCommand(a: Args, d: CmdDeps, dirs: Dirs, env: Env, settings: Settings, say: (l: string) => void, json: (o: Record<string, unknown>) => void): Promise<number> {
  if (!assetNames({ platform: d.platform, arch: d.arch })?.app) throw new Refused(`There is no GlassGames app for ${d.platform}.`);
  const release = await fetchLatest(env);
  if (compareVersions(release.version, d.current) !== 1) {
    json({ available: false, current: d.current, latest: release.version, staged: null });
    say(`GlassGames ${d.current} is up to date (latest ${release.version}).`);
    return 0;
  }
  if (a.auto) {
    // The app's own automatic install: only with the setting on and nobody in a studio hosted here.
    const hosting = d.studio.hosting();
    const connected = hosting ? await d.studio.connected() : [];
    const why = !effectiveSettings(settings, d.env).autoInstall ? "auto-install is off" : connected === undefined ? "can't tell who is connected" : connected.length > 0 ? "people are connected" : undefined;
    if (why) {
      json({ available: true, current: d.current, latest: release.version, staged: null, reason: why, notes: release.notes, notesUrl: release.notesUrl });
      say(`GlassGames ${release.version} is available; not installing automatically (${why}).`);
      return 0;
    }
  }
  say(`Fetching GlassGames ${release.version}...`);
  const staged = await stageApp({ env, dirs, platform: d.platform, arch: d.arch, check: d.check ?? platformCheck(d.trust, d.platform, d.exec, d.env), exec: d.exec, now: d.now }, release, d.current);
  say(`ok  ${staged.kind === "mac-app" ? "GlassGames.app" : "the installer"} ${staged.version} is verified and staged at ${staged.path}`);
  json({ available: true, current: d.current, latest: release.version, kind: staged.kind, version: staged.version, staged: staged.path, notes: release.notes, notesUrl: release.notesUrl });
  return 0;
}

function settingsCommand(a: Args, d: CmdDeps, dirs: Dirs, settings: Settings): number {
  let s = settings;
  if (a.autoCheck !== undefined || a.autoInstall !== undefined) {
    s = { autoCheck: a.autoCheck ?? s.autoCheck, autoInstall: a.autoInstall ?? s.autoInstall };
    writeSettings(dirs, s);
  }
  const eff = effectiveSettings(s, d.env);
  if (a.json) d.out(JSON.stringify({ ok: true, ...s, effective: { autoCheck: eff.autoCheck, autoInstall: eff.autoInstall }, envOptOut: eff.envOptOut, file: path.join(dirs.config, "update.json") }));
  else {
    d.out(`Check for updates automatically:   ${s.autoCheck ? "on" : "off"}${eff.envOptOut ? " (GGD_NO_UPDATE_CHECK is set: off)" : ""}`);
    d.out(`Install updates automatically when nobody is connected:   ${s.autoInstall ? "on" : "off"}`);
    d.out("Change them: ggd update settings --auto-check on|off --auto-install on|off");
  }
  return 0;
}

/** For `ggd doctor` and the host status: the cache only, never the network. */
export function updateLine(d: { env: NodeJS.ProcessEnv; platform: NodeJS.Platform; home: string; current: string }): string | undefined {
  const f = cachedAvailability({ dirs: dirsFor(d.platform, d.home, d.env), current: d.current });
  return f.available && f.latest ? `GlassGames ${f.latest.version} is available (you have ${d.current}): ggd update` : undefined;
}

/** The real dependencies: this computer, the release location, and the studio through ggd host. */
export async function realUpdateDeps(): Promise<CmdDeps> {
  const os = await import("node:os");
  const fs = await import("node:fs");
  const { packaged, version } = await import("./self.ts");
  const { PRODUCTION, RELEASES, hostTarget, realExec, realNet, realVersionOf } = await import("./update.ts");
  const host = await import("./host.ts");
  const hostCore = await import("./host_core.ts");
  const { hostDir, readState } = await import("./host_state.ts");
  const svc = await import("./bridge_service.ts");
  const t = hostTarget();
  const hd = host.realDeps();
  return {
    env: process.env,
    platform: t.platform,
    arch: t.arch,
    home: os.homedir(),
    exePath: fs.realpathSync(process.execPath),
    packaged,
    current: version(),
    now: Date.now,
    out: (l) => console.log(l),
    net: realNet(),
    trust: PRODUCTION,
    base: RELEASES,
    tmpRoot: fs.mkdtempSync(path.join(os.tmpdir(), "ggd-update-")),
    exec: realExec,
    versionOf: realVersionOf,
    interactive: !!process.stdin.isTTY && !!process.stdout.isTTY,
    ask: hd.ask,
    restartBridge: () => svc.restart(),
    studio: {
      hosting: () => !!readState(hostDir()).run,
      connected: async () => {
        const r = await hd.run("docker", ["exec", hostCore.CONTAINER, "sh", "-c", "for f in $(find /data/presence -name '[0-9]*.json' -mmin -2 2>/dev/null); do cat \"$f\"; echo; done"], { timeoutMs: 20_000 });
        return r.ok ? parsePresence(r.out, Date.now()) : undefined;
      },
      // The NEW ggd (the file at this path now) does the rebuild: only it carries the new studio code.
      up: () => new Promise<number>((resolve) => {
        import("node:child_process").then(({ spawn }) => {
          const c = spawn(fs.realpathSync(process.execPath), ["host", "up"], { stdio: "inherit" });
          c.on("error", () => resolve(1));
          c.on("close", (code) => resolve(code ?? 1));
        }, () => resolve(1));
      }),
    },
  };
}

/** For `ggd doctor`: the daily look (the cache in between, nothing when the settings or GGD_NO_UPDATE_CHECK say no). */
export async function dailyUpdateLine(): Promise<string | undefined> {
  const deps = await realUpdateDeps();
  try {
    const dirs = dirsFor(deps.platform, deps.home, deps.env);
    const f = await availability({ env: { trust: deps.trust, base: deps.base, net: deps.net, tmpRoot: deps.tmpRoot }, dirs, current: deps.current, settings: readSettings(dirs), process: deps.env, now: deps.now() });
    return f.available && f.latest ? `update available: GlassGames ${f.latest.version} (you have ${deps.current}): ggd update` : undefined;
  } catch {
    return undefined;
  } finally {
    (await import("node:fs")).rmSync(deps.tmpRoot, { recursive: true, force: true });
  }
}
