import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { parseConfig, loadConfig } from "../src/config.ts";
import { buildArgs, buildStatus, windowsMountPath, containerCommand, containerConfig, decide, gameOf, joinLines, loginUrl, parseDevices, parseInspect, parsePeople, parseTailscale, policyLines, policySources, runArgs, runKey, type RunSettings } from "../src/host_core.ts";
import { hostCommand, type HostDeps } from "../src/host.ts";
import { dockerDesktopExe, dockerEnv, dockerPath, openCommand, type Run, type RunResult } from "../src/host_run.ts";
import { cleanDevices, hostDir, readState, writeState, type HostState } from "../src/host_state.ts";
import { tick } from "../src/host_supervisor.ts";

const SECRET = "tskey-auth-VERYSECRET123";

const ownerConfig = (extra: Record<string, unknown> = {}) =>
  parseConfig(
    {
      name: "Example Game Studio",
      localOwner: true,
      people: { "owner@github": "owner" },
      sources: [
        { id: "example-game", name: "Example Game", repo: "/Users/x/src/example-game", command: ["/Users/x/.dotnet/dotnet", "run", "--project", "{repo}/tools/Headless", "--", "manifest"], paths: ["tools", "art"] },
        { id: "other", repo: "/Users/x/src/unrelated", command: ["tool"] },
      ],
      project: { name: "Example", refs: ["repo:example-game"], phases: [] },
      work: { kind: "glasswitness-local", refs: ["repo:example-game"] },
      github: "example-org/example-game",
      ...extra,
    },
    "/Users/x/hub",
  );

const SETTINGS: RunSettings = { image: "glassgames:0.1.0", platform: "darwin", hostname: "glassgames", tags: [], port: 8791, mirrorRoot: "/m/hub-mirror", mirrorNames: ["example-game"], hubJson: "/h/hub.json", tokenFile: "/d/bridge.token" };

test("the container's config has the project's name, refs and phases and github (found live: without them the hosted studio's project tabs were empty), leaves out work and the owner's paths, and points the game's source at the mirror's checkout", () => {
  const project = { name: "Example", refs: ["repo:example-game"], phases: [{ id: "0", name: "Foundations" }], repo: "/Users/x/src/example-game", buildtime: { repo: "/Users/x/src/buildtime", language: "csharp" } };
  const out = containerConfig(ownerConfig({ project }), { people: { "a@github": "dev" }, hostname: "glassgames", platform: "darwin", port: 8791 });
  assert.deepEqual(Object.keys(out).sort(), ["dataDir", "github", "host", "hostnames", "localOwner", "name", "people", "port", "project", "shared", "sources"]);
  assert.deepEqual(out.project, { name: "Example", refs: ["repo:example-game"], phases: [{ id: "0", name: "Foundations" }] });
  assert.equal(out.github, "example-org/example-game");
  assert.ok(!JSON.stringify(out).includes("/Users/x"), "nothing from the owner's computer");
  assert.deepEqual(out.hostnames, ["glassgames", "localhost"]);
  assert.deepEqual(out.people, { "a@github": "dev" });
  assert.deepEqual(out.shared, { bridge: "http://host.docker.internal:8791", tokenFile: "/run/hub/bridge-token", live: ["127.0.0.1:7777"] });
  const sources = out.sources as { id: string; repo: string; command: string[]; paths?: string[] }[];
  assert.equal(sources.length, 1, "the unrelated source stays on the owner's computer");
  assert.equal(sources[0].repo, "/var/lib/hub/src/example-game");
  assert.deepEqual(sources[0].command, ["dotnet", "run", "--project", "{repo}/tools/Headless", "--", "manifest"]);
  assert.deepEqual(sources[0].paths, ["tools", "art"]);
  // The container's own loader accepts it, and it is a shared studio's (never localOwner).
  const loaded = parseConfig(out, "/");
  assert.equal(loaded.localOwner, false);
  assert.equal(loaded.dataDir, "/data");
  assert.deepEqual(loaded.project?.refs, ["repo:example-game"]);
  assert.equal(loaded.work, undefined, "the bridge serves the work");
});

test("on Linux the bridge is the socket; a host override sets a source's container command; github is required", () => {
  const cfg = ownerConfig({ hosting: { sources: { "example-game": ["dotnet", "x.dll"] }, toolchains: ["dotnet"], hostname: "studio-box", tags: ["tag:glassgames"] } });
  const out = containerConfig(cfg, { people: {}, hostname: "studio-box", platform: "linux", port: 8791 });
  assert.equal((out.shared as { bridge: string }).bridge, "unix:/run/bridge/bridge.sock");
  assert.deepEqual((out.sources as { command: string[] }[])[0].command, ["dotnet", "x.dll"]);
  assert.deepEqual({ ...cfg.hosting, sources: { ...cfg.hosting!.sources } }, { sources: { "example-game": ["dotnet", "x.dll"] }, toolchains: ["dotnet"], hostname: "studio-box", tags: ["tag:glassgames"] });
  assert.throws(() => containerConfig(parseConfig({ sources: [] }, "/"), { people: {}, hostname: "g", platform: "darwin", port: 8791 }), /github/);
  assert.deepEqual(containerCommand(["/usr/bin/env", "x"]), ["env", "x"]);
  assert.deepEqual(containerCommand(["dotnet"]), ["dotnet"]);
});

test("the hosting section is validated like the rest of hub.json", () => {
  for (const bad of [{ toolchains: ["cobol"] }, { hostname: "Bad Name" }, { tags: ["glassgames"] }, { sources: { x: [] } }, { nope: 1 }, []]) {
    assert.throws(() => parseConfig({ hosting: bad }, "/"), /hosting/, JSON.stringify(bad));
  }
});

test("docker run mirrors docker-compose.yml, and no secret is in it", () => {
  const args = runArgs({ ...SETTINGS, authKeyFile: "/h/ts-authkey", tags: ["tag:glassgames"] });
  const line = args.join(" ");
  assert.deepEqual(args.slice(0, 3), ["run", "-d", "--name"]);
  for (const want of [
    "--name glassgames-host", "--restart unless-stopped", "--cap-add NET_ADMIN", "--device /dev/net/tun",
    "--sysctl net.ipv6.conf.all.disable_ipv6=1", "--sysctl net.ipv6.conf.default.disable_ipv6=1", "--add-host host.docker.internal:host-gateway",
    "-e TS_HOSTNAME=glassgames", "-e HUB_WEB=0", "-e HUB_SYNC=example-game", "-e TS_TAGS=tag:glassgames",
    "-v glassgames-data:/data", "-v glassgames-tailscale:/var/lib/tailscale", "-v /m/hub-mirror:/mirror:ro",
    "-v /h/hub.json:/root/secrets/hub.json:ro", "-v /d/bridge.token:/root/secrets/bridge-token:ro", "-v /h/ts-authkey:/root/secrets/ts-authkey:ro",
  ]) assert.ok(line.includes(want), want);
  assert.equal(args.at(-1), "glassgames:0.1.0");
  // Secrets are files under /root/secrets: no key or token is an environment value, and the key's file is only a path.
  assert.ok(!args.some((a) => /KEY|TOKEN|SECRET/i.test(a.split("=")[0]) && a.includes("=") && !a.startsWith("--label")));
  assert.ok(!line.includes("/run/bridge"), "no socket folder on a Mac");
  assert.ok(!line.includes("BRIDGE_PORT"), "the default port needs no setting");
});

test("on Linux the socket folder is mounted read-only; another port reaches the firewall; the settings are checked", () => {
  const linux = runArgs({ ...SETTINGS, platform: "linux", socketDir: "/run/user/1000/glassgames", port: 9000 }).join(" ");
  assert.ok(linux.includes("-v /run/user/1000/glassgames:/run/bridge:ro"));
  assert.ok(linux.includes("-e BRIDGE_PORT=9000"));
  assert.throws(() => runArgs({ ...SETTINGS, platform: "linux" }), /socket/);
  assert.throws(() => runArgs({ ...SETTINGS, hubJson: "/h/a:b/hub.json" }), /colon/);
  assert.throws(() => runArgs({ ...SETTINGS, mirrorNames: ["../x"] }), /mirror name/);
  assert.throws(() => runArgs({ ...SETTINGS, tags: ["x"] }), /tag/);
  assert.throws(() => runArgs({ ...SETTINGS, image: "bad image" }), /image/);
});

test("the run key follows the settings, so a change recreates the container", () => {
  assert.equal(runKey(SETTINGS), runKey({ ...SETTINGS }));
  assert.notEqual(runKey(SETTINGS), runKey({ ...SETTINGS, hostname: "other" }));
  assert.notEqual(runKey(SETTINGS), runKey({ ...SETTINGS, image: "glassgames:0.2.0" }));
  assert.notEqual(runKey(SETTINGS), runKey({ ...SETTINGS, authKeyFile: "/h/ts-authkey" }));
});

test("the image builds from the source tree, with the host user's uid on Linux and the toolchains asked for", () => {
  const L = ["--label", "dev.glassgames.context=abc"];
  assert.deepEqual(buildArgs({ image: "glassgames:1", context: "/src", contextHash: "abc", platform: "darwin", uid: 501 }), ["build", "-t", "glassgames:1", ...L, "/src"]);
  assert.deepEqual(buildArgs({ image: "glassgames:1", context: "/src", contextHash: "abc", platform: "linux", uid: 1001, hosting: { toolchains: ["dotnet"] } }), ["build", "-t", "glassgames:1", ...L, "--build-arg", "STUDIO_UID=1001", "--build-arg", "DOTNET=1", "/src"]);
  assert.throws(() => buildArgs({ image: "x", context: "/s", contextHash: "abc", platform: "linux", uid: 0 }), /uid/);
});

test("the supervisor decides: nothing when off, wait for Docker, start a stopped container, make a missing one", () => {
  const base = { enabled: true, hasRun: true, dockerUp: true, container: "running" as const, imageThere: true };
  assert.equal(decide({ ...base, enabled: false, container: "missing", dockerUp: false }).action, "none");
  assert.equal(decide({ ...base, enabled: false }).note, undefined);
  assert.deepEqual(decide({ ...base, dockerUp: false }), { action: "none", note: "docker isn't reachable: waiting" });
  assert.equal(decide(base).action, "none");
  assert.equal(decide({ ...base, container: "stopped" }).action, "start");
  assert.equal(decide({ ...base, container: "missing" }).action, "create");
  assert.equal(decide({ ...base, container: "missing", imageThere: false }).action, "none");
  assert.match(decide({ ...base, container: "missing", hasRun: false }).note!, /ggd host up/);
});

function fakeDocker(state: { container?: { status: string; key: string; image: string; id: string; context?: string }; imageId?: string; docker?: boolean; built?: string }) {
  const calls: string[][] = [];
  const run: Run = async (cmd, args): Promise<RunResult> => {
    calls.push([cmd, ...args]);
    const ok = (out = ""): RunResult => ({ ok: true, out, err: "" });
    const fail = (err: string): RunResult => ({ ok: false, out: "", err });
    if (cmd !== "docker") return ok();
    if (args[0] === "info") return state.docker === false ? fail("Cannot connect") : ok("28");
    if (args[0] === "inspect") return state.container ? ok(JSON.stringify([{ State: { Status: state.container.status, StartedAt: "2026-12-10T10:00:00Z" }, Config: { Image: state.container.image, Labels: { "dev.glassgames.run": state.container.key, ...(state.container.context ? { "dev.glassgames.context": state.container.context } : {}) } }, Image: state.container.id }])) : fail("No such object");
    if (args[0] === "build") return (state.built = args[args.indexOf("--label") + 1].split("=")[1]), ok();
    if (args[0] === "image") return state.imageId ? ok(`${state.imageId}\n`) : fail("none");
    if (args[0] === "run") {
      const key = args[args.indexOf("--label") + 1].split("=")[1];
      state.container = { status: "running", key, image: args.at(-1)!, id: state.imageId ?? "", ...(state.built ? { context: state.built } : {}) };
      return ok("abc");
    }
    if (args[0] === "start") return state.container ? ((state.container.status = "running"), ok()) : fail("no such container");
    if (args[0] === "stop") return state.container ? ((state.container.status = "exited"), ok()) : fail("no such container");
    if (args[0] === "rm") return ((state.container = undefined), ok());
    return ok();
  };
  return { calls, run };
}

