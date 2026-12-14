// The shared Terminal Studio: its door (who is at the keys), and the bridge to what only the owner's Mac has.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { BridgeClient, BridgeEstimator, BridgeGitHub, BridgeWork, createBridge, listenOnSocket, syncMirror } from "../src/bridge.ts";
import { parseConfig } from "../src/config.ts";
import { NOT_INSTALLED, type Estimator } from "../src/project/buildtime.ts";
import type { GitHubProvider } from "../src/project/github.ts";
import { LocalWork } from "../src/project/local.ts";
import { tree, Unavailable, type Ion, type State, type WorkProvider } from "../src/project/provider.ts";
import { studioEnv, whoIsHere } from "../src/studio/session.ts";
import type { Whois } from "../src/identity.ts";

const ID = (n: number) => `ion:01M9FS${String(n).padStart(20, "0")}`;
const ion = (n: number, refs: string[], extra: Partial<Ion> = {}): Ion => ({ id: ID(n), title: `task ${n}`, state: "ready", nextAction: "", updatedAt: "2026-12-10T00:00:00Z", holders: [], refs, files: [], cards: [], children: [], ...extra });

/** The owner's GlassWitness, in memory, recording who did what. */
function owners(ions: Ion[]) {
  const did: string[] = [];
  const work = (person: string): WorkProvider => ({
    holder: `person:${person}`,
    list: async (refs) => tree(ions.filter((i) => i.refs.some((r) => refs.includes(r)))),
    claim: async (id) => void did.push(`${person} claim ${id}`),
    release: async (id) => void did.push(`${person} release ${id}`),
    move: async (id, state: State) => void did.push(`${person} move ${id} ${state}`),
    open: async (title, refs) => (did.push(`${person} open ${title} ${refs.join(",")}`), ID(99)),
  });
  return { did, work };
}

async function bridge(extra: { github?: GitHubProvider; estimator?: Estimator } = {}) {
  const ions = [ion(1, ["repo:example-game"]), ion(2, ["repo:other"]), ion(3, ["kind:feature", "repo:example-game"]), ion(4, ["kind:feature", "repo:other"])];
  const o = owners(ions);
  const server = createBridge({ refs: ["repo:example-game"], token: "t0ken", work: o.work, ...extra });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { ...o, server, url, client: (person = "jordan@github", token = "t0ken") => new BridgeClient(url, token, person) };
}