test("a tick starts a stopped container, makes a missing one from the saved settings, and leaves a running one", async () => {
  const run = { ...SETTINGS, hubJson: "/h/hub.json", tokenFile: "/d/bridge.token" };
  const s: HostState = { enabled: true, people: {}, run };
  const logs: string[] = [];
  const st = { container: { status: "exited", key: "k", image: run.image, id: "sha256:1" }, imageId: "sha256:1" } as Parameters<typeof fakeDocker>[0];
  const f = fakeDocker(st);
  const base = { run: f.run, state: () => s, log: (l: string) => logs.push(l), kind: (p: string) => (p === "/m" || p.endsWith("hub-mirror") ? ("dir" as const) : ("file" as const)) };
  assert.equal(await tick(base), "started");
  assert.ok(f.calls.some((c) => c.join(" ") === `docker start glassgames-host`));
  const before = f.calls.length;
  await tick(base);
  assert.ok(!f.calls.slice(before).some((c) => ["start", "run"].includes(c[1])), "a running container is left alone");
  st.container = undefined;
  assert.equal(await tick(base), "made again");
  assert.deepEqual(f.calls.find((c) => c[1] === "run")!.slice(1), runArgs(run), "the same arguments ggd host up uses");
  assert.deepEqual(logs, ["host: glassgames-host is stopped: starting it", "host: started", "host: glassgames-host is missing: making it again", "host: made again"]);
  // A missing file would be made by Docker as a folder: it isn't run.
  st.container = undefined;
  assert.match((await tick({ ...base, kind: (p: string) => (p === "/h/hub.json" ? "none" : base.kind(p)) }))!, /hub\.json is missing/);
  // Nor a folder Docker would make root-owned: the mirror (or, on Linux, the bridge's socket folder) must be there.
  assert.match((await tick({ ...base, kind: (p: string) => (p === "/m/hub-mirror" ? "none" : base.kind(p)) }))!, /hub-mirror is missing/);
  // A folder where a file belongs is refused too.
  assert.match((await tick({ ...base, kind: (p: string) => (p === "/d/bridge.token" ? "dir" : base.kind(p)) }))!, /bridge\.token is missing/);
  assert.ok(!f.calls.slice(-3).some((c) => c[1] === "run"));
});

test("a tick that finds the host switched off while it asked Docker does nothing", async () => {
  const run = { ...SETTINGS };
  let on = true;
  const f = fakeDocker({ container: { status: "exited", key: "k", image: run.image, id: "sha256:1" }, imageId: "sha256:1" } as Parameters<typeof fakeDocker>[0]);
  const runSpy: typeof f.run = async (cmd, args, o) => {
    if (args[0] === "inspect") on = false; // `ggd host down` lands here
    return f.run(cmd, args, o);
  };
  await tick({ run: runSpy, state: () => ({ enabled: on, people: {}, run }), log: () => undefined, kind: () => "file" });
  assert.ok(!f.calls.some((c) => c[1] === "start"), "a container just stopped by ggd host down isn't started again");
});

test("a tick does nothing, and asks Docker nothing, while the host is off; Docker down is said once", async () => {
  const f = fakeDocker({ docker: false });
  const logs: string[] = [];
  const memo = {};
  await tick({ run: f.run, state: () => ({ enabled: false, people: {} }), log: (l) => logs.push(l), memo });
  assert.equal(f.calls.length, 0);
  const on = { run: f.run, state: () => ({ enabled: true, people: {}, run: SETTINGS }), log: (l: string) => logs.push(l), memo };
  await tick(on);
  await tick(on);
  assert.deepEqual(logs, ["host: docker isn't reachable: waiting"]);
});

test("docker inspect, tailscale status and the sign-in link are read for what they say", () => {
  assert.deepEqual(parseInspect("[]"), { state: "missing" });
  assert.deepEqual(parseInspect("not json"), { state: "missing" });
  const c = parseInspect(JSON.stringify([{ State: { Status: "running", StartedAt: "t" }, Config: { Image: "glassgames:0.1.0", Labels: { "dev.glassgames.run": "abc" } }, Image: "sha256:9" }]));
  assert.deepEqual(c, { state: "running", startedAt: "t", image: "glassgames:0.1.0", imageId: "sha256:9", key: "abc" });
  assert.equal(parseInspect(JSON.stringify([{ State: { Status: "exited" } }])).state, "stopped");
  assert.equal(parseInspect(JSON.stringify([{ State: { Status: "restarting" } }])).state, "running");

  assert.deepEqual(parseTailscale(JSON.stringify({ BackendState: "Running", Self: { Online: true, DNSName: "glassgames.tail1.ts.net." } })), { backend: "Running", online: true, loginNeeded: false, dnsName: "glassgames.tail1.ts.net" });
  const login = parseTailscale(JSON.stringify({ BackendState: "NeedsLogin", AuthURL: "https://login.tailscale.com/a/abc123" }))!;
  assert.equal(login.loginNeeded, true);
  assert.equal(login.online, false);
  assert.equal(login.authUrl, "https://login.tailscale.com/a/abc123");
  assert.equal(parseTailscale(JSON.stringify({ BackendState: "NeedsLogin", AuthURL: "javascript:alert(1)" }))!.authUrl, undefined);
  assert.equal(parseTailscale("Logged out."), undefined);

  const log = "starting\nTo authenticate, visit:\n\n\thttps://login.tailscale.com/a/old111\n...\nTo authenticate, visit:\n\n\thttps://login.tailscale.com/a/new222\n";
  assert.equal(loginUrl(log), "https://login.tailscale.com/a/new222", "the newest link");
  assert.equal(loginUrl("To authenticate, visit: http://evil"), undefined);
  // Only Tailscale's own sign-in page, and nothing unprintable: the link is printed, then opened.
  assert.equal(loginUrl("To authenticate, visit: https://evil.example/a/1"), undefined);
  assert.equal(loginUrl("To authenticate, visit: https://login.tailscale.com/a/1\x1b]52;c;x\x07"), undefined);
  assert.equal(loginUrl("To authenticate, visit: https://login.tailscale.com.evil.example/a/1"), undefined);
  assert.equal(loginUrl("nothing here"), undefined);
});

test("the status is one line per part, then ok or what to do, and the same for scripts", () => {
  const input = {
    service: { running: true, answers: true, where: "127.0.0.1:8791", loaded: "running" },
    docker: { up: true },
    container: { state: "running" as const, startedAt: "2026-12-10T10:00:00Z", image: "glassgames:0.1.0" },
    tailscale: { backend: "Running", online: true, loginNeeded: false, dnsName: "glassgames.tail1.ts.net" },
    mirror: { github: "example-org/example-game", sha: "b0a17df1234", at: Date.parse("2026-12-10T11:58:00Z") },
    people: 3,
    enabled: true,
    now: Date.parse("2026-12-10T12:00:00Z"),
  };
  const ok = buildStatus(input);
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.lines.map((l) => l.split(/\s+/)[0]), ["service", "docker", "container", "tailscale", "mirror", "people", "ok:"]);
  assert.match(ok.lines[2], /running for 2 h, image glassgames:0\.1\.0/);
  assert.match(ok.lines[4], /b0a17df \(2 min ago\)/);
  assert.match(ok.lines.at(-1)!, /ssh studio@glassgames\.tail1\.ts\.net/);
  assert.equal((ok.json.container as { version: string }).version, "0.1.0");

  const login = buildStatus({ ...input, tailscale: { backend: "NeedsLogin", online: false, loginNeeded: true, authUrl: "https://login.tailscale.com/a/x" } });
  assert.equal(login.ok, false);
  assert.match(login.lines.at(-1)!, /^not ok: ggd host up/);
  const down = buildStatus({ ...input, docker: { up: false }, container: { state: "missing" }, service: { ...input.service, running: false, loaded: "not installed", answers: false } });
  assert.match(down.lines[1], /not reachable/);
  assert.match(down.lines[2], /unknown/);
  // Nobody allowed yet is healthy: the host opens the studio on their own computer (found live, 2026-12-13).
  const nobody = buildStatus({ ...input, people: 0 });
  assert.equal(nobody.ok, true);
  assert.ok(nobody.lines.some((l) => /people\s+nobody may join yet \(ggd host people add LOGIN ROLE\)/.test(l)), nobody.lines.join("\n"));
});

test("the tailnet policy lines name the tag or the machine, and the people", () => {
  const tagged = policyLines({ hostname: "glassgames", tags: ["tag:glassgames"], sources: ["a@github"] }).join("\n");
  assert.match(tagged, /"dst": \["tag:glassgames"\]/);
  assert.match(tagged, /"users": \["studio"\]/);
  assert.match(tagged, /tagOwners/);
  assert.match(tagged, /acceptEnv/);
  assert.match(policyLines({ hostname: "box", tags: [], sources: [] }).join("\n"), /box/);
  assert.deepEqual(parsePeople("A@github=dev, b@github=viewer"), { "a@github": "dev", "b@github": "viewer" });
  assert.throws(() => parsePeople("a@github=boss"), /role/);
});

// ---------- the commands, against a fake Docker and a temp home ----------

function setup(opts: { container?: Parameters<typeof fakeDocker>[0]["container"]; tailscale?: "online" | "login" } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ggd-host-"));
  const data = path.join(home, "data");
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, "bridge.token"), "x".repeat(43), { mode: 0o600 });
  const configFile = path.join(home, "hub.json");
  fs.writeFileSync(configFile, JSON.stringify({ people: { "owner@github": "owner" }, sources: [{ id: "example-game", repo: path.join(home, "example-game"), command: ["/opt/dotnet", "run"] }], project: { refs: ["repo:example-game"], phases: [] }, github: "example-org/example-game", dataDir: data, hosting: { toolchains: ["dotnet"] } }));
  const dock = { container: opts.container, imageId: "sha256:img", docker: true } as Parameters<typeof fakeDocker>[0];
  const f = fakeDocker(dock);
  const opened: string[] = [];
  let tsState = opts.tailscale ?? "online";
  const run: Run = async (cmd, args, o) => {
    if (cmd === "docker" && args[0] === "exec") {
      f.calls.push([cmd, ...args]);
      return { ok: true, err: "", out: JSON.stringify(tsState === "online" ? { BackendState: "Running", Self: { Online: true, DNSName: "glassgames.tail1.ts.net." } } : { BackendState: "NeedsLogin" }) };
    }
    if (cmd === "docker" && args[0] === "logs") {
      f.calls.push([cmd, ...args]);
      tsState = "online"; // the person signs in after the link is read
      return { ok: true, err: "To authenticate, visit:\n\n\thttps://login.tailscale.com/a/zzz999\n", out: "" };
    }
    if (cmd === "open" || cmd === "xdg-open") opened.push(args[0]);
    return f.run(cmd, args, o);
  };
  const out: string[] = [];
  const time = { t: Date.parse("2026-12-10T12:00:00Z") };
  const deps: HostDeps = {
    run, fetch: async () => { throw new Error("no network in this test"); }, out: (l) => out.push(l), platform: "darwin", home, env: { XDG_CONFIG_HOME: path.join(home, "cfg") }, now: () => time.t, sleep: async (ms) => void (time.t += ms),
    tty: true, ask: async () => "", uid: 501, packaged: false, version: "0.1.0", context: { dir: () => "/src", hash: () => "h-current" }, mirrorRoot: path.join(home, "hub-mirror"),
    service: { ensure: async () => "installed", probe: async () => ({ loaded: "running", running: true, answers: true, where: "127.0.0.1:8791", logs: "log" }) },
    wait: { docker: 1000, service: 1000, login: 10_000, poll: 100 },
  };
  return { home, configFile, deps, f, dock, out, opened, dir: hostDir(deps.env, deps.home), set: (s: "online" | "login") => (tsState = s) };
}

test("host up makes the config, builds, runs, signs in through the link, and is idempotent", async () => {
  const t = setup({ tailscale: "login" });
  const keyFile = path.join(t.home, "key");
  fs.writeFileSync(keyFile, SECRET, { mode: 0o600 });
  assert.equal(await hostCommand(["up"], { config: t.configFile, authKeyFile: keyFile, tags: "tag:glassgames", people: "friend@github=dev" }, t.deps), 0, t.out.join("\n"));

  const dir = t.dir;
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  for (const f of ["state.json", "hub.json", "ts-authkey"]) assert.equal(fs.statSync(path.join(dir, f)).mode & 0o777, 0o600, f);
  assert.equal(fs.readFileSync(path.join(dir, "ts-authkey"), "utf8"), SECRET);
  const cfg = JSON.parse(fs.readFileSync(path.join(dir, "hub.json"), "utf8"));
  assert.deepEqual(cfg.people, { "friend@github": "dev" }, "what is passed wins over seeding from the owner's hub.json");
  assert.equal(cfg.sources[0].command[0], "dotnet");
  assert.equal(cfg.sources[0].repo, "/var/lib/hub/src/example-game");

  const state = readState(dir);
  assert.equal(state.enabled, true);
  assert.equal(state.run!.image, "glassgames:0.1.0");
  assert.deepEqual(state.run!.tags, ["tag:glassgames"]);
  assert.equal(state.run!.authKeyFile, path.join(dir, "ts-authkey"));

  const calls = t.f.calls.map((c) => c.join(" "));
  const build = t.f.calls.find((c) => c[1] === "build")!;
  assert.deepEqual(build.slice(1), ["build", "-t", "glassgames:0.1.0", "--label", "dev.glassgames.context=h-current", "--build-arg", "DOTNET=1", "/src"]);
  assert.equal(t.f.calls.filter((c) => c[1] === "run").length, 1);
  // The auth key is never an argument, and never in what was said.
  assert.ok(!calls.join("\n").includes(SECRET));
  assert.ok(!t.out.join("\n").includes(SECRET));
  assert.ok(!fs.readFileSync(path.join(dir, "state.json"), "utf8").includes(SECRET));
  // The link was shown and opened; the policy lines came last.
  assert.ok(t.out.some((l) => l.includes("https://login.tailscale.com/a/zzz999")));
  assert.deepEqual(t.opened, ["https://login.tailscale.com/a/zzz999"]);
  assert.match(t.out.join("\n"), /Tailscale policy/);

  // Again: nothing is built into a new container, and nothing is recreated or restarted.
  const first = t.f.calls.length;
  assert.equal(await hostCommand(["up"], { config: t.configFile }, t.deps), 0);
  const second = t.f.calls.slice(first).map((c) => c[1]);
  assert.ok(!second.some((c) => ["run", "stop", "rm", "restart", "start"].includes(c)), second.join(","));
  assert.equal(readState(dir).enabled, true);
});

test("policyDone quiets a tagged studio's policy lines; people add (a new person may need them) still prints them", async () => {
  const t = setup();
  assert.equal(await hostCommand(["up"], { config: t.configFile, policyDone: true, tags: "tag:glassgames" }, t.deps), 0, t.out.join("\n"));
  assert.ok(!/Tailscale policy|Add these yourself/.test(t.out.join("\n")), "setup already recorded the policy as done");
  assert.match(t.out.join("\n"), /ok:/, "the status still prints");
  t.out.length = 0;
  await hostCommand(["people", "add", "new@github", "dev"], { config: t.configFile, policyDone: true }, t.deps);
  assert.match(t.out.join("\n"), /Add these yourself/);
  // Without it, up prints them as before.
  const u = setup();
  await hostCommand(["up"], { config: u.configFile, tags: "tag:glassgames" }, u.deps);
  assert.match(u.out.join("\n"), /Add these yourself/);
  // An untagged studio (the default) is an ordinary machine on the tailnet: no policy, so nothing about one, ever.
  const v = setup();
  await hostCommand(["up"], { config: v.configFile }, v.deps);
  await hostCommand(["people", "add", "new@github", "dev"], { config: v.configFile }, v.deps);
  assert.doesNotMatch(v.out.join("\n"), /policy|Add these yourself|admin console/i);
});

test("host up keeps someone the service let in while it built (found by the independent read: up wrote the people it read minutes before)", async () => {
  const t = setup();
  await hostCommand(["up"], { config: t.configFile }, t.deps);
  const dir = t.dir;
  writeState(dir, { ...readState(dir), apiKeyFile: "/k/ts.key", invites: [{ id: "inv1", role: "dev", created: "" }, { id: "inv2", role: "viewer", created: "" }] });
  const inner = t.deps.run;
  const during: Run = async (cmd, args, o) => {
    if (cmd === "docker" && args[0] === "build") {
      // The service accepts invite inv1 while the image builds: adds the person, drops the entry, flags the policy.
      const s = readState(dir);
      writeState(dir, { ...s, people: { ...s.people, "late@example.com": "dev" }, invites: s.invites!.filter((i) => i.id !== "inv1"), policyDue: true });
    }
    return inner(cmd, args, o);
  };
  assert.equal(await hostCommand(["up"], { config: t.configFile }, { ...t.deps, run: during }), 0, t.out.join("\n"));
  const s = readState(dir);
  assert.equal(s.people["late@example.com"], "dev", "not lost");
  assert.deepEqual(s.invites?.map((i) => i.id), ["inv2"], "the dropped entry stays dropped");
  assert.equal(s.apiKeyFile, "/k/ts.key");
  assert.equal(s.policyDue, true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "hub.json"), "utf8")).people["late@example.com"], "dev", "the container's config has them too");
});

test("host up recreates the container when the image changed, and starts a stopped one", async () => {
  const t = setup();
  await hostCommand(["up"], { config: t.configFile }, t.deps);
  t.dock.imageId = "sha256:newer";
  const n = t.f.calls.length;
  await hostCommand(["up"], { config: t.configFile }, t.deps);
  const verbs = t.f.calls.slice(n).map((c) => c[1]);
  assert.ok(["stop", "rm", "run"].every((v) => verbs.includes(v)), verbs.join(","));
  t.dock.container!.status = "exited";
  const m = t.f.calls.length;
  await hostCommand(["up"], { config: t.configFile }, t.deps);
  assert.ok(t.f.calls.slice(m).some((c) => c[1] === "start"));
  assert.ok(!t.f.calls.slice(m).some((c) => c[1] === "run"));
});

test("host up starts Docker Desktop on a Mac and says so; on Linux it says how; packaged, it stops plainly", async () => {
  const t = setup();
  let up = false;
  const inner = t.deps.run;
  t.deps.run = async (cmd, args, o) => {
    if (cmd === "open" && args[0] === "-a") return (up = true), { ok: true, out: "", err: "" };
    if (cmd === "docker" && args[0] === "info" && !up) return { ok: false, out: "", err: "Cannot connect to the Docker daemon" };
    return inner(cmd, args, o);
  };
  assert.equal(await hostCommand(["up"], { config: t.configFile }, t.deps), 0, t.out.join("\n"));
  assert.match(t.out.join("\n"), /Start Docker Desktop when you sign in/);

  const l = setup();
  l.dock.docker = false;
  await assert.rejects(hostCommand(["up"], { config: l.configFile }, { ...l.deps, platform: "linux" }), /systemctl/);
  assert.ok(!l.f.calls.some((c) => c[0] === "open"));

});

test("a packaged host up builds from the extracted context, labelled with its hash, and pulls nothing", async () => {
  const p = setup();
  let extracted = 0;
  const deps: HostDeps = { ...p.deps, packaged: true, context: { dir: () => (extracted++, "/cache/context/h-packed"), hash: () => "h-packed" } };
  assert.equal(await hostCommand(["up"], { config: p.configFile }, deps), 0, p.out.join("\n"));
  const build = p.f.calls.find((c) => c[1] === "build")!;
  assert.equal(build.at(-1), "/cache/context/h-packed");
  assert.ok(build.join(" ").includes("--label dev.glassgames.context=h-packed"));
  assert.ok(!p.f.calls.some((c) => c[1] === "pull"));
  assert.equal(extracted, 1);
});

test("status says plainly when this ggd has no build context, instead of crashing", async () => {
  const t = setup();
  await hostCommand(["up"], { config: t.configFile }, t.deps);
  const broken: HostDeps = { ...t.deps, context: { dir: () => "/src", hash: () => { throw new Error("no asset"); } } };
  t.out.length = 0;
  assert.equal(await hostCommand(["status"], { config: t.configFile }, broken), 1);
  assert.match(t.out.join("\n"), /the build context is missing from this ggd/);
  t.out.length = 0;
  await hostCommand(["status"], { config: t.configFile, json: true }, broken);
  assert.match(JSON.parse(t.out.join("\n")).container.note, /missing from this ggd/);
});

test("host context prints the build context's folder and touches no Docker", async () => {
  const t = setup();
  assert.equal(await hostCommand(["context"], { config: t.configFile }, t.deps), 0);
  assert.deepEqual(t.out, ["/src"]);
  assert.equal(t.f.calls.length, 0);
});

test("status says when the studio runs older code, in the text and in --json; up updates it", async () => {
  const t = setup();
  await hostCommand(["up"], { config: t.configFile }, t.deps);
  t.out.length = 0;
  assert.equal(await hostCommand(["status"], { config: t.configFile }, t.deps), 0, t.out.join("\n"));
  assert.ok(!t.out.join("\n").includes("older GlassGames code"));
  // The code moves on: the running container's label no longer matches.
  const newer: HostDeps = { ...t.deps, context: { dir: () => "/src", hash: () => "h-newer" } };
  t.out.length = 0;
  assert.equal(await hostCommand(["status"], { config: t.configFile }, newer), 1);
  assert.match(t.out.join("\n"), /the studio runs older GlassGames code: ggd host up updates it/);
  t.out.length = 0;
  await hostCommand(["status"], { config: t.configFile, json: true }, newer);
  const j = JSON.parse(t.out.join("\n"));
  assert.equal(j.container.stale, true);
  assert.match(j.todo, /ggd host up/);
  // An image from before the label is older too.
  t.dock.container!.context = undefined;
  t.out.length = 0;
  assert.equal(await hostCommand(["status"], { config: t.configFile }, t.deps), 1);
  // Up with the newer code builds and recreates the container; then it is current.
  const rm = t.f.calls.length;
  t.dock.imageId = "sha256:img2";
  assert.equal(await hostCommand(["up"], { config: t.configFile }, newer), 0, t.out.join("\n"));
  assert.ok(t.f.calls.slice(rm).some((c) => c[1] === "run"));
  t.out.length = 0;
  assert.equal(await hostCommand(["status"], { config: t.configFile }, newer), 0, t.out.join("\n"));
});

const applied = (calls: string[][]) => calls.some((c) => c[0] === "docker" && c[1] === "exec" && c.join(" ").includes("install -o root -g studio -m 440 /root/secrets/hub.json /run/hub/hub.json"));

test("host people keep the list in the host state and apply it to a running studio without ending anyone's session", async () => {
  const t = setup();
  await hostCommand(["up"], { config: t.configFile }, t.deps);
  const n = t.f.calls.length;
  await hostCommand(["people", "add", "New@GitHub", "dev"], { config: t.configFile }, t.deps);
  assert.deepEqual(readState(t.dir).people, { "owner@github": "owner", "new@github": "dev" });
  assert.ok(applied(t.f.calls.slice(n)), "the new config is copied into the running studio");
  assert.ok(!t.f.calls.slice(n).some((c) => c[1] === "restart"), "and nobody's session ends");
  assert.ok(JSON.parse(fs.readFileSync(path.join(t.dir, "hub.json"), "utf8")).people["new@github"] === "dev");
  await hostCommand(["people", "remove", "new@github"], { config: t.configFile }, t.deps);
  assert.deepEqual(Object.keys(readState(t.dir).people), ["owner@github"]);
  await assert.rejects(hostCommand(["people", "remove", "nobody@github"], { config: t.configFile }, t.deps), /isn't in the list/);
  await assert.rejects(hostCommand(["people", "add", "x@github", "boss"], { config: t.configFile }, t.deps), /role/);
});

test("host down clears enabled before it stops; remove keeps the service and the volumes unless purged", async () => {
  const t = setup();
  await hostCommand(["up"], { config: t.configFile }, t.deps);
  const order: string[] = [];
  const inner = t.deps.run;
  t.deps.run = async (cmd, args, o) => {
    if (cmd === "docker" && args[0] === "stop") order.push(`stop (enabled=${readState(t.dir).enabled})`);
    return inner(cmd, args, o);
  };
  await hostCommand(["down"], { config: t.configFile }, t.deps);
  assert.deepEqual(order, ["stop (enabled=false)"]);
  assert.equal(readState(t.dir).enabled, false);

  const calls0 = t.f.calls.length;
  await hostCommand(["remove"], { config: t.configFile }, t.deps);
  const verbs = t.f.calls.slice(calls0).map((c) => c.slice(1, 3).join(" "));
  assert.ok(verbs.includes("rm glassgames-host"));
  assert.ok(!verbs.some((v) => v.startsWith("volume")), "volumes stay without --purge");
  assert.ok(!fs.existsSync(t.dir), "the host state is gone");
  assert.ok(!t.f.calls.some((c) => c[0] === "launchctl" || c[0] === "systemctl"), "the service is never touched");

  const p = setup();
  await hostCommand(["up"], { config: p.configFile }, p.deps);
  await hostCommand(["remove"], { config: p.configFile, purge: true }, p.deps);
  assert.deepEqual(p.f.calls.filter((c) => c[1] === "volume").map((c) => c[3]), ["glassgames-data", "glassgames-tailscale"]);
});

test("host status --json gives the same data, and says what to do when the container is missing", async () => {
  const t = setup();
  writeState(t.dir, { enabled: true, people: { "a@github": "dev" } });
  t.deps.service.probe = async () => ({ loaded: "running", running: true, answers: true, where: "127.0.0.1:8791", logs: "" });
  const lines = t.out;
  assert.equal(await hostCommand(["status"], { config: t.configFile }, t.deps), 1);
  assert.match(lines.join("\n"), /not ok: ggd host up/);
  lines.length = 0;
  await hostCommand(["status"], { config: t.configFile, json: true }, t.deps);
  const j = JSON.parse(lines.join("\n"));
  assert.equal(j.ok, false);
  assert.equal(j.container.state, "missing");
  assert.equal(j.people, 1);
});

test("the config the container gets from a real hub.json file loads", () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ggd-cfg-")), "hub.json");
  fs.writeFileSync(f, JSON.stringify({ sources: [], github: "o/r", project: { refs: ["repo:r"], phases: [] } }));
  assert.equal(loadConfig(f).github, "o/r");
});