test("the bridge answers only the container's token, and only with the project's Ions", async () => {
  const b = await bridge();
  try {
    await assert.rejects(b.client("jordan@github", "wrong").call("/work/list", { refs: ["repo:example-game"] }), /who are you/);
    await assert.rejects(b.client("jordan@github", "t0ken2").call("/work/list", { refs: ["repo:example-game"] }), /who are you/);
    await assert.rejects(b.client("bad person!").call("/work/list", { refs: ["repo:example-game"] }), /who is at the keys/);
    const work = new BridgeWork(b.client());
    assert.deepEqual((await work.list(["repo:example-game"])).map((i) => i.id), [ID(1), ID(3)]);
    assert.deepEqual((await work.list(["kind:feature"])).map((i) => i.id), [ID(3)], "another project's idea isn't ours to show");
    await assert.rejects(work.list(["repo:other"]), /only the project's refs/);
  } finally {
    b.server.close();
  }
});

test("claims, moves and new Ions act as the person at the keys, and only on the project's Ions", async () => {
  const b = await bridge();
  try {
    const work = new BridgeWork(b.client("jordan@github"));
    await work.claim(ID(1));
    await work.move(ID(3), "ready");
    await assert.rejects(work.claim(ID(2)), /not one of the project's tasks/);
    await assert.rejects(work.move(ID(1), "gone" as State), /state/);
    await work.open("Boats", ["repo:example-game", `parent:${ID(1)}`]);
    await assert.rejects(work.open("Elsewhere", ["repo:other"]), /project's refs/);
    await assert.rejects(work.open("Sneaky", ["repo:example-game", `parent:${ID(2)}`]), /not one of the project's/);
    await assert.rejects(work.open("Odd", ["repo:example-game", "host:mac"]), /refs/);
    assert.deepEqual(b.did, [`jordan@github claim ${ID(1)}`, `jordan@github move ${ID(3)} ready`, `jordan@github open Boats repo:example-game,parent:${ID(1)}`]);
  } finally {
    b.server.close();
  }
});

test("bugs and comments filed through the owner's gh say who wrote them; estimates come back", async () => {
  const filed: string[] = [];
  const github: GitHubProvider = {
    repo: "example-org/example-game",
    list: async () => [],
    detail: async () => ({ body: "", comments: [] }),
    fileBug: async (title, body) => (filed.push(`${title}|${body}`), 7),
    comment: async (t, body) => void filed.push(`#${t.number}|${body}`),
  };
  const estimator: Estimator = { cached: () => undefined, estimate: async (i) => ({ p25: 1, p50: 60, p80: 120, p95: 200, wallP50: 60, wallP80: 120, confidence: "low", references: 1, parts: i.parts.map((title) => ({ title, p50: 30, p80: 60 })) }) as never };
  const b = await bridge({ github, estimator });
  try {
    const gh = new BridgeGitHub(b.client("riley@github"), "example-org/example-game");
    assert.equal(await gh.fileBug("Trooper falls through the floor", "Walk into the north wall."), 7);
    await gh.comment({ kind: "pr", number: 5 }, "Looks good");
    assert.deepEqual(filed, ["Trooper falls through the floor|Walk into the north wall.\n\n— filed by riley@github from the Terminal Studio", "#5|Looks good\n\n— riley@github, from the Terminal Studio"]);
    const est = new BridgeEstimator(b.client());
    assert.equal((await est.estimate({ title: "P0", parts: ["a", "b"] })).p50, 60);
    assert.ok(est.cached({ title: "P0", parts: ["a", "b"] }), "remembered on the studio's side");
  } finally {
    b.server.close();
  }
});

test("the door lets in only the people hub.json lists, as Tailscale names them; never the container itself", async () => {
  const cfg = parseConfig({ sources: [], people: { "jordan@github": "dev", "pat@github": "viewer" }, localOwner: false }, "/tmp");
  const whois = async (addr: string) => (addr === "100.64.0.5" ? { login: "Jordan@github", name: "Jordan" } : addr === "100.64.0.6" ? { login: "eve@github", name: "Eve" } : addr === "100.64.0.7" ? { login: "jordan@github", tags: ["tag:server"] } : undefined);
  const self = new Set(["100.64.0.99", "fd7a:115c:a1e0::99"]);
  const jordan = await whoIsHere("100.64.0.5 51234 22", cfg, whois, self);
  assert.ok(typeof jordan !== "string" && jordan.login === "Jordan@github" && jordan.role === "dev");
  assert.match(String(await whoIsHere("100.64.0.6 1 22", cfg, whois, self)), /not on this hub's list/);
  assert.match(String(await whoIsHere("100.64.0.7 1 22", cfg, whois, self)), /not on this hub's list/, "a tagged machine has nobody behind it");
  assert.match(String(await whoIsHere("127.0.0.1 1 22", cfg, whois, self)), /not on this hub's list/, "the container itself is nobody");
  assert.match(String(await whoIsHere(undefined, cfg, whois, self)), /SSH sessions/);
  assert.match(String(await whoIsHere("not-an-address 1 22", cfg, whois, self)), /SSH sessions/);
  // Found in review (2026-12-12): the untagged studio's machine is its owner's, so Tailscale names its own addresses as the
  // owner. A program on the machine (the builder, running the game's code) connecting to them is nobody.
  const ownerWhois: Whois = async (a) => (self.has(a) || a === "100.64.0.5" ? { login: "jordan@github", tags: [] } : undefined);
  assert.match(String(await whoIsHere("100.64.0.99 40000 22", cfg, ownerWhois, self)), /not on this hub's list/, "its own v4 address");
  assert.match(String(await whoIsHere("fd7a:115c:a1e0::99 40000 22", cfg, ownerWhois, self)), /not on this hub's list/, "its own v6 address");
  assert.notEqual(typeof (await whoIsHere("100.64.0.5 40000 22", cfg, ownerWhois, self)), "string", "the owner from their own computer still comes in");
  // Its own addresses unknown: nobody comes in, rather than anyone who passes as the owner.
  assert.match(String(await whoIsHere("100.64.0.5 40000 22", cfg, ownerWhois, new Set())), /can't learn its own tailnet addresses/);
});

test("the studio gets a fresh environment: who is at the keys, the terminal, and nothing a client sent", () => {
  const env = studioEnv({ login: "jordan@github", name: "Jordan\x1b[2J", role: "dev", via: "tailscale" }, { TERM: "xterm-kitty", NODE_OPTIONS: "--require /tmp/x.js", STUDIO_PERSON: "owner@github", STUDIO_ROLE: "owner", TERM_PROGRAM: "rex\x1b]52;c;x\x07", HOME: "/home/studio" });
  assert.equal(env.STUDIO_PERSON, "jordan@github");
  assert.equal(env.STUDIO_ROLE, "dev");
  assert.equal(env.NODE_OPTIONS, undefined);
  assert.equal(env.TERM, "xterm-kitty");
  assert.equal(env.TERM_PROGRAM, undefined, "a value with control characters is dropped");
  assert.ok(!env.STUDIO_NAME.includes("\x1b"));
});

test("the login shell starts the studio's door whatever is asked: a known view at most, never the client's command", () => {
  const shell = path.join(import.meta.dirname, "../bin/studio-shell");
  const text = fs.readFileSync(shell, "utf8");
  assert.match(text, /exec env -i /);
  assert.ok(!/\$@|\$\*|eval|\$\(/.test(text), "the client's command is never run or expanded");
  assert.match(text, /node \/app\/src\/studio\/session\.ts\s*$/);
  // Run its view logic alone: only an exact "pane VIEW" from the list gets through.
  const head = text.slice(0, text.indexOf("exec env -i"));
  const viewOf = (...args: string[]) => spawnSync("/bin/sh", ["-c", `${head}\nprintf %s "$view"`, "studio-shell", ...args], { encoding: "utf8" }).stdout;
  assert.equal(viewOf("-c", "pane tasks"), "tasks");
  assert.equal(viewOf("-c", "pane world"), "world");
  for (const bad of ["pane tasks; sh", "pane ../etc", "pane  tasks", "pane", "sh", "pane tasks\nsh", "pane $(id)"]) assert.equal(viewOf("-c", bad), "", bad);
  assert.equal(viewOf(), "");
});

test("the door opens one known view, or the whole studio", async () => {
  const { viewFor } = await import("../src/studio/session.ts");
  assert.equal(viewFor("tasks"), "tasks");
  assert.equal(viewFor("--as"), undefined);
  assert.equal(viewFor(undefined), undefined);
});

test("a shared studio's hub is never the owner's computer, and reaches the owner's Mac only through the bridge", () => {
  const base = { sources: [], project: { refs: ["repo:example-game"], phases: [] } };
  assert.doesNotThrow(() => parseConfig({ ...base }, "/tmp"), "the hub's own task list needs no one's memory");
  const cfg = parseConfig({ ...base, shared: { bridge: "http://host.docker.internal:8791", tokenFile: "/run/secrets/bridge-token" } }, "/tmp");
  assert.deepEqual(cfg.shared, { bridge: "http://host.docker.internal:8791", tokenFile: "/run/secrets/bridge-token", live: ["127.0.0.1:7777"] });
  assert.throws(() => parseConfig({ ...base, localOwner: true, shared: { bridge: "http://h:1", tokenFile: "/x" } }, "/tmp"), /never localOwner/);
  assert.throws(() => parseConfig({ ...base, shared: { bridge: "file:///etc", tokenFile: "/x" } }, "/tmp"), /bridge/);
  assert.throws(() => parseConfig({ ...base, shared: { bridge: "http://h:1", tokenFile: "relative" } }, "/tmp"), /absolute/);
});

test("the mirror is fetched with the owner's gh sign-in and checked out at the default branch", async () => {
  const calls: string[][] = [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-mirror-"));
  fs.mkdirSync(path.join(dir, ".git"));
  const origin = "https://github.com/example-org/example-game.git";
  const run = async (args: string[]) => (calls.push(args), args.includes("rev-parse") ? "abc\n" : args.includes("symbolic-ref") ? "origin/main\n" : args.includes("remote.origin.url") ? `${origin}\n` : "");
  assert.equal(await syncMirror("example-org/example-game", dir, run), "abc");
  const fetch = calls.find((c) => c.includes("fetch"))!;
  assert.deepEqual(fetch.slice(0, 4), ["-c", "credential.helper=", "-c", "credential.helper=!gh auth git-credential"]);
  assert.deepEqual(fetch.slice(-6), ["-C", dir, "fetch", "--quiet", "--prune", "origin"]);
  assert.ok(!calls.some((c) => c.includes("set-url")), "the same source: the origin isn't touched");
  // Every git call runs no hooks or file monitors the repo could name.
  for (const c of calls) assert.ok(c.includes("core.hooksPath=/dev/null") && c.includes("core.fsmonitor="), c.join(" "));
  assert.ok(calls.some((c) => c.join(" ").endsWith(`-C ${dir} checkout --quiet --force --detach origin/main`)));
  await assert.rejects(syncMirror("example-org/example-game; rm -rf /", dir, run), /not a GitHub repo/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("with no GitHub the mirror is fetched from the host's own checkout (real git): copied, and kept up with new commits", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hub-local-mirror-"));
  const game = path.join(tmp, "workspace-1a2b3c4d");
  const mirror = path.join(tmp, "mirror", "workspace-1a2b3c4d");
  const git = (...args: string[]) => {
    const r = spawnSync("git", ["-C", game, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  fs.mkdirSync(game);
  git("init", "--quiet", "-b", "main");
  fs.writeFileSync(path.join(game, "README.md"), "one\n");
  git("add", "README.md");
  git("commit", "--quiet", "-m", "one");
  assert.equal(await syncMirror(game, mirror), git("rev-parse", "HEAD"));
  assert.equal(fs.readFileSync(path.join(mirror, "README.md"), "utf8"), "one\n");
  assert.notEqual(fs.statSync(path.join(mirror, "README.md")).ino, fs.statSync(path.join(game, "README.md")).ino);
  fs.writeFileSync(path.join(game, "README.md"), "two\n");
  git("commit", "--quiet", "-am", "two");
  assert.equal(await syncMirror(game, mirror), git("rev-parse", "HEAD"));
  assert.equal(fs.readFileSync(path.join(mirror, "README.md"), "utf8"), "two\n");
  await assert.rejects(syncMirror("relative/../path\nx", mirror), /not a GitHub repo/);
  // The game's source changes (another folder, the same name): the mirror follows it in the same folder, which the
  // container stays mounted on.
  const other = path.join(tmp, "elsewhere", "workspace-1a2b3c4d");
  fs.mkdirSync(other, { recursive: true });
  const git2 = (...args: string[]) => spawnSync("git", ["-C", other, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { encoding: "utf8" }).stdout.trim();
  git2("init", "--quiet", "-b", "trunk");
  fs.writeFileSync(path.join(other, "OTHER.md"), "other\n");
  git2("add", "OTHER.md");
  git2("commit", "--quiet", "-m", "other");
  const inode = fs.statSync(mirror).ino;
  assert.equal(await syncMirror(other, mirror), git2("rev-parse", "HEAD"));
  assert.equal(fs.statSync(mirror).ino, inode, "the same folder");
  assert.ok(fs.existsSync(path.join(mirror, "OTHER.md")) && !fs.existsSync(path.join(mirror, "README.md")), "the new game's files, not the old one's");
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("a repoint cut short by a failed fetch is finished on the next sync, and a mirror with no origin gets one", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-repoint-"));
  fs.mkdirSync(path.join(dir, ".git"));
  let url = "/old/workspace-1a2b3c4d";
  let fetches = 0;
  const calls: string[] = [];
  const run = async (args: string[]) => {
    const line = args.slice(args.indexOf("-C") + 2).join(" ");
    calls.push(line);
    if (line === "remote") return url ? "origin\n" : "";
    if (line.startsWith("config --get remote.origin.url")) return `${url}\n`;
    if (line.startsWith("remote set-url origin ") || line.startsWith("remote add origin ")) return (url = line.split(" ").pop()!), "";
    if (line.startsWith("fetch")) { if (fetches++ === 0) throw new Error("network down"); return ""; }
    if (line.startsWith("symbolic-ref")) return "origin/main\n";
    if (line.startsWith("rev-parse")) return "abc\n";
    return "";
  };
  await assert.rejects(syncMirror("example-org/workspace-1a2b3c4d", dir, run), /network down/);
  assert.equal(url, "https://github.com/example-org/workspace-1a2b3c4d.git");
  assert.ok(!calls.some((c) => c.startsWith("remote set-head")), "not yet: the fetch failed");
  calls.length = 0;
  assert.equal(await syncMirror("example-org/workspace-1a2b3c4d", dir, run), "abc");
  assert.ok(calls.some((c) => c === "remote set-head origin --auto"), "the next sync finishes it: the new game's default branch");
  assert.ok(!fs.existsSync(path.join(dir, ".git", "glassgames-repoint")));
  calls.length = 0;
  await syncMirror("example-org/workspace-1a2b3c4d", dir, run);
  assert.ok(!calls.some((c) => c.startsWith("remote set-head") || c.startsWith("remote set-url")), "done: nothing more to repoint");
  url = "";
  await syncMirror("example-org/workspace-1a2b3c4d", dir, run);
  assert.equal(url, "https://github.com/example-org/workspace-1a2b3c4d.git", "no origin: added");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("the shared studio refuses to start without a terminal, and the studio's code never runs an editor or a browser there", () => {
  const app = fs.readFileSync(path.join(import.meta.dirname, "../src/studio/app.ts"), "utf8");
  // Each way out of the studio is closed in the shared studio before it runs.
  assert.match(app, /function openEditor[^]*?if \(session\.shared\) \{[^]*?return;/);
  assert.match(app, /if \(ch === "o" && t\.url && session\.shared\)/);
  assert.match(app, /session\.shared && !\(sharedLive\(\)\.includes\(target\)\)/);
  const r = spawnSync(process.execPath, [path.join(import.meta.dirname, "../src/studio/app.ts")], { env: { ...process.env, STUDIO_PERSON: "jordan@github" }, encoding: "utf8", timeout: 20_000 });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /needs a terminal/);
});

/** Runs the studio in a pseudo-terminal (python3's pty, on macOS and Linux), presses q once it has drawn, and returns what it drew and how it ended. */
function studioInPty(args: string[], env: NodeJS.ProcessEnv): { exit: number; drawn: string } {
  const driver = `
import os, pty, select, sys, time
pid, fd = pty.fork()
if pid == 0:
    os.execve(sys.argv[1], sys.argv[1:], os.environ)
out, start, sent = b"", time.time(), None
while time.time() - start < 25:
    if select.select([fd], [], [], 0.1)[0]:
        try:
            chunk = os.read(fd, 65536)
        except OSError:
            break
        if not chunk:
            break
        out += chunk
    if sent is None and len(out) > 2000:
        sent = time.time()
    if sent is not None and time.time() - sent > 1.5:
        os.write(fd, b"q")
        sent = float("inf")
else:
    os.kill(pid, 9)
code = os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1])
sys.stdout.buffer.write(out + ("\\nEXIT %d\\n" % code).encode())
`;
  const r = spawnSync("python3", ["-I", "-c", driver, process.execPath, path.join(import.meta.dirname, "../src/studio/app.ts"), ...args], { env, encoding: "utf8", timeout: 40_000 });
  const m = /\nEXIT (-?\d+)\n$/.exec(r.stdout ?? "");
  assert.ok(m, `the pty driver ran: ${r.stderr}`);
  return { exit: Number(m[1]), drawn: r.stdout.slice(0, m.index) };
}

test("a hub with no art source opens the studio: setup writes none for a game without an art command", () => {
  // Found live on 2026-12-12: the first Linux host's studio answered every co-dev with "No such source in hub.json."
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gg-noart-"));
  const repo = path.join(dir, "game");
  fs.mkdirSync(repo);
  spawnSync("git", ["init", "-q", repo]);
  const cfg = { name: "game hub", host: "127.0.0.1", port: 8787, localOwner: true, hostnames: ["localhost"], people: {}, sources: [], dataDir: "data", project: { name: "game", refs: ["repo:game"], phases: [], repo } };
  parseConfig(cfg, dir);
  fs.writeFileSync(path.join(dir, "hub.json"), JSON.stringify(cfg));
  // Nothing of this computer's: no Rex (it would open panes), no GitHub, no GlassWitness.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(REX_|GLASSGAMES_|STUDIO_|TERM_PROGRAM)/.test(k)));
  try {
    for (const args of [["--pane", "overview"], []]) {
      const r = studioInPty(["--config", path.join(dir, "hub.json"), "--no-watch", ...args], { ...env, TERM: "xterm-256color", HOME: dir, LANG: "en_US.UTF-8" });
      assert.doesNotMatch(r.drawn, /No such source/, `studio ${args.join(" ")}`);
      assert.equal(r.exit, 0, `studio ${args.join(" ")} drew, and q left it: ${r.drawn.slice(-400)}`);
    }
    // A source asked for by name must still be there.
    const r = spawnSync("python3", ["-I", "-c", "import pty,sys; sys.exit(pty.spawn(sys.argv[1:]) >> 8)", process.execPath, path.join(import.meta.dirname, "../src/studio/app.ts"), "--config", path.join(dir, "hub.json"), "--source", "nope"], { env: { ...env, TERM: "xterm-256color", HOME: dir }, encoding: "utf8", timeout: 20_000, input: "" });
    assert.match(r.stdout, /No such source in hub\.json/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a stranger's request to the bridge gets nothing, even the shape of an answer", async () => {
  const b = await bridge();
  try {
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request(`${b.url}/work/list`, { method: "POST" }, (res) => (res.resume(), resolve(res.statusCode ?? 0)));
      req.on("error", reject);
      req.end("{}");
    });
    assert.equal(status, 401);
  } finally {
    b.server.close();
  }
});

test("a new task under the bridge has at most one parent, and it must be the project's", async () => {
  const b = await bridge();
  try {
    const work = new BridgeWork(b.client("jordan@github"));
    await assert.rejects(work.open("Two parents", ["repo:example-game", `parent:${ID(1)}`, `parent:${ID(2)}`]), /one parent/);
    await assert.rejects(work.open("Outside", ["repo:example-game", `parent:${ID(2)}`]), /not one of the project's/);
  } finally {
    b.server.close();
  }
});

test("the tools' errors on the owner's Mac stay there: the studio gets a reference", async () => {
  const logged: string[] = [];
  const ions = [ion(1, ["repo:example-game"])];
  const o = owners(ions);
  const server = createBridge({ refs: ["repo:example-game"], token: "t0ken", work: (p) => ({ ...o.work(p), claim: async () => { throw new Error("glasswitness: /Users/owner/.glasswitness/db locked"); } }), log: (l) => logged.push(l) });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    const c = new BridgeClient(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, "t0ken", "jordan@github");
    await assert.rejects(new BridgeWork(c).claim(ID(1)), (e: Error) => /couldn't do that \(ref [0-9a-f]{8}\)/.test(e.message) && !e.message.includes("/Users"));
    assert.match(logged[0], /\/Users\/owner/);
  } finally {
    server.close();
  }
});

test("the bridge service runs the bridge as the owner on loopback, with the mirror beside the hub, and restarts it", async () => {
  const svc = await import("../src/bridge_service.ts");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "hub-svc-"));
  const calls: string[][] = [];
  if (process.platform === "darwin") {
    const file = svc.install({ config: "/x/hub.json", game: "example-game", home, exec: (c, a) => (calls.push([c, ...a]), "") });
    const text = fs.readFileSync(file, "utf8");
    assert.match(text, /<string>dev\.glassgames\.bridge<\/string>/);
    assert.match(text, /<string>bridge-serve<\/string>/);
    assert.match(text, /hub-mirror\/example-game<\/string>/);
    assert.match(text, /<key>KeepAlive<\/key><true\/>/);
    assert.deepEqual(calls.map((c) => c.slice(0, 2)), [["launchctl", "bootout"], ["launchctl", "bootstrap"]]);
  }
  assert.ok(svc.plist({ node: "/n", config: "/c&<x>", port: 8791, home: "/h" }).includes("/c&amp;&lt;x&gt;"), "paths are escaped in the definition");
  fs.rmSync(home, { recursive: true, force: true });
});

test("the door, the studio's panes and the workspace's remote panes know the same views", async () => {
  const { VIEWS } = await import("../src/studio/session.ts");
  const { REMOTE_VIEWS } = await import("../src/workspace/layouts.ts");
  const shell = fs.readFileSync(path.join(import.meta.dirname, "../bin/studio-shell"), "utf8");
  const inShell = shell.match(/^\s*(tasks(?:\|\w+)+\)) view="\$v"/m)![1].slice(0, -1).split("|");
  assert.deepEqual([...inShell].sort(), [...VIEWS].sort());
  assert.deepEqual([...REMOTE_VIEWS].sort(), [...VIEWS].sort());
  assert.throws(() => parseConfig({ sources: [], github: "example-org/.." }, "/tmp"), /owner\/repo/);
});

test("the Linux service is a systemd user unit for the same bridge, installed and checked like launchd's", async () => {
  const svc = await import("../src/bridge_service.ts");
  const text = svc.unit({ node: "/usr/bin/node", config: "/my hub/hub.json", mirror: "/m/example-game", port: 8791, home: "/home/me" });
  assert.match(text, /^ExecStart=.*"bridge-serve" "--config" "\/my hub\/hub\.json" "--port" "8791" "--mirror" "\/m\/example-game"$/m);
  assert.match(text, /^Restart=always$/m);
  assert.match(text, /^WantedBy=default\.target$/m);
  assert.match(text, /^Environment="PATH=\/usr\/local\/bin:\/usr\/bin:\/bin:.*\/home\/me\/\.local\/bin:\/usr\/bin"$/m);
  assert.ok(!/127\.0\.0\.1|0\.0\.0\.0/.test(text), "the unit names no address: the bridge itself binds loopback");
  // systemd reads %, $ and quotes inside a command line: they must come out literal.
  const odd = svc.unit({ node: "/n", config: '/a"b%c$d\\e', port: 1, home: "/h" });
  assert.ok(odd.includes('"/a\\"b%%c$$d\\\\e"'), odd);

  const home = fs.mkdtempSync(path.join(os.tmpdir(), "hub-svc-linux-"));
  const calls: string[][] = [];
  const file = svc.install({ config: "/x/hub.json", home, platform: "linux", exec: (c, a) => (calls.push([c, ...a]), a.includes("is-active") ? "inactive\n" : "") });
  assert.equal(file, path.join(home, ".config", "systemd", "user", "glassgames-bridge.service"));
  // On Linux the bridge listens on a socket in the runtime folder, not a port: a container there can't reach loopback.
  assert.match(fs.readFileSync(file, "utf8"), /^ExecStart=.*"--socket" "[^"]+\/glassgames\/bridge\.sock"/m);
  assert.doesNotMatch(fs.readFileSync(file, "utf8"), /"--port"/);
  assert.deepEqual(calls.map((c) => c.slice(1, 3).join(" ")), ["--user is-active", "--user daemon-reload", "--user enable"]);
  assert.deepEqual(calls[2].slice(-2), ["--now", "glassgames-bridge.service"]);
  // Already running: it's restarted to take the new definition.
  calls.length = 0;
  svc.install({ config: "/x/hub.json", home, platform: "linux", exec: (c, a) => (calls.push([c, ...a]), a.includes("is-active") ? "active\n" : "") });
  assert.equal(calls.at(-1)![2], "restart");
  calls.length = 0;
  svc.uninstall({ home, platform: "linux", exec: (c, a) => (calls.push([c, ...a]), "") });
  assert.ok(!fs.existsSync(file));
  assert.deepEqual(calls.map((c) => c[2]), ["disable", "daemon-reload"]);
  fs.rmSync(home, { recursive: true, force: true });

  // Status needs both: the unit active and its socket answering 401.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-sock-"));
  const socket = path.join(dir, "bridge.sock");
  const server = http.createServer((_q, r) => r.writeHead(401, { "x-glassgames-bridge": "1" }).end());
  await new Promise<void>((r) => server.listen(socket, r));
  try {
    assert.match(await svc.status({ socket, platform: "linux", exec: () => "active\n" }), /running, answering on unix:/);
    assert.match(await svc.status({ socket, platform: "linux", exec: () => { throw Object.assign(new Error("x"), { stdout: "failed\n" }); } }), /something else is answering/);
  } finally {
    server.close();
  }
  assert.match(await svc.status({ socket: path.join(dir, "none.sock"), platform: "linux", exec: () => "active\n" }), /running; nothing answering.*journalctl/);
  fs.rmSync(dir, { recursive: true, force: true });
  assert.equal(svc.linuxSocket("/home/me", { XDG_RUNTIME_DIR: "/run/user/1000" }), "/run/user/1000/glassgames/bridge.sock");
  assert.equal(svc.linuxSocket("/home/me", {}), "/home/me/.local/state/glassgames/bridge.sock");
});

test("on a Linux host the studio reaches the bridge through a socket only its owner may open", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-sock-"));
  const file = path.join(dir, "run", "bridge.sock");
  const server = createBridge({ refs: ["repo:example-game"], token: "t0ken", work: (person) => new LocalWork(path.join(dir, "data"), person) });
  try {
    // A leftover socket is replaced; a file that isn't one is never removed.
    fs.writeFileSync(path.join(dir, "plain"), "x");
    await assert.rejects(listenOnSocket(http.createServer(), path.join(dir, "plain"), () => {}), /isn't a socket/);
    assert.ok(fs.existsSync(path.join(dir, "plain")));
    await new Promise<void>((r) => void listenOnSocket(server, file, r));
    assert.equal(fs.statSync(file).mode & 0o777, 0o600, "only the owner's uid (the studio's, in the container) may connect");
    // A second bridge can't take a live one's socket.
    await assert.rejects(listenOnSocket(http.createServer(), file, () => {}), /already listening/);
    const url = `unix:${file}`;
    const jordan = new BridgeWork(new BridgeClient(url, "t0ken", "jordan@github"));
    const id = await jordan.open("Slime", ["repo:example-game"]);
    assert.deepEqual((await jordan.list(["repo:example-game"])).map((t) => t.id), [id]);
    await assert.rejects(new BridgeWork(new BridgeClient(url, "wrong", "jordan@github")).list(["repo:example-game"]), (e: Error & { status?: number }) => e.status === 401);
    // The config takes a socket address, and nothing that climbs out of its folder.
    const base = { sources: [], project: { refs: ["repo:example-game"], phases: [] } };
    assert.equal(parseConfig({ ...base, shared: { bridge: "unix:/run/bridge/bridge.sock", tokenFile: "/run/hub/bridge-token" } }, ".").shared?.bridge, "unix:/run/bridge/bridge.sock");
    for (const bad of ["unix:bridge.sock", "unix:/run/../etc/x", "unix:/a b", "file:/run/bridge.sock"]) assert.throws(() => parseConfig({ ...base, shared: { bridge: bad, tokenFile: "/t" } }, "."), /shared\.bridge/, bad);
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the bridge works over the hub's own task list: ids of any provider are checked, and only the project's tasks are touched", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-bridge-work-"));
  const mine = new LocalWork(dir, "owner");
  const outside = await mine.open("Someone else's", ["repo:other"]);
  const server = createBridge({ refs: ["repo:example-game"], token: "t0ken", work: (person) => new LocalWork(dir, person) });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const jordan = new BridgeWork(new BridgeClient(url, "t0ken", "jordan@github"));
    const id = await jordan.open("Slime", ["repo:example-game"]);
    const sub = await jordan.open("Hop", ["repo:example-game", `parent:${id}`]);
    await jordan.claim(id, 30);
    const [t] = await jordan.list(["repo:example-game"]);
    assert.deepEqual([t.id, t.holders[0].holder, t.children.map((c) => c.id)], [id, jordan.holder, [sub]]);
    await jordan.move(sub, "active");
    await jordan.release(id);
    // Ids that are well formed but aren't the project's, and ids that aren't ids at all.
    await assert.rejects(jordan.claim(outside), /not one of the project's tasks/);
    await assert.rejects(jordan.move("gh:12", "done"), /not one of the project's tasks/);
    // A connector's ids run past 40 characters (a name and a UUID): they reach the ownership check, not "id?".
    await assert.rejects(jordan.claim("linear:3f2b8c1e-5d4a-4b7e-9c2f-1a2b3c4d5e6f"), /not one of the project's tasks/);
    await assert.rejects(jordan.release(`tracker:${"a".repeat(63)}`), /not one of the project's tasks/);
    for (const bad of ["../../etc/passwd", "task:abc", "ion:../x", "x".repeat(300), "gh:1\n2"]) await assert.rejects(jordan.claim(bad), /work item id|id\?/, bad);
    await assert.rejects(jordan.open("Sneaky", ["repo:example-game", `parent:${outside}`]), /not one of the project's tasks/);
  } finally {
    server.close();
  }
});

test("when a tool the bridge uses isn't installed, the studio gets a plain answer, not a fault or a path", async () => {
  const logs: string[] = [];
  const gone = new Unavailable("GlassWitness isn't installed at /Users/owner/bin/glasswitness");
  const estimator: Estimator = { cached: () => undefined, estimate: async () => Promise.reject(new Unavailable(NOT_INSTALLED)) };
  const work = (): WorkProvider => ({ holder: "person:x", list: async () => Promise.reject(gone), claim: async () => {}, release: async () => {}, move: async () => {}, open: async () => "x" });
  const server = createBridge({ refs: ["repo:example-game"], token: "t0ken", work, estimator, log: (l) => logs.push(l) });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    const c = new BridgeClient(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, "t0ken", "jordan@github");
    await assert.rejects(new BridgeEstimator(c).estimate({ title: "t", parts: [] }), (e: Error) => e instanceof Unavailable && e.message === NOT_INSTALLED);
    await assert.rejects(new BridgeWork(c).list(["repo:example-game"]), (e: Error) => /isn't available/.test(e.message) && !e.message.includes("/Users"));
    assert.ok(logs.some((l) => l.includes("/Users/owner")), "the detail stays in the Mac's log");
  } finally {
    server.close();
  }
});

test("the bridge won't start on a token file that is empty or that others can read", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-token-"));
  const cfg = path.join(dir, "hub.json");
  fs.writeFileSync(cfg, JSON.stringify({ dataDir: path.join(dir, "data"), sources: [], project: { refs: ["repo:example-game"], phases: [] } }));
  const token = path.join(dir, "bridge.token");
  const start = () => spawnSync(process.execPath, [path.join(import.meta.dirname, "../src/bridge.ts"), "--config", cfg, "--token-file", token, "--port", "0"], { encoding: "utf8", timeout: 20_000 });
  try {
    fs.writeFileSync(token, "", { mode: 0o600 });
    const empty = start();
    assert.equal(empty.status, 1);
    assert.match(empty.stderr, /no usable token/);
    fs.writeFileSync(token, "x".repeat(43), { mode: 0o644 });
    fs.chmodSync(token, 0o644);
    const loose = start();
    assert.equal(loose.status, 1);
    assert.match(loose.stderr, /can be read by others/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test("the studio's door is its own SSH server: the tailnet only, the studio user only, its login shell only, nothing forwarded", () => {
  // The no-policy design (owner, 2026-12-12): Tailscale SSH is off, so this server and the door's whois are the gate.
  const root = path.join(import.meta.dirname, "..");
  const conf = fs.readFileSync(path.join(root, "docker/sshd_config"), "utf8");
  const setting = (k: string) => [...conf.matchAll(new RegExp(`^${k}\\s+(.+)$`, "gm"))].map((m) => m[1].trim());
  assert.deepEqual(setting("AllowUsers"), ["studio"]);
  assert.deepEqual(setting("PermitRootLogin"), ["no"]);
  assert.deepEqual(setting("DisableForwarding"), ["yes"]);
  assert.deepEqual(setting("PermitTunnel"), ["no"]);
  assert.deepEqual(setting("PermitUserEnvironment"), ["no"]);
  assert.deepEqual(setting("PermitUserRC"), ["no"]);
  assert.deepEqual(setting("PubkeyAuthentication"), ["no"]);
  assert.deepEqual(setting("KbdInteractiveAuthentication"), ["no"]);
  assert.deepEqual(setting("UsePAM"), ["yes"], "PAM decides who may use the empty password: the studio user alone");
  assert.equal(setting("Subsystem").length, 0, "no sftp");
  assert.equal(setting("AcceptEnv").length, 0, "nothing from the client's environment");
  assert.equal(setting("ForceCommand").length, 0);
  assert.ok(setting("HostKey").every((k) => k.startsWith("/var/lib/tailscale/ssh/")), "host keys kept with the machine's state");
  // PAM: the studio user, and nobody else, gets in without a password.
  const pam = fs.readFileSync(path.join(root, "docker/pam-sshd"), "utf8").split("\n").filter((l) => l.trim() && !l.startsWith("#")).map((l) => l.trim().split(/\s+/));
  for (const kind of ["auth", "account"]) {
    const rows = pam.filter((r) => r[0] === kind);
    assert.deepEqual(rows.map((r) => r[1] === "[success=1" ? r.slice(1, 3).join(" ") + " " + r.slice(3).join(" ") : r.slice(1).join(" ")), ["[success=1 default=ignore] pam_succeed_if.so quiet user = studio", "requisite pam_deny.so", "required pam_permit.so"], kind);
  }
  assert.deepEqual(pam.filter((r) => r[0] === "password").map((r) => r.slice(1).join(" ")), ["requisite pam_deny.so"]);
  assert.ok(!pam.some((r) => /pam_(env|motd|unix|loginuid|limits)\.so/.test(r.join(" "))), "nothing read from the user's files or the client");
  // The entrypoint: Tailscale SSH off, port 22 from tailscale0 alone (v4 and v6), the door started after the sign-in.
  const entry = fs.readFileSync(path.join(root, "docker/entrypoint.sh"), "utf8");
  assert.doesNotMatch(entry, /--ssh\b/);
  for (const ipt of ["iptables", "ip6tables"]) {
    const accept = entry.indexOf(`${ipt} -A INPUT -p tcp --dport 22 -i tailscale0 -j ACCEPT`);
    const reject = entry.indexOf(`${ipt} -A INPUT -p tcp --dport 22 -j REJECT`);
    assert.ok(accept > 0 && reject > accept, `${ipt}: 22 from the tailnet, then refused`);
  }
  assert.ok(entry.indexOf("/usr/sbin/sshd -D") > entry.indexOf("tailscale up $TS_UP"), "the door opens once the machine is on the tailnet");
  // Not over loopback (found in review: the machine's own tailnet address arrives on lo, and Tailscale names it as the
  // owner), and the studio opens no connection to the tailnet's other machines beyond the live streams' ports.
  for (const ipt of ["iptables", "ip6tables"]) {
    // The refusal that holds: on the way out (live, 2026-12-12: tailscaled's own INPUT chain comes first and accepts the
    // machine's own address on lo; it adds nothing to OUTPUT).
    const outReject = entry.indexOf(`${ipt} -A OUTPUT -o lo -p tcp --dport 22 -j REJECT`);
    const outAccept = entry.indexOf(`${ipt} -A OUTPUT -o lo -j ACCEPT`);
    assert.ok(outReject > 0 && outAccept > outReject, `${ipt}: 22 refused going out over loopback before loopback is accepted`);
    const loReject = entry.indexOf(`${ipt} -A INPUT -i lo -p tcp --dport 22 -j REJECT`);
    const loAccept = entry.indexOf(`${ipt} -A INPUT -i lo -j ACCEPT`);
    assert.ok(loReject > 0 && loAccept > loReject, `${ipt}: 22 refused on loopback before loopback is accepted`);
    const studioOut = entry.indexOf(`${ipt} -A OUTPUT -o tailscale0 -m owner --uid-owner "$STUDIO" -j REJECT`);
    const allOut = entry.indexOf(`${ipt} -A OUTPUT -o tailscale0 -j ACCEPT`);
    assert.ok(studioOut > 0 && allOut > studioOut, `${ipt}: the studio's new connections on the tailnet refused before the rest is accepted`);
    assert.match(entry, new RegExp(`${ipt} -A INPUT -p tcp --dport 22 -i tailscale0 -m conntrack --ctstate NEW -m connlimit`), `${ipt}: a per-address limit on new connections`);
  }
  // The image: the studio user's password locked (nothing inside can su to it), no host keys baked into the image.
  const docker = fs.readFileSync(path.join(root, "Dockerfile"), "utf8");
  assert.match(docker, /usermod --lock studio/);
  assert.match(docker, /rm -f \/etc\/ssh\/ssh_host_\*/);
  assert.match(docker, /COPY docker\/pam-sshd \/etc\/pam\.d\/sshd/);
});