test("the service finds docker on a Mac, and an unchanged service isn't restarted by host up", async () => {
  const svc = await import("../src/bridge_service.ts");
  assert.match(svc.plist({ node: "/n", config: "/c", port: 8791, home: "/h" }), /<key>PATH<\/key><string>[^<]*:\/Applications\/Docker\.app\/Contents\/Resources\/bin:/);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ggd-ensure-"));
  const calls: string[][] = [];
  const exec = (c: string, a: string[]) => (calls.push([c, ...a]), c === "launchctl" && a[0] === "print" ? "state = running" : "");
  const o = { config: "/x/hub.json", game: "r", port: 1, home, exec, platform: "darwin" as const };
  assert.equal(await svc.ensure(o), "installed");
  assert.ok(calls.some((c) => c[1] === "bootstrap"));
  calls.length = 0;
  assert.equal(await svc.ensure(o), "unchanged");
  assert.ok(!calls.some((c) => c[1] === "bootout" || c[1] === "bootstrap"));
  assert.equal(await svc.ensure({ ...o, config: "/y/hub.json" }), "installed", "a different definition is installed");
  fs.rmSync(home, { recursive: true, force: true });
});

test("the entrypoint signs in without a key (the link is in the log) and takes TS_TAGS; the key stays a file", () => {
  const sh = fs.readFileSync(path.join(import.meta.dirname, "../docker/entrypoint.sh"), "utf8");
  assert.match(sh, /--advertise-tags=\$\{TS_TAGS\}/);
  assert.match(sh, /--auth-key="file:\/root\/secrets\/ts-authkey"/);
  assert.ok(!/auth-key=\$|TS_AUTHKEY/.test(sh), "no key in an argument or environment variable");
  assert.match(sh, /tailscale up \$TS_UP 2>&1/);
});

test("the service reads the host state where ggd host up wrote it: the installing shell's XDG_CONFIG_HOME goes into its definition", async () => {
  const svc = await import("../src/bridge_service.ts");
  const o = { node: "/n", config: "/c/hub.json", port: 8791, home: "/home/me" };
  assert.match(svc.unit({ ...o, configHome: "/home/me/cfg" }), /^Environment="XDG_CONFIG_HOME=\/home\/me\/cfg"$/m);
  assert.match(svc.plist({ ...o, configHome: "/Users/me/cfg" }), /<key>XDG_CONFIG_HOME<\/key><string>\/Users\/me\/cfg<\/string>/);
  assert.doesNotMatch(svc.unit(o), /XDG_CONFIG_HOME/);
  // Docker Desktop's own folder comes before Homebrew's, which other admin accounts can write to.
  const p = svc.plist(o).match(/<key>PATH<\/key><string>([^<]+)/)![1].split(":");
  assert.ok(p.indexOf("/Applications/Docker.app/Contents/Resources/bin") < p.indexOf("/opt/homebrew/bin"));
});

// ---------- tagged devices (found live: a tailnet that tags its owner's Mac saw no person behind it) ----------

test("claimed devices reach the container's config for people in it, and the policy names their tags", () => {
  const cfg = ownerConfig();
  const o = { hostname: "glassgames", platform: "darwin" as const, port: 8791 };
  const c = containerConfig(cfg, { ...o, people: { "owner@github": "owner", "a@github": "dev" }, devices: { "tag:owner-mac": "owner@github", "tag:gone": "gone@github" } });
  assert.deepEqual(c.devices, { "tag:owner-mac": "owner@github" }, "a claim for someone not in people is left out");
  assert.deepEqual({ ...parseConfig(c, "/").devices }, { "tag:owner-mac": "owner@github" }, "the container's own loader takes it");
  assert.equal(containerConfig(cfg, { ...o, people: { "a@github": "dev" } }).devices, undefined);
  assert.deepEqual(policySources({ "owner@github": "owner", "a@github": "dev" }, { "tag:owner-mac": "owner@github", "tag:owner-device": "owner@github" }), ["tag:owner-device", "tag:owner-mac", "a@github"]);
  assert.deepEqual(policySources({ "a@github": "dev" }, undefined), ["a@github"]);
  const lines = policyLines({ hostname: "glassgames", tags: ["tag:glassgames"], sources: ["tag:owner-mac"] }).join("\n");
  assert.match(lines, /"ssh": \[\{ "action": "accept", "src": \["tag:owner-mac"\]/);
  assert.deepEqual(parseDevices("tag:Owner-Mac=Owner@GitHub, tag:b=b@github"), { "tag:owner-mac": "owner@github", "tag:b": "b@github" });
  assert.throws(() => parseDevices("owner-mac=owner@github"), /tag:owner-mac/);
  assert.throws(() => parseDevices("tag:owner-mac"), /login/);
});

test("host devices: kept in the host state, applied to a running container, gone with their person; never the studio's own tag", async () => {
  const t = setup();
  await hostCommand(["up"], { config: t.configFile, tags: "tag:glassgames" }, t.deps);
  const n = t.f.calls.length;
  await assert.rejects(hostCommand(["devices", "add", "tag:x", "nobody@github"], { config: t.configFile }, t.deps), /isn't among the people/);
  await assert.rejects(hostCommand(["devices", "add", "tag:GlassGames", "owner@github"], { config: t.configFile }, t.deps), /studio's own tag/);
  await assert.rejects(hostCommand(["devices", "add", "owner-mac", "owner@github"], { config: t.configFile }, t.deps), /tag:owner-mac/);
  t.out.length = 0;
  await hostCommand(["devices", "add", "tag:Owner-Mac", "Owner@GitHub"], { config: t.configFile }, t.deps);
  assert.deepEqual(readState(t.dir).devices, { "tag:owner-mac": "owner@github" });
  assert.ok(applied(t.f.calls.slice(n)) && !t.f.calls.slice(n).some((c) => c[1] === "restart"), "applied to the running studio, no restart");
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(t.dir, "hub.json"), "utf8")).devices, { "tag:owner-mac": "owner@github" });
  assert.match(t.out.join("\n"), /"src": \["tag:owner-mac"\]/, "the policy lines name the tag, not the login");
  t.out.length = 0;
  await hostCommand(["people", "list"], { config: t.configFile }, t.deps);
  assert.match(t.out.join("\n"), /owner@github\towner\ton devices tag:owner-mac/);
  await hostCommand(["people", "add", "a@github", "dev"], { config: t.configFile }, t.deps);
  await hostCommand(["devices", "add", "tag:a-laptop", "a@github"], { config: t.configFile }, t.deps);
  await hostCommand(["people", "remove", "a@github"], { config: t.configFile }, t.deps);
  assert.deepEqual(readState(t.dir).devices, { "tag:owner-mac": "owner@github" }, "their devices went with them");
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(t.dir, "hub.json"), "utf8")).devices, { "tag:owner-mac": "owner@github" });
  await hostCommand(["devices", "remove", "tag:owner-mac"], { config: t.configFile }, t.deps);
  assert.equal(readState(t.dir).devices, undefined);
  assert.equal(JSON.parse(fs.readFileSync(path.join(t.dir, "hub.json"), "utf8")).devices, undefined);
  await assert.rejects(hostCommand(["devices", "remove", "tag:owner-mac"], { config: t.configFile }, t.deps), /isn't claimed/);
  await hostCommand(["up"], { config: t.configFile, devices: "tag:owner-mac=owner@github" }, t.deps);
  assert.deepEqual(readState(t.dir).devices, { "tag:owner-mac": "owner@github" }, "host up takes --devices");
  await hostCommand(["up"], { config: t.configFile }, t.deps);
  assert.deepEqual(readState(t.dir).devices, { "tag:owner-mac": "owner@github" }, "and keeps them");
});

test("host up takes the claims in the owner's hub.json when it has none of its own, and refuses the studio's own tag", async () => {
  const t = setup();
  const j = JSON.parse(fs.readFileSync(t.configFile, "utf8"));
  fs.writeFileSync(t.configFile, JSON.stringify({ ...j, devices: { "tag:owner-mac": "owner@github" } }));
  await hostCommand(["up"], { config: t.configFile }, t.deps);
  assert.deepEqual(readState(t.dir).devices, { "tag:owner-mac": "owner@github" });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(t.dir, "hub.json"), "utf8")).devices, { "tag:owner-mac": "owner@github" });
  const u = setup();
  await assert.rejects(hostCommand(["up"], { config: u.configFile, tags: "tag:glassgames", devices: "tag:glassgames=owner@github" }, u.deps), /studio's own tag/);
});

test("claims kept in the host state are lowercased, and what is malformed is dropped (fewer get in, never more)", () => {
  assert.deepEqual(cleanDevices({ "tag:Owner-Mac": "Owner@GitHub", "tag:n": 7, "tag:x": "a@github", "TAG:X": "b@github" }), { "tag:owner-mac": "owner@github" });
  assert.equal(cleanDevices(["tag:x"]), undefined);
  assert.equal(cleanDevices("tag:x"), undefined);
  assert.equal(cleanDevices({}), undefined);
});

test("the studio's own tag is never claimed: not in any case from the state, not in the container's config, not past hub.json's hosting.tags", async () => {
  const cfg = ownerConfig();
  const c = containerConfig(cfg, { hostname: "glassgames", platform: "darwin", port: 8791, tags: ["tag:GlassGames"], people: { "owner@github": "owner" }, devices: { "tag:glassgames": "owner@github", "tag:owner-mac": "owner@github" } });
  assert.deepEqual(c.devices, { "tag:owner-mac": "owner@github" });
  const t = setup();
  await hostCommand(["up"], { config: t.configFile, tags: "tag:glassgames" }, t.deps);
  const raw = JSON.parse(fs.readFileSync(path.join(t.dir, "state.json"), "utf8"));
  fs.writeFileSync(path.join(t.dir, "state.json"), JSON.stringify({ ...raw, devices: { "tag:GlassGames": "owner@github" } }));
  await assert.rejects(hostCommand(["up"], { config: t.configFile }, t.deps), /studio's own tag/);
  const u = setup();
  const j = JSON.parse(fs.readFileSync(u.configFile, "utf8"));
  fs.writeFileSync(u.configFile, JSON.stringify({ ...j, hosting: { ...j.hosting, tags: ["tag:glassgames"] } }));
  await hostCommand(["people", "add", "owner@github", "owner"], { config: u.configFile }, u.deps);
  await assert.rejects(hostCommand(["devices", "add", "tag:glassgames", "owner@github"], { config: u.configFile }, u.deps), /studio's own tag/, "before host up has run");
});

test("a game without GitHub: the studio mirrors the host's own checkout, and co-devs are sent to a local workspace", () => {
  const cfg = parseConfig({ sources: [{ id: "w", repo: "/home/a/GlassGames/workspace-1a2b3c4d", command: ["true"] }], project: { name: "workspace-1a2b3c4d", refs: ["repo:w"], phases: [], repo: "/home/a/GlassGames/workspace-1a2b3c4d" } }, "/");
  assert.deepEqual(gameOf(cfg), { name: "workspace-1a2b3c4d", local: "/home/a/GlassGames/workspace-1a2b3c4d" });
  const out = containerConfig(cfg, { people: {}, hostname: "glassgames", platform: "darwin", port: 8791 });
  assert.equal(out.github, undefined);
  assert.deepEqual((out.sources as { repo: string }[]).map((s) => s.repo), ["/var/lib/hub/src/workspace-1a2b3c4d"]);
  assert.deepEqual(gameOf(parseConfig({ sources: [], github: "o/r" }, "/")), { name: "r", github: "o/r" });
  assert.throws(() => gameOf(parseConfig({ sources: [] }, "/")), /names no game/);
  assert.throws(() => gameOf(parseConfig({ sources: [], project: { refs: ["repo:w"], phases: [], repo: "/home/a/.hidden-game" } }, "/")), /names no game/, "a leading dot is refused here, not at container start");
  assert.match(joinLines({ hostname: "glassgames" }).unix, /--join glassgames --new-workspace$/);
  assert.match(joinLines({ hostname: "glassgames" }).windows, /--join glassgames --new-workspace$/);
  assert.doesNotMatch(joinLines({ hostname: "glassgames", repo: "o/r" }).unix, /new-workspace/);
  // With a shared repo the co-devs clone it through the studio, on any computer.
  assert.match(joinLines({ hostname: "glassgames", shared: "workspace-1a2b3c4d" }).unix, /--join glassgames --repo studio:workspace-1a2b3c4d$/);
  assert.match(joinLines({ hostname: "glassgames", shared: "workspace-1a2b3c4d" }).windows, /--repo studio:workspace-1a2b3c4d$/);
  const sharedCfg = parseConfig({ sources: [], project: { refs: ["repo:w"], phases: [], repo: "/home/a/GlassGames/workspace-1a2b3c4d", shared: "/home/a/GlassGames/workspace-1a2b3c4d.git" } }, "/");
  assert.deepEqual(gameOf(sharedCfg), { name: "workspace-1a2b3c4d", local: "/home/a/GlassGames/workspace-1a2b3c4d.git", shared: true });
  assert.equal((containerConfig(sharedCfg, { people: {}, hostname: "glassgames", platform: "darwin", port: 8791 }).shared as { repo?: string }).repo, "workspace-1a2b3c4d");
  assert.equal((containerConfig(cfg, { people: {}, hostname: "glassgames", platform: "darwin", port: 8791 }).shared as { repo?: string }).repo, undefined, "no shared repo: the door serves none");
});

test("the service's mirror folder: a GitHub host's definition is as before, and a name that could leave the mirror folder is refused", async () => {
  const svc = await import("../src/bridge_service.ts");
  const home = "/home/a";
  const text = svc.definition({ config: "/x/hub.json", game: "example-game", home, platform: "linux" }).text;
  assert.match(text, /hub-mirror\/example-game/);
  for (const bad of [".", "..", ".hidden", "a/b", "x y"]) assert.throws(() => svc.definition({ config: "/x/hub.json", game: bad, home, platform: "linux" }), /folder name for the mirror/, bad);
  assert.doesNotMatch(svc.definition({ config: "/x/hub.json", home, platform: "linux" }).text, /--mirror/, "no game: no mirror");
});

// ---------- Windows (Docker Desktop with WSL 2) ----------

const WIN_RUN: RunSettings = { ...SETTINGS, platform: "win32", mirrorRoot: "C:\\Users\\me\\hub-mirror", hubJson: "C:\\Users\\me\\.config\\glassgames\\host\\hub.json", tokenFile: "D:\\data\\bridge.token", authKeyFile: "C:\\Users\\me\\.config\\glassgames\\host\\ts-authkey" };

test("win32 mounts: --mount with forward-slash drive paths, no -v for a path, the Mac's bridge name and hardening", () => {
  const a = runArgs(WIN_RUN);
  const mounts = a.flatMap((w, i) => (w === "--mount" ? [a[i + 1]] : []));
  assert.deepEqual(mounts, [
    "type=bind,source=C:/Users/me/hub-mirror,target=/mirror,readonly",
    "type=bind,source=C:/Users/me/.config/glassgames/host/hub.json,target=/root/secrets/hub.json,readonly",
    "type=bind,source=D:/data/bridge.token,target=/root/secrets/bridge-token,readonly",
    "type=bind,source=C:/Users/me/.config/glassgames/host/ts-authkey,target=/root/secrets/ts-authkey,readonly",
  ]);
  assert.ok(!a.some((w) => /^[A-Za-z]:[\\/]/.test(w) && !w.startsWith("type=bind")), "no bare drive path");
  assert.ok(a.includes("host.docker.internal:host-gateway"), "the Mac's way to the host");
  assert.ok(!a.some((w) => w.includes("/run/bridge")), "no socket folder: that is Linux");
  assert.ok(a.includes("glassgames-data:/data"), "volumes stay -v");
  assert.notEqual(runKey(WIN_RUN), runKey({ ...WIN_RUN, mirrorRoot: "C:\\Users\\me\\other" }));
  // a Mac's arguments are as they were
  assert.ok(runArgs(SETTINGS).includes("/m/hub-mirror:/mirror:ro"));
  assert.ok(!runArgs(SETTINGS).includes("--mount"));
});

test("win32 mount paths: a drive letter is needed, and a comma, quote, extra colon, line break or UNC path is refused", () => {
  assert.equal(windowsMountPath("x", "C:\\Users\\Me Too\\a b"), "C:/Users/Me Too/a b");
  assert.equal(windowsMountPath("x", "c:/already/forward"), "c:/already/forward");
  for (const bad of ["\\\\server\\share\\x", "relative\\x", "C:relative", "C:\\a,b", "C:\\a\"b", "C:\\a:b", "C:\\a\nb", "C:\\a|b", ""]) {
    // On this computer a plain absolute path stands in for a drive, so these are all checked as Windows paths.
    assert.throws(() => windowsMountPath("the config", bad), /the config must be an absolute path on a drive/, JSON.stringify(bad));
  }
  assert.throws(() => runArgs({ ...WIN_RUN, hubJson: "C:\\x,y\\hub.json" }), /comma/);
});

test("win32 uses the Mac's bridge address, builds without a uid, and finds docker.exe", () => {
  assert.equal((containerConfig(ownerConfig(), { people: {}, hostname: "glassgames", platform: "win32", port: 8791 }).shared as { bridge: string }).bridge, "http://host.docker.internal:8791");
  assert.deepEqual(buildArgs({ image: "glassgames:1", context: "C:\\src", contextHash: "abc", platform: "win32", uid: -1 }), ["build", "-t", "glassgames:1", "--label", "dev.glassgames.context=abc", "C:\\src"]);
  const env = { Path: "C:\\Windows\\System32;C:\\tools", ProgramFiles: "C:\\Program Files" };
  assert.equal(dockerPath(env, "win32"), "C:\\Windows\\System32;C:\\tools;C:\\Program Files\\Docker\\Docker\\resources\\bin");
  assert.equal(dockerPath({ ...env, Path: `${env.Path};c:\\program files\\docker\\docker\\resources\\bin\\` }, "win32"), `${env.Path};c:\\program files\\docker\\docker\\resources\\bin\\`, "not added twice");
  const e = dockerEnv(env, "win32");
  assert.deepEqual(Object.keys(e).filter((k) => k.toUpperCase() === "PATH"), ["Path"], "one PATH, under the key Windows already has");
  assert.equal(dockerDesktopExe({ ProgramFiles: "D:\\Apps" }), "D:\\Apps\\Docker\\Docker\\Docker Desktop.exe");
  assert.deepEqual(openCommand("win32", "https://x.example/a?b=1&c=2", {}), ["C:\\Windows\\System32\\rundll32.exe", ["url.dll,FileProtocolHandler", "https://x.example/a?b=1&c=2"]]);
  assert.deepEqual(openCommand("darwin", "u"), ["open", ["u"]]);
  assert.deepEqual(openCommand("linux", "u"), ["xdg-open", ["u"]]);
});

function winSetup() {
  const t = setup();
  t.deps.platform = "win32";
  t.deps.env = { ...t.deps.env, ProgramFiles: "C:\\Program Files" };
  return t;
}

test("win32 host up: Docker missing names Docker Desktop for Windows and its page; stopped Docker Desktop is started detached and waited for", async () => {
  const m = winSetup();
  const inner = m.deps.run;
  m.deps.run = async (cmd, args, o) => (cmd === "docker" && args[0] === "info" ? { ok: false, out: "", err: "spawn docker ENOENT", missing: true } : inner(cmd, args, o));
  await assert.rejects(hostCommand(["up"], { config: m.configFile }, m.deps), /Docker Desktop for Windows \(https:\/\/www\.docker\.com\/products\/docker-desktop\/; it uses WSL 2\)/);

  const t = winSetup();
  const launched: string[][] = [];
  let up = false;
  const real = t.deps.run;
  t.deps.run = async (cmd, args, o) => (cmd === "docker" && args[0] === "info" && !up ? { ok: false, out: "", err: "error during connect: open //./pipe/dockerDesktopLinuxEngine: The system cannot find the file specified." } : real(cmd, args, o));
  t.deps.exists = (f) => f === "C:\\Program Files\\Docker\\Docker\\Docker Desktop.exe";
  t.deps.launch = (cmd, args) => (launched.push([cmd, ...args]), (up = true));
  assert.equal(await hostCommand(["up"], { config: t.configFile }, t.deps), 0, t.out.join("\n"));
  assert.deepEqual(launched, [["C:\\Program Files\\Docker\\Docker\\Docker Desktop.exe"]]);
  assert.match(t.out.join("\n"), /Docker Desktop isn't running: starting it/);
  const run = t.f.calls.find((c) => c[1] === "run")!;
  assert.ok(run.includes("--mount"), "win32 containers are made with --mount");
  assert.ok(!t.f.calls.some((c) => c[0] === "open" || c[0] === "xdg-open"), "nothing from another platform");
  assert.equal(readState(t.dir).enabled, true);

  // never comes up: Docker's own words (WSL 2 missing shows up there) are passed on, and so is the way out
  const w = winSetup();
  w.deps.exists = () => true;
  w.deps.launch = () => undefined;
  const real2 = w.deps.run;
  w.deps.run = async (cmd, args, o) => (cmd === "docker" && args[0] === "info" ? { ok: false, out: "", err: "WSL 2 installation is incomplete.\nsecond line" } : real2(cmd, args, o));
  await assert.rejects(hostCommand(["up"], { config: w.configFile }, w.deps), /Docker said: WSL 2 installation is incomplete\..*wsl --install/);
  // Docker Desktop's program isn't where it installs: a plain error, nothing launched
  const n = winSetup();
  n.deps.exists = () => false;
  n.deps.launch = () => assert.fail("not launched");
  const real3 = n.deps.run;
  n.deps.run = async (cmd, args, o) => (cmd === "docker" && args[0] === "info" ? { ok: false, out: "", err: "no engine" } : real3(cmd, args, o));
  await assert.rejects(hostCommand(["up"], { config: n.configFile }, n.deps), /Docker Desktop isn't at C:\\Program Files\\Docker\\Docker\\Docker Desktop\.exe/);
});

test("win32 host down stops the container and keeps the service; status shows the scheduled task", async () => {
  const t = winSetup();
  assert.equal(await hostCommand(["up"], { config: t.configFile }, t.deps), 0, t.out.join("\n"));
  t.out.length = 0;
  assert.equal(await hostCommand(["down"], { config: t.configFile }, t.deps), 0);
  assert.equal(readState(t.dir).enabled, false);
  assert.ok(t.f.calls.some((c) => c.join(" ") === "docker stop glassgames-host"));
  t.out.length = 0;
  t.deps.service = { ...t.deps.service, probe: async () => ({ loaded: "running", running: true, answers: true, where: "127.0.0.1:8791", logs: "x", task: "GlassGames Bridge" }) };
  await hostCommand(["status"], { config: t.configFile }, t.deps);
  assert.match(t.out.join("\n"), /service\s+running \(scheduled task "GlassGames Bridge"\), answering on 127\.0\.0\.1:8791/);
});

test("the Windows scheduled task: at logon, this user, limited rights, a hidden conhost, the right command and a log of its own", async () => {
  const svc = await import("../src/bridge_service.ts");
  const env = { USERNAME: "me", USERDOMAIN: "PC1", SystemRoot: "C:\\Windows" };
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ggd-task-"));
  const { file, text } = svc.definition({ config: "C:\\Users\\me\\My Hub\\hub.json", game: "example-game", home, platform: "win32", env });
  assert.equal(file, path.join(home, "AppData", "Local", "glassgames", "bridge-task.xml"));
  assert.match(text, /<LogonTrigger>\s*<Enabled>true<\/Enabled>\s*<UserId>PC1\\me<\/UserId>/);
  assert.match(text, /<LogonType>InteractiveToken<\/LogonType>\s*<RunLevel>LeastPrivilege<\/RunLevel>/);
  assert.doesNotMatch(text, /HighestAvailable|S4U|Password/);
  assert.match(text, /<Command>C:\\Windows\\System32\\conhost\.exe<\/Command>/);
  const args = text.match(/<Arguments>(.*)<\/Arguments>/)![1];
  assert.match(args, /^--headless .*bridge-serve --config "C:\\Users\\me\\My Hub\\hub\.json" --port 8791 --mirror .*example-game --log .*bridge\.log$/);
  assert.match(text, /<RestartOnFailure>/);
  assert.match(text, /<ExecutionTimeLimit>PT0S<\/ExecutionTimeLimit>/);
  assert.match(text, /^<\?xml version="1.0" encoding="UTF-16"\?>/);
  // the installing shell's config folder is a flag (a task has no environment of its own)
  const keep = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = path.join(home, "cfg");
  try {
    assert.match(svc.definition({ config: "/x/hub.json", home, platform: "win32", env }).text, /--config-home /);
  } finally {
    if (keep === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = keep;
  }
  // hostile characters in a name are escaped in the XML, and a % or line break in a path is refused
  assert.match(svc.definition({ config: "C:\\a&b\\hub.json", home, platform: "win32", env: { ...env, USERNAME: "a<b" } }).text, /a&lt;b/);
  assert.throws(() => svc.definition({ config: "C:\\100%\\hub.json", home, platform: "win32", env }), /% can't go in a scheduled task/);
  assert.throws(() => svc.definition({ config: "C:\\a\nb\\hub.json", home, platform: "win32", env }), /line break/);
  // CommandLineToArgvW quoting
  assert.equal(svc.winQuote("plain"), "plain");
  assert.equal(svc.winQuote("C:\\Program Files\\ggd.exe"), '"C:\\Program Files\\ggd.exe"');
  assert.equal(svc.winQuote("C:\\dir with space\\"), '"C:\\dir with space\\\\"');
  assert.equal(svc.winQuote('say "hi"'), '"say \\"hi\\""');
  assert.equal(svc.winQuote(""), '""');
  fs.rmSync(home, { recursive: true, force: true });
});

/** A fake Task Scheduler: states follow /Run and /End (after `stopsAfter` polls for the End), and the registered action is what /Create was given. */
function fakeScheduler(o: { stopsAfter?: number; never?: "start" | "stop"; sid?: string } = {}) {
  const f = { calls: [] as string[][], state: "none", polls: 0, sleeps: [] as number[], action: undefined as { execute: string; args: string } | undefined, xmlSeen: "" };
  const exec = (c: string, a: string[]): string => {
    f.calls.push([c, ...a]);
    if (/whoami\.exe$/i.test(c)) return o.sid ? `"PC1\\me","${o.sid}"\r\n` : "";
    if (/powershell\.exe$/i.test(c)) {
      if (a.at(-1)!.includes(".Actions[0]")) {
        if (!f.action) throw new Error("no task");
        return `${f.action.execute}\r\n${f.action.args}\r\n`;
      }
      if (f.state === "none") throw new Error("not found");
      if (f.state === "Stopping") {
        if (++f.polls > (o.stopsAfter ?? 0)) f.state = "Ready";
        return "Running\r\n";
      }
      return `${f.state}\r\n`;
    }
    if (/schtasks\.exe$/i.test(c)) {
      if (a[0] === "/Create") {
        f.state = "Ready";
        const x = fs.readFileSync(a[a.indexOf("/XML") + 1]).subarray(2).toString("utf16le");
        f.xmlSeen = x;
        f.action = { execute: /<Command>(.*)<\/Command>/.exec(x)![1], args: /<Arguments>(.*)<\/Arguments>/.exec(x)![1] };
      }
      if (a[0] === "/Run") f.state = o.never === "start" ? "Ready" : "Running";
      if (a[0] === "/End") (f.state = o.never === "stop" ? "Running" : "Stopping"), (f.polls = 0);
    }
    return "";
  };
  return { f, exec, sleep: (ms: number) => void f.sleeps.push(ms) };
}

test("the Windows task: install writes UTF-16 XML and registers it at limited rights, ensure leaves a current one alone, uninstall removes it", async () => {
  const svc = await import("../src/bridge_service.ts");
  const env = { USERNAME: "me", USERDOMAIN: "PC1", SystemRoot: "C:\\Windows" };
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ggd-task-"));
  const k = fakeScheduler({ sid: "S-1-5-21-1-2-3-1001" });
  const exists = () => true;
  const o = { config: "C:\\x\\hub.json", game: "r", port: 1, home, exec: k.exec, sleep: k.sleep, exists, platform: "win32" as const, env };
  const file = svc.install(o);
  const bytes = fs.readFileSync(file);
  assert.deepEqual([bytes[0], bytes[1]], [0xff, 0xfe], "UTF-16 LE with a byte order mark");
  assert.match(bytes.subarray(2).toString("utf16le"), /<Task version="1\.2"/);
  const create = k.f.calls.find((c) => /schtasks\.exe$/.test(c[0]) && c[1] === "/Create")!;
  assert.deepEqual(create, ["C:\\Windows\\System32\\schtasks.exe", "/Create", "/TN", "GlassGames Bridge", "/XML", file, "/F"]);
  assert.ok(!create.includes("/RU") && !create.includes("/RL"), "no other user, no elevation asked for");
  assert.ok(k.f.calls.every((c) => /^C:\\Windows\\System32\\/.test(c[0])), "every Windows tool by absolute path: " + k.f.calls.map((c) => c[0]).join(" "));
  assert.ok(!k.f.calls.some((c) => c[1] === "/End"), "not running: nothing to end");
  assert.equal(k.f.state, "Running");
  assert.ok(k.f.calls.some((c) => /icacls\.exe$/.test(c[0]) && c[1] === path.dirname(file) && c.at(-1)!.endsWith(":(OI)(CI)(F)")), "the task's folder is locked to the user");
  // running: ended, waited for, then run with the new definition
  const before = k.f.calls.length;
  svc.install({ ...o, config: "C:\\y\\hub.json" });
  assert.deepEqual(k.f.calls.slice(before).filter((c) => /schtasks/.test(c[0])).map((c) => c[1]), ["/Create", "/End", "/Run"]);
  // ensure: the same definition, running, registered as the XML says: left alone
  const n = k.f.calls.length;
  assert.equal(await svc.ensure({ ...o, config: "C:\\y\\hub.json" }), "unchanged");
  assert.ok(!k.f.calls.slice(n).some((c) => /schtasks/.test(c[0])));
  assert.equal(await svc.ensure(o), "installed", "a different definition is installed");
  // status words
  const probe = (s: string) => ((k.f.state = s), svc.probe({ ...o, port: 1 }));
  assert.deepEqual([(await probe("Running")).loaded, (await probe("Ready")).loaded, (await probe("none")).loaded], ["running", "installed, not running (Ready)", "not installed"]);
  const p = await probe("Running");
  assert.equal(p.task, "GlassGames Bridge");
  assert.equal(p.logs, path.join(home, "AppData", "Local", "glassgames", "bridge.log"));
  assert.match(await svc.status({ ...o, port: 1 }), /bridge service: running; nothing answering on 127\.0\.0\.1:1/);
  // uninstall
  k.f.calls.length = 0;
  svc.uninstall({ home, exec: k.exec, platform: "win32", env });
  assert.deepEqual(k.f.calls, [["C:\\Windows\\System32\\schtasks.exe", "/End", "/TN", "GlassGames Bridge"], ["C:\\Windows\\System32\\schtasks.exe", "/Delete", "/TN", "GlassGames Bridge", "/F"]]);
  assert.ok(!fs.existsSync(file));
  assert.doesNotThrow(() => svc.uninstall({ home, exec: () => { throw new Error("no such task"); }, platform: "win32" }));
  fs.rmSync(home, { recursive: true, force: true });
});

test("ggd bridge uninstall --if-mine (the MSI's): ends only this ggd's bridge, and deletes the task only when it runs this ggd", async () => {
  const svc = await import("../src/bridge_service.ts");
  const env = { USERNAME: "me", USERDOMAIN: "PC1", SystemRoot: "C:\\Windows" };
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ggd-mine-"));
  const mine = "C:\\Users\\me\\AppData\\Local\\Programs\\ggd\\ggd.exe";
  const task = (program: string) => `C:\\Windows\\System32\\conhost.exe\n--headless "${program}" bridge-serve --port 8791`;
  const run = (registered: string | undefined) => {
    const calls: string[][] = [];
    const exec = (c: string, a: string[]) => {
      calls.push([c, ...a]);
      if (/powershell/i.test(c) && a.at(-1)!.includes("Get-ScheduledTask")) { if (registered === undefined) throw new Error("no such task"); return registered; }
      return "";
    };
    const r = svc.uninstall({ home, exec, platform: "win32", env, ifMine: true, self: mine, pid: 4242 });
    return { r, calls };
  };
  // Another ggd's task, or none, or one that can't be read: the task is left alone, and the only stop is of bridges
  // running from this very ggd (never the other ggd's).
  for (const [label, registered] of [["another ggd's task", task("D:\\tools\\ggd\\ggd.exe")], ["no task", undefined]] as const) {
    const other = run(registered);
    assert.equal(other.r, "not mine", label);
    assert.ok(!other.calls.some((c) => /schtasks/.test(c[0])), `${label}: no task change`);
    const stops = other.calls.filter((c) => /Stop-Process/.test(c.at(-1)!)).map((c) => c.at(-1)!);
    assert.equal(stops.length, 1, `${label}: one stop`);
    assert.ok(stops[0].includes(`$_.ExecutablePath -eq '${mine}'`) && stops[0].includes("-ne 4242") && !stops[0].includes("D:\\tools"), `${label}: ${stops[0]}`);
  }
  const ok = run(task(mine.toUpperCase()));
  assert.equal(ok.r, "removed");
  const steps = ok.calls.map((c) => (/schtasks/.test(c[0]) ? c[1] : /Stop-Process/.test(c.at(-1)!) ? "stop" : "read"));
  assert.deepEqual(steps, ["read", "/End", "stop", "/Delete"]);
  const stop = ok.calls.find((c) => /Stop-Process/.test(c.at(-1)!))!.at(-1)!;
  assert.ok(stop.includes(`$_.ExecutablePath -eq '${mine.toUpperCase()}'`) && stop.includes("-ne 4242") && stop.includes("bridge-serve"), stop);
  assert.ok(!/\bName\b|\/IM|taskkill/i.test(stop), "by full path and command line, never by name");
  assert.ok(svc.stopScript("C:\\it's\\ggd.exe", 1).includes("'C:\\it''s\\ggd.exe'"), "a quote in the path can't break out");
  const { parseArgs } = await import("../src/cli.ts");
  assert.deepEqual(parseArgs(["bridge", "uninstall", "--if-mine", "extra"]), { pos: ["bridge", "uninstall", "extra"], opt: { "if-mine": true } }, "--if-mine is a flag: it never takes the next word");
  fs.rmSync(home, { recursive: true, force: true });
});

test("replacing a running Windows task waits for it to stop, then for it to start, and says plainly when it doesn't", async () => {
  {
    const m = await import("../src/bridge_service.ts");
    const env = { USERNAME: "me", SystemRoot: "C:\\Windows" };
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "ggd-race-"));
    const base = { config: "C:\\x\\hub.json", home, platform: "win32" as const, env };
    // stays Running for a few polls after /End: /Run waits for it
    const k = fakeScheduler({ stopsAfter: 3 });
    m.install({ ...base, exec: k.exec, sleep: k.sleep });
    k.f.calls.length = 0;
    k.f.sleeps.length = 0;
    m.install({ ...base, exec: k.exec, sleep: k.sleep });
    const verbs = k.f.calls.filter((c) => /schtasks/.test(c[0])).map((c) => c[1]);
    assert.deepEqual(verbs, ["/Create", "/End", "/Run"]);
    const endAt = k.f.calls.findIndex((c) => c[1] === "/End");
    const runAt = k.f.calls.findIndex((c) => c[1] === "/Run");
    const polls = k.f.calls.slice(endAt + 1, runAt).filter((c) => /powershell/.test(c[0])).length;
    assert.ok(polls >= 4, `polled the state ${polls} times before /Run`);
    assert.ok(k.f.sleeps.length >= 3 && k.f.sleeps.every((ms) => ms <= 500), "short waits, bounded");
    // never stops: a plain error naming ggd host status, and no /Run on top of the old one
    const stuck = fakeScheduler({ never: "stop" });
    m.install({ ...base, exec: stuck.exec, sleep: stuck.sleep });
    stuck.f.calls.length = 0;
    assert.throws(() => m.install({ ...base, exec: stuck.exec, sleep: stuck.sleep }), /still stopping after 10 seconds.*ggd host status/);
    assert.ok(!stuck.f.calls.some((c) => c[1] === "/Run"));
    assert.ok(stuck.f.sleeps.length <= 21 && stuck.f.sleeps.length >= 19, "about ten seconds in all");
    // never starts
    const idle = fakeScheduler({ never: "start" });
    assert.throws(() => m.install({ ...base, exec: idle.exec, sleep: idle.sleep }), /didn't start within 10 seconds.*ggd host status/);
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("ensure reinstalls a Windows task whose registered action differs or whose ggd.exe is gone", async () => {
  const svc = await import("../src/bridge_service.ts");
  const env = { USERNAME: "me", SystemRoot: "C:\\Windows" };
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ggd-ens-"));
  const k = fakeScheduler();
  let there = true;
  const o = { config: "C:\\x\\hub.json", home, exec: k.exec, sleep: k.sleep, exists: () => there, platform: "win32" as const, env };
  svc.install(o);
  assert.equal(await svc.ensure(o), "unchanged");
  k.f.action = { ...k.f.action!, args: "--headless somewhere-else.exe bridge-serve" };
  assert.equal(await svc.ensure(o), "installed", "another command is registered: put right");
  assert.equal(await svc.ensure(o), "unchanged");
  there = false;
  assert.equal(await svc.ensure(o), "installed", "the program it runs is gone");
  there = true;
  k.f.action = undefined;
  k.f.state = "Running";
  assert.equal(await svc.ensure(o), "installed", "the action can't be read");
  fs.rmSync(home, { recursive: true, force: true });
});

test("the Windows task is for the user's SID, repeats every five minutes as a backstop, and survives hostile names", async () => {
  const svc = await import("../src/bridge_service.ts");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ggd-sid-"));
  const env = { USERNAME: "me", USERDOMAIN: "PC1", SystemRoot: "C:\\Windows" };
  const exec = (c: string): string => (/whoami/.test(c) ? '"PC1\\me","S-1-5-21-1-2-3-1001"' : "");
  const { text } = svc.definition({ config: "C:\\x\\hub.json", home, platform: "win32", env, exec });
  assert.deepEqual([...text.matchAll(/<UserId>(.*?)<\/UserId>/g)].map((m) => m[1]), ["S-1-5-21-1-2-3-1001", "S-1-5-21-1-2-3-1001"], "the principal and the logon trigger");
  assert.doesNotMatch(text, /PC1/);
  assert.match(text, /<TimeTrigger>\s*<Repetition>\s*<Interval>PT5M<\/Interval>\s*<StopAtDurationEnd>false<\/StopAtDurationEnd>\s*<\/Repetition>/);
  assert.doesNotMatch(text, /<Duration>/, "no end: indefinitely");
  assert.match(text, /<MultipleInstancesPolicy>IgnoreNew<\/MultipleInstancesPolicy>/, "a repeat while it runs does nothing");
  assert.match(text, /<RestartOnFailure>\s*<Interval>PT1M<\/Interval>/, "the faster path stays");
  // no SID to be had: the account's name, escaped
  const named = svc.definition({ config: "C:\\x\\hub.json", home, platform: "win32", env: { ...env, USERNAME: "A&B <x>", USERDOMAIN: 'PC"1' }, exec: () => "" }).text;
  assert.match(named, /<UserId>PC"1\\A&amp;B &lt;x&gt;<\/UserId>/);
  fs.rmSync(home, { recursive: true, force: true });
});

test("the task's command line reads back as the program and arguments asked for (a reference CommandLineToArgvW)", async () => {
  const svc = await import("../src/bridge_service.ts");
  // The reference parser (post-2008 rules) the review used.
  function parse(s: string): string[] {
    const out: string[] = [];
    let i = 0;
    const n = s.length;
    while (i < n) {
      while (s[i] === " " || s[i] === "\t") i++;
      if (i >= n) break;
      let cur = "";
      let inq = false;
      while (i < n) {
        let bs = 0;
        while (s[i] === "\\") (bs++, i++);
        if (s[i] === '"') {
          cur += "\\".repeat(bs >> 1);
          if (bs & 1) (cur += '"', i++);
          else if (inq && s[i + 1] === '"') (cur += '"', (i += 2));
          else (inq = !inq, i++);
          continue;
        }
        cur += "\\".repeat(bs);
        if (i >= n) break;
        const c = s[i];
        if (!inq && (c === " " || c === "\t")) break;
        cur += c;
        i++;
      }
      out.push(cur);
    }
    return out;
  }
  for (const a of ["C:\\Program Files\\x y\\", 'a"b', 'C:\\a b\\"c', "C:\\x\\", "\\\\srv\\share dir\\", 'a\\\\"b c', "Tom & Jerry <x>", "it's", "C:\\Users\\O'Brien\\a b\\ggd.exe"]) {
    assert.deepEqual(parse(svc.winQuote(a)), [a], JSON.stringify(a));
  }
  const x = svc.taskXml({ node: "C:\\Users\\A&B <x>\\Prog rams\\ggd.exe", config: "C:\\Users\\A&B <x>\\.config\\hub.json", port: 8791, home: "C:\\Users\\A&B <x>", log: "C:\\Users\\A&B <x>\\bridge.log", configHome: "C:\\Users\\A&B <x>\\.config" }, { USERNAME: "u", SystemRoot: "C:\\Windows" });
  const args = x.match(/<Arguments>(.*)<\/Arguments>/)![1].replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
  const argv = parse(args);
  assert.equal(argv[0], "--headless");
  assert.equal(argv[1], "C:\\Users\\A&B <x>\\Prog rams\\ggd.exe");
  const at = argv.indexOf("bridge-serve");
  assert.deepEqual(argv.slice(at, at + 3), ["bridge-serve", "--config", "C:\\Users\\A&B <x>\\.config\\hub.json"]);
});

test("the Windows toast: a fixed script, the request text only in an environment variable, never in a command line", async () => {
  const { toastCommand, notifyHost, TOAST_SCRIPT } = await import("../src/bridge.ts");
  const hostile = "Join request: a\"b' $(calc.exe) `whoami` ${env:X} ; & | > x\r\nline two %PATH% <script>";
  const c = toastCommand(hostile, {});
  assert.equal(c.file, "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
  assert.deepEqual(c.args.slice(0, 5), ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-EncodedCommand"]);
  assert.equal(c.args.length, 6);
  const script = Buffer.from(c.args[5], "base64").toString("utf16le");
  assert.equal(script, TOAST_SCRIPT);
  for (const bad of ["calc.exe", "whoami", "line two", "<script>", "Join request"]) {
    assert.ok(!c.args.join(" ").includes(bad) && !script.includes(bad), `${bad} is not on the command line or in the script`);
  }
  assert.equal(c.env.GLASSGAMES_TOAST_TEXT, hostile, "it travels in the environment");
  assert.match(script, /\$env:GLASSGAMES_TOAST_TEXT/);
  assert.match(script, /CreateTextNode\(\$t\)/, "a text node, so XML in the text is only text");
  assert.match(script, /catch \{ \}/, "fails quietly");
  assert.ok(toastCommand("x".repeat(5000), {}).env.GLASSGAMES_TOAST_TEXT!.length <= 600);
  // notifyHost: win32 runs it, hidden, with that environment; the Mac still passes text as an argument; Linux does nothing
  const seen: { file: string; args: string[]; opts: { env?: NodeJS.ProcessEnv; windowsHide?: boolean } }[] = [];
  const exec = ((file: string, args: string[], opts: object) => void seen.push({ file, args, opts })) as unknown as typeof import("node:child_process").execFile;
  notifyHost(hostile, { platform: "win32", exec, env: {} });
  assert.match(seen[0].file, /^C:\\Windows\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/i);
  assert.equal(seen[0].opts.windowsHide, true);
  assert.equal(seen[0].opts.env!.GLASSGAMES_TOAST_TEXT, hostile);
  notifyHost(hostile, { platform: "darwin", exec });
  assert.equal(seen[1].file, "osascript");
  assert.equal(seen[1].args.at(-1), hostile);
  notifyHost(hostile, { platform: "linux", exec });
  assert.equal(seen.length, 2);
});

test("icacls: secret files and folders are locked to the current user's SID on Windows, and the call fails closed", async () => {
  const { restrictToUser, principal, aclArgs } = await import("../src/private.ts");
  const calls: string[][] = [];
  const exec = (c: string, a: string[]): string => (calls.push([c, ...a]), /whoami\.exe$/.test(c) ? '"PC1\\me","S-1-5-21-1-2-3-1001"\r\n' : "");
  restrictToUser("C:\\Users\\me\\.config\\glassgames\\host\\hub.json", { platform: "win32", exec });
  assert.deepEqual(calls.at(-1), ["C:\\Windows\\System32\\icacls.exe", "C:\\Users\\me\\.config\\glassgames\\host\\hub.json", "/inheritance:r", "/grant:r", "*S-1-5-21-1-2-3-1001:(F)"]);
  restrictToUser("C:\\Users\\me\\.config\\glassgames\\host", { platform: "win32", exec, dir: true });
  assert.equal(calls.at(-1)!.at(-1), "*S-1-5-21-1-2-3-1001:(OI)(CI)(F)");
  const before = calls.length;
  restrictToUser("/x", { platform: "linux", exec });
  restrictToUser("/x", { platform: "darwin", exec });
  assert.equal(calls.length, before, "nothing off Windows (the callers chmod)");
  // no whoami: the account's name
  const noWho = (c: string): string => { if (/whoami/.test(c)) throw new Error("gone"); return ""; };
  assert.equal(principal(noWho, { USERNAME: "me", USERDOMAIN: "PC1" }), "PC1\\me");
  assert.equal(principal(noWho, { USERNAME: "me" }), "me");
  assert.throws(() => principal(noWho, {}), /which Windows user/);
  assert.throws(() => principal(noWho, { USERNAME: "a:(F)" }), /which Windows user/);
  assert.deepEqual(aclArgs("f", "u", false), ["f", "/inheritance:r", "/grant:r", "u:(F)"]);
  // icacls failing is an error: a secret that can't be locked down isn't left open
  const failing = (c: string): string => { if (/icacls/.test(c)) throw Object.assign(new Error("failed"), { stderr: "Access is denied.\n" }); return '"x","S-1-5-21-9"'; };
  assert.throws(() => restrictToUser("C:\\f", { platform: "win32", exec: failing }), /couldn't restrict C:\\f to your Windows account.*Access is denied/);
});

test("on Windows a private file is locked down before its secret is written, and the host's folder gets the folder grant", async () => {
  const { writePrivate, ensureDir } = await import("../src/host_state.ts");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ggd-acl-"));
  const file = path.join(dir, "ts-authkey");
  const seen: { call: string[]; size: number }[] = [];
  const exec = (c: string, a: string[]): string => {
    if (/icacls/.test(c)) seen.push({ call: [c, ...a], size: fs.statSync(a[0]).size });
    return '"PC1\\me","S-1-5-21-5"';
  };
  writePrivate(file, SECRET, { platform: "win32", exec });
  assert.equal(seen.length, 1);
  assert.ok(seen[0].call[1].startsWith(file) && seen[0].call[1].endsWith(".tmp"), "the temporary file, before it is renamed");
  assert.equal(seen[0].size, 0, "empty when locked: the secret is never in an open file");
  assert.equal(fs.readFileSync(file, "utf8"), SECRET);
  ensureDir(path.join(dir, "host"), { platform: "win32", exec });
  assert.equal(seen[1].call.at(-1), "*S-1-5-21-5:(OI)(CI)(F)");
  // a failed lock-down leaves no file behind
  const bad = path.join(dir, "bad");
  assert.throws(() => writePrivate(bad, SECRET, { platform: "win32", exec: (c) => { if (/icacls/.test(c)) throw new Error("no"); return '"a","S-1-5-21-5"'; } }), /couldn't restrict/);
  assert.ok(!fs.existsSync(bad) && fs.readdirSync(dir).every((n) => !n.endsWith(".tmp")));
  // off Windows nothing calls icacls and the mode is 0600 as before
  const c: string[] = [];
  writePrivate(path.join(dir, "plain"), "x", { platform: "linux", exec: (x) => (c.push(x), "") });
  assert.deepEqual(c, []);
  assert.equal(fs.statSync(path.join(dir, "plain")).mode & 0o777, 0o600);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("the bridge's own log (Windows: a hidden console has none), and the key file's mode check on Windows", async () => {
  const { logToFile } = await import("../src/logfile.ts");
  const { keyFileWarning } = await import("../src/setup_tailscale.ts");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ggd-log-"));
  const file = path.join(dir, "sub", "bridge.log");
  const saved = { log: console.log, error: console.error, info: console.info, warn: console.warn };
  try {
    logToFile(file, { now: () => new Date("2026-12-13T10:00:00Z"), proc: { on: () => process } as never });
    console.log("bridge: up %s", "now");
    console.error("mirror: failed");
  } finally {
    Object.assign(console, saved);
  }
  assert.equal(fs.readFileSync(file, "utf8"), "2026-12-13T10:00:00.000Z bridge: up now\n2026-12-13T10:00:00.000Z mirror: failed\n");
  const key = path.join(dir, "key");
  fs.writeFileSync(key, "k", { mode: 0o644 });
  assert.match(keyFileWarning(key, "linux")!, /chmod 600/);
  assert.equal(keyFileWarning(key, "win32"), undefined, "Windows reports 0666 for every file: nothing true to say");
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---------- the independent review's follow-ups ----------

test("Windows system tools come from %SystemRoot%\\System32 by absolute path, and a SystemRoot that isn't a local drive path is refused", async () => {
  const { systemRoot, winTool, powershellExe } = await import("../src/winsys.ts");
  assert.equal(winTool("schtasks.exe", {}), "C:\\Windows\\System32\\schtasks.exe", "no SystemRoot: C:\\Windows");
  assert.equal(winTool("icacls.exe", { SystemRoot: "D:\\WINDOWS\\" }), "D:\\WINDOWS\\System32\\icacls.exe");
  assert.equal(powershellExe({ SystemRoot: "C:\\Windows" }), "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
  for (const bad of ["\\\\server\\share\\Windows", "Windows", ".\\Windows", "C:Windows", "C:\\Windows\\..\\Evil", "\\\\?\\C:\\Windows", "C:\\a|b", "/usr"]) assert.throws(() => systemRoot({ SystemRoot: bad }), /SystemRoot isn't an absolute path on a local drive/, bad);
  // every Windows tool ggd runs is named through winTool: no bare schtasks, icacls, whoami, clip, conhost or rundll32
  for (const [file, re] of [["bridge_service.ts", /exec\("(schtasks|icacls|whoami|powershell)/], ["private.ts", /\("(whoami|icacls)"/], ["setup.ts", /\["clip"/], ["host_run.ts", /\["rundll32"/]] as const) {
    assert.doesNotMatch(fs.readFileSync(path.join(import.meta.dirname, "..", "src", file), "utf8"), re, file);
  }
});

test("docker.exe is looked up in absolute PATH folders and Docker Desktop's, never the current folder or a relative entry", async () => {
  const { findDocker } = await import("../src/host_run.ts");
  const there = new Set(["C:\\tools\\docker.exe", "C:\\Program Files\\Docker\\Docker\\resources\\bin\\docker.exe", ".\\docker.exe", "docker.exe", "evil\\docker.exe", "\\\\srv\\share\\docker.exe"]);
  const exists = (f: string) => there.has(f);
  assert.equal(findDocker({ Path: "C:\\tools;C:\\other", ProgramFiles: "C:\\Program Files" }, exists), "C:\\tools\\docker.exe");
  assert.equal(findDocker({ Path: ".;;evil;\\\\srv\\share;C:\\nothing", ProgramFiles: "C:\\Program Files" }, exists), "C:\\Program Files\\Docker\\Docker\\resources\\bin\\docker.exe", "relative and UNC entries are skipped");
  there.delete("C:\\Program Files\\Docker\\Docker\\resources\\bin\\docker.exe");
  assert.equal(findDocker({ Path: ".;evil", ProgramFiles: "C:\\Program Files" }, exists), undefined, "a docker.exe only in the current or a relative folder isn't used");
});

test("a private file replaced while something holds it open: retried, then a sibling, then in place only after the lock, in that order", async () => {
  const { writePrivate } = await import("../src/host_state.ts");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ggd-held-"));
  const file = path.join(dir, "hub.json");
  fs.writeFileSync(file, "old");
  const events: string[] = [];
  const held = () => Object.assign(new Error("busy"), { code: "EBUSY" });
  const exec = (c: string, a: string[]): string => {
    if (/icacls/.test(c)) events.push(`lock ${path.basename(a[0])} while ${fs.statSync(a[0]).size} bytes: ${fs.readFileSync(a[0], "utf8") || "(empty)"}`);
    return '"a","S-1-5-21-7"';
  };
  const base = { platform: "win32" as const, exec, sleep: (ms: number) => void events.push(`sleep ${ms}`) };
  // 1: held for two tries, then free: the retry wins, no sibling, no in-place write
  let n = 0;
  writePrivate(file, "new1", { ...base, rename: (a, b) => (events.push(`rename ${path.basename(a)}`), ++n <= 2 ? (() => { throw held(); })() : fs.renameSync(a, b)) });
  assert.equal(fs.readFileSync(file, "utf8"), "new1");
  assert.deepEqual(events.filter((e) => e.startsWith("sleep")), ["sleep 100", "sleep 100"]);
  assert.equal(events.filter((e) => e.startsWith("lock")).length, 1, "one lock: the temporary file's");
  // 2: held through all 5 retries: the sibling is made (locked while empty) and renamed
  events.length = 0;
  n = 0;
  let sibling = 0;
  writePrivate(file, "new2", { ...base, rename: (a, b) => (events.push(`rename ${path.basename(a)}`), a.endsWith(".2.tmp") ? (sibling++, fs.renameSync(a, b)) : (() => { throw held(); })()) });
  assert.equal(fs.readFileSync(file, "utf8"), "new2");
  assert.equal(events.filter((e) => e === "sleep 100").length, 5);
  assert.deepEqual(events.filter((e) => e.startsWith("rename")).length, 1 + 5 + 1, "the first try, five more, then the sibling's");
  assert.ok(events.some((e) => /^lock .*\.2\.tmp while 0 bytes/.test(e)), "the sibling is locked while empty");
  assert.equal(sibling, 1);
  // 3: held even for the sibling: the file itself is locked FIRST (still holding its old bytes), then written
  events.length = 0;
  writePrivate(file, "new3", { ...base, rename: (a) => (events.push(`rename ${path.basename(a)}`), (() => { throw held(); })()) });
  assert.equal(fs.readFileSync(file, "utf8"), "new3");
  const lockOfFile = events.findIndex((e) => e.startsWith("lock hub.json while"));
  assert.ok(lockOfFile >= 0, events.join("\n"));
  assert.match(events[lockOfFile], /: new2$/, "locked before the new bytes were written: the old content was still there");
  assert.ok(events.indexOf("sleep 100") < lockOfFile);
  assert.deepEqual(fs.readdirSync(dir), ["hub.json"], "no temporary file left");
  // another error isn't swallowed
  assert.throws(() => writePrivate(file, "x", { ...base, rename: () => { throw Object.assign(new Error("full"), { code: "ENOSPC" }); } }), /full/);
  assert.deepEqual(fs.readdirSync(dir), ["hub.json"]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("the log rotates past its size (checked every few lines), logs a crash with its stack, and its folder is locked on Windows", async () => {
  const { logToFile } = await import("../src/logfile.ts");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ggd-rot-"));
  const file = path.join(dir, "gg", "bridge.log");
  const saved = { log: console.log, error: console.error, info: console.info, warn: console.warn };
  const handlers: Record<string, (e: unknown) => void> = {};
  const exits: number[] = [];
  const locks: string[][] = [];
  try {
    logToFile(file, { maxBytes: 300, every: 10, now: () => new Date(0), platform: "win32", exec: (c, a) => (locks.push([c, ...a]), '"a","S-1-5-21-3"'), proc: { on: ((ev: string, h: (e: unknown) => void) => ((handlers[ev] = h), process)) as never }, exit: (c) => void exits.push(c) });
    assert.equal(locks.length, 2, "whoami and the folder's icacls");
    assert.equal(locks[1][1], path.dirname(file));
    assert.ok(locks[1].at(-1)!.endsWith(":(OI)(CI)(F)"));
    for (let i = 0; i < 25; i++) console.log("line %d %s", i, "x".repeat(20));
    handlers.uncaughtException(new Error("boom"));
    handlers.unhandledRejection("plain reason");
  } finally {
    Object.assign(console, saved);
  }
  assert.ok(fs.existsSync(`${file}.1`), "moved aside once it passed 300 bytes at a check");
  const now = fs.readFileSync(file, "utf8");
  assert.match(now, /uncaught exception: Error: boom\n\s+at /, "message and stack");
  assert.match(now, /unhandled rejection: plain reason/);
  assert.deepEqual(exits, [1, 1]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a port another program holds is reported as that, not taken for the bridge because it answers 401", async () => {
  const http = await import("node:http");
  const svc = await import("../src/bridge_service.ts");
  const mk = (headers: Record<string, string>) => new Promise<{ port: number; close: () => void }>((r) => {
    const s = http.createServer((_q, res) => res.writeHead(401, headers).end());
    s.listen(0, "127.0.0.1", () => r({ port: (s.address() as { port: number }).port, close: () => s.close() }));
  });
  const stranger = await mk({});
  const ours = await mk({ "x-glassgames-bridge": "1" });
  try {
    const notRunning = (state: string) => (c: string) => (/powershell/.test(c) ? state : "");
    const o = (port: number, state: string) => ({ port, platform: "win32" as const, exec: notRunning(state), home: os.tmpdir(), env: { SystemRoot: "C:\\Windows" } });
    const a = await svc.probe(o(stranger.port, "Ready"));
    assert.deepEqual([a.answers, a.foreign], [false, true]);
    assert.match(await svc.status(o(stranger.port, "Ready")), new RegExp(`port ${stranger.port} is in use by another program \\(it isn't the bridge\\)`));
    // the service says it runs and a 401 without the header answers: a bridge from before the header existed
    assert.equal((await svc.probe(o(stranger.port, "Running"))).answers, true);
    // ours, with the header
    const b = await svc.probe(o(ours.port, "Running"));
    assert.deepEqual([b.answers, b.foreign], [true, undefined]);
    assert.match(await svc.status(o(ours.port, "Ready")), /something else is answering/);
    // nothing there
    const none = await svc.probe(o(1, "Ready"));
    assert.deepEqual([none.answers, none.foreign], [false, undefined]);
    // host status says it in its own line, and what to do
    const r = buildStatus({ service: { loaded: "installed, not running (Ready)", running: false, answers: false, foreign: true, where: "127.0.0.1:8791", task: "GlassGames Bridge" }, docker: { up: true }, container: { state: "missing" }, people: 0, enabled: false, now: 0 } as never);
    assert.ok(r.lines.some((l) => /^service\s+installed, not running \(Ready\) \(scheduled task "GlassGames Bridge"\); port 8791 is in use by another program/.test(l)), r.lines.join("\n"));
    assert.ok(r.json && !r.ok);
  } finally {
    stranger.close();
    ours.close();
  }
});

test("a tool that can't be started is Unavailable with a plain hint: not installed, or on Windows a .cmd shim (EINVAL)", async () => {
  const { toolGone, goneHint, Unavailable, GlassWitnessCli } = await import("../src/project/provider.ts");
  const code = (c: string) => Object.assign(new Error(c), { code: c });
  assert.equal(toolGone(code("ENOENT"), "win32"), true);
  assert.equal(toolGone(code("EACCES"), "linux"), true);
  assert.equal(toolGone(code("EINVAL"), "win32"), true);
  assert.equal(toolGone(code("EINVAL"), "linux"), false, "EINVAL means this only on Windows");
  assert.equal(toolGone(code("ETIMEDOUT"), "win32"), false);
  assert.match(goneHint("gh", "GH_BIN", code("EINVAL"), "win32"), /\.cmd or \.bat shim.*set GH_BIN to the program's own \.exe/);
  assert.equal(goneHint("gh", "GH_BIN", code("ENOENT"), "win32"), "gh isn't installed here");
  assert.ok(Unavailable.prototype instanceof Error);
  assert.equal(typeof GlassWitnessCli, "function");
});

test("windowsMountPath refuses .. segments, in either slash", () => {
  for (const bad of ["C:\\Users\\a\\..\\b", "C:/Users/a/../b", "C:\\..\\x", "D:\\x\\.."]) assert.throws(() => windowsMountPath("t", bad), /\.\. segment/, bad);
  assert.equal(windowsMountPath("t", "C:\\Users\\a..b\\x"), "C:/Users/a..b/x", "a name that merely contains dots is fine");
  assert.equal(windowsMountPath("t", "c:/ok"), "c:/ok");
  assert.throws(() => windowsMountPath("t", "/tmp/a/../b"), /absolute path on a drive/, "also on this computer's stand-in paths");
});

test("on Windows the token's folder is locked to the user before the token file exists", async () => {
  const { makeTokenFile } = await import("../src/bridge.ts");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ggd-tok-"));
  const token = path.join(dir, "data", "bridge.token");
  const events: string[] = [];
  const exec = (c: string, a: string[]): string => {
    if (/icacls/.test(c)) events.push(`${a.at(-1)!.endsWith("(OI)(CI)(F)") ? "folder" : "file"} ${path.basename(a[0])} (token file there: ${fs.existsSync(token)})`);
    return '"a","S-1-5-21-2"';
  };
  makeTokenFile(token, { platform: "win32", exec });
  assert.deepEqual(events, ["folder data (token file there: false)", `file ${path.basename(token)}.${process.pid}.tmp (token file there: false)`]);
  assert.ok(fs.readFileSync(token, "utf8").length >= 32);
  // an existing token is left as it is (the folder is locked again, harmlessly)
  events.length = 0;
  const before = fs.readFileSync(token, "utf8");
  makeTokenFile(token, { platform: "win32", exec });
  assert.deepEqual(events, ["folder data (token file there: true)"]);
  assert.equal(fs.readFileSync(token, "utf8"), before);
  // a Mac or Linux: no icacls, the file is 0600
  const mac = path.join(dir, "mac", "bridge.token");
  makeTokenFile(mac, { platform: "darwin", exec: () => assert.fail("no icacls") });
  assert.equal(fs.statSync(mac).mode & 0o777, 0o600);
  fs.rmSync(dir, { recursive: true, force: true });
});
