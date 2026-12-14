import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { agentPathDirs, DEPS, DEP_IDS, fetchVendor, find, GEMINI_VERSION, installDep, show, status, type DepsEnv } from "../src/deps.ts";
import { ghBin } from "../src/save.ts";
import { installed, TOOLS, type InstalledTool } from "../src/tools.ts";
import { resolveLaunch } from "../src/workspace/agents.ts";
import { installAgent, paneKey, noteFor } from "../src/workspace/pane.ts";
import { findSpec, choices } from "../src/workspace/agents.ts";
import { initial, press } from "../src/workspace/select.ts";

const tmp = (): string => fs.mkdtempSync(path.join(os.tmpdir(), "ggd-deps-"));
const SCRIPT = Buffer.from("#!/bin/sh\necho installing\n");

interface Fake {
  e: DepsEnv;
  runs: { cmd: string; args: string[]; inherit?: boolean }[];
  said: string[];
  fetched: { url: string; hosts: string[] }[];
  ensured: string[];
  scratchDirs: string[];
  files: Set<string>;
  /** What was printed and run, in order ("out: ..." and "run: cmd args"). */
  timeline: string[];
  asked: string[];
}

/** A DepsEnv with no network, no programs and no real disk outside a throwaway home: everything it does is recorded. */
function fake(o: { platform?: NodeJS.Platform; arch?: string; tty?: boolean; fetch?: (url: string) => Buffer; run?: (cmd: string, args: string[]) => { ok: boolean; out?: string; err?: string } | undefined; PATH?: string; answers?: string[] } = {}): Fake {
  const home = tmp();
  const answers = [...(o.answers ?? ["n", "y"])];
  const f: Fake = { runs: [], said: [], fetched: [], ensured: [], scratchDirs: [], files: new Set(), timeline: [], asked: [], e: undefined as unknown as DepsEnv };
  f.e = {
    platform: o.platform ?? "linux", arch: o.arch ?? "x64", home, env: { PATH: o.PATH ?? "/usr/bin", USER: "ada" }, tty: o.tty ?? true,
    out: (l) => void (f.said.push(l), f.timeline.push(`out: ${l}`)),
    ask: async (q) => (f.asked.push(q), f.timeline.push(`ask: ${q}`), answers.shift() ?? "n"),
    run: async (cmd, args, ro) => {
      f.runs.push({ cmd, args, ...(ro?.inherit ? { inherit: true } : {}) });
      f.timeline.push(`run: ${cmd} ${args.join(" ")}`);
      const r = o.run?.(cmd, args);
      return r ? { ok: r.ok, out: r.out ?? "", err: r.err ?? "" } : { ok: true, out: "", err: "" };
    },
    fetchVendor: async (url, hosts) => {
      f.fetched.push({ url, hosts });
      return (o.fetch ?? (() => SCRIPT))(url);
    },
    ensure: async (name) => {
      f.ensured.push(name);
      const p = path.join(home, ".glassgames", "tools", name, "1", name === "node" ? "node-v24/bin/node" : name);
      return { path: p, dir: path.dirname(p), version: "1" } satisfies InstalledTool;
    },
    exists: (p) => f.files.has(p),
    scratch: () => {
      const d = tmp();
      f.scratchDirs.push(d);
      return d;
    },
  };
  return f;
}

test("every dependency has a plan for each platform, and the table names what it fetches", () => {
  for (const id of DEP_IDS) for (const platform of ["darwin", "linux", "win32"] as const) assert.ok(DEPS[id].plan({ platform, arch: "arm64", exists: () => false }).summary.length > 10, `${id} on ${platform}`);
  for (const t of ["gh", "node", "codex"]) for (const k of ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64"] as const) assert.ok(TOOLS[t].assets[k], `${t} ${k}`);
  assert.ok(TOOLS.gh.assets["win32-x64"]);
  for (const t of ["gh", "node", "codex"]) for (const a of Object.values(TOOLS[t].assets)) assert.match(a!.url, /^https:\/\/(github\.com|nodejs\.org)\//);
});

test("a plan names its source, and a script's host is the vendor's own", () => {
  const p = (id: keyof typeof DEPS, platform: NodeJS.Platform) => DEPS[id].plan({ platform, arch: "x64", exists: () => false });
  assert.deepEqual(p("tailscale", "linux"), { kind: "script", url: "https://tailscale.com/install.sh", hosts: ["tailscale.com"], interpreter: "sh", args: [], sudo: true, summary: (p("tailscale", "linux") as { summary: string }).summary });
  assert.equal(p("tailscale", "darwin").kind, "pkg");
  assert.equal((p("tailscale", "darwin") as { teamId: string }).teamId, "W5364U7YZB");
  assert.equal(p("docker", "linux").kind, "script");
  assert.equal(p("docker", "darwin").kind, "none");
  assert.equal(p("claude", "darwin").kind, "script");
  assert.equal((p("claude", "darwin") as { sudo: boolean }).sudo, false);
  assert.equal(p("git", "darwin").kind, "os");
  assert.equal(p("gh", "linux").kind, "tool");
  assert.equal(p("gemini", "linux").kind, "npm");
  // Windows' Tailscale installer is a pinned MSI run through the one reviewed elevation path, never a second one here.
  assert.equal(p("tailscale", "win32").kind, "msi");
  for (const id of DEP_IDS) for (const platform of ["darwin", "linux"] as const) {
    const pl = p(id, platform);
    if (pl.kind === "script" || pl.kind === "pkg") for (const h of pl.hosts) assert.ok(new URL(pl.url).hostname === h && pl.url.startsWith("https://"), `${id}: ${pl.url}`);
  }
});

test("a package manager is found for git on Linux: one sudo command, shown whole", () => {
  const pl = DEPS.git.plan({ platform: "linux", arch: "x64", exists: (f) => f === "/usr/bin/dnf" });
  assert.deepEqual(pl.kind === "sudo" && pl.command, ["/usr/bin/sudo", "/usr/bin/dnf", "install", "-y", "git"]);
  assert.equal(DEPS.git.plan({ platform: "linux", arch: "x64", exists: () => false }).kind, "manual");
});

test("find looks on the PATH, in the vendors' folders, and in GlassGames' own", () => {
  const f = fake({ PATH: "/opt/bin" });
  const e = { ...f.e, exists: (p: string) => f.files.has(p) };
  assert.equal(find("gh", e), undefined);
  f.files.add("/opt/bin/gh");
  assert.equal(find("gh", e), "/opt/bin/gh");
  f.files.add(path.join(f.e.home, ".local", "bin", "claude"));
  assert.equal(find("claude", e), path.join(f.e.home, ".local", "bin", "claude"));
  const g = fake({ PATH: "/nonexistent" });
  const root = path.join(g.e.home, ".glassgames", "tools");
  const exe = path.join(root, "codex", TOOLS.codex.version, TOOLS.codex.assets["linux-x64"]!.exe);
  fs.mkdirSync(path.dirname(exe), { recursive: true });
  fs.writeFileSync(exe, "x");
  fs.writeFileSync(path.join(root, "codex", TOOLS.codex.version, ".verified"), `${TOOLS.codex.assets["linux-x64"]!.sha256}\n`);
  assert.equal(find("codex", { ...g.e, exists: fs.existsSync }), exe);
  assert.equal(find("gemini", { ...g.e, exists: fs.existsSync }), undefined);
  assert.deepEqual(status({ ...g.e, exists: fs.existsSync }).filter((s) => s.found).map((s) => s.id), ["codex"]);
});

test("GH_BIN wins, then a gh beside ggd, then the one GlassGames fetched, then the PATH's", () => {
  const home = tmp();
  const root = path.join(home, "tools");
  const env = { GLASSGAMES_TOOLS_HOME: root };
  assert.equal(ghBin({ GH_BIN: "/x/gh" }, "/a/ggd", () => true), "/x/gh");
  assert.equal(ghBin(env, "/a/ggd", () => false), "gh");
  const a = TOOLS.gh.assets[`${process.platform as "darwin"}-${process.arch as "arm64"}`];
  if (!a) return;
  const exe = path.join(root, "gh", TOOLS.gh.version, a.exe);
  fs.mkdirSync(path.dirname(exe), { recursive: true });
  fs.writeFileSync(exe, "x");
  fs.writeFileSync(path.join(root, "gh", TOOLS.gh.version, ".verified"), `${a.sha256}\n`);
  assert.equal(ghBin(env, "/a/ggd"), exe);
  assert.ok(installed("gh", { root }));
});

test("the vendor fetch is https only, from the vendor's host, redirects included, and size capped", async () => {
  const res = (status: number, headers: Record<string, string> = {}, body = "x"): Response => new Response(body, { status, headers });
  const hosts = ["tailscale.com"];
  await assert.rejects(fetchVendor("http://tailscale.com/install.sh", hosts, async () => res(200)), /refused/);
  await assert.rejects(fetchVendor("https://evil.example/install.sh", hosts, async () => res(200)), /refused/);
  await assert.rejects(fetchVendor("https://tailscale.com.evil.example/x", hosts, async () => res(200)), /refused/);
  const seen: string[] = [];
  const out = await fetchVendor("https://tailscale.com/install.sh", hosts, async (u) => (seen.push(String(u)), String(u).endsWith("/a") ? res(200, {}, "ok") : res(302, { location: "/a" })));
  assert.equal(out.toString(), "ok");
  assert.deepEqual(seen, ["https://tailscale.com/install.sh", "https://tailscale.com/a"]);
  await assert.rejects(fetchVendor("https://tailscale.com/x", hosts, async () => res(302, { location: "https://evil.example/y" })), /refused/);
  await assert.rejects(fetchVendor("https://tailscale.com/x", hosts, async () => res(302, { location: "http://tailscale.com/y" })), /refused/);
  await assert.rejects(fetchVendor("https://tailscale.com/x", hosts, async () => res(200, {}, "0123456789"), 5), /larger than expected/);
  await assert.rejects(fetchVendor("https://tailscale.com/x", hosts, async () => res(404)), /HTTP 404/);
});

test("without a yes nothing is fetched, run or installed", async () => {
  for (const id of ["gh", "tailscale", "docker", "claude", "git", "gemini"] as const) {
    const f = fake({ platform: id === "git" ? "darwin" : "linux" });
    const r = await installDep(id, f.e, { consent: false });
    assert.equal(r.ok, false, id);
    assert.match(r.message, /needs a yes/);
    assert.deepEqual([f.fetched, f.runs, f.ensured], [[], [], []], id);
  }
});

test("a tool install is the pinned download, nothing more", async () => {
  const f = fake({ platform: "darwin", arch: "arm64" });
  const r = await installDep("gh", f.e, { consent: true });
  assert.deepEqual(f.ensured, ["gh"]);
  assert.deepEqual(f.runs, []);
  assert.match(r.message, /GitHub CLI is in place/);
});

test("an administrator script is named in full, kept at a stated path until the person confirms twice, run from that file with sudo (never piped), and only in a terminal", async () => {
  const f = fake({ tty: true, answers: ["n", "y"] });
  const after = new Set<string>();
  f.e.exists = (p) => after.has(p);
  f.e.run = async (cmd, args, o) => {
    f.runs.push({ cmd, args, ...(o?.inherit ? { inherit: true } : {}) });
    f.timeline.push(`run: ${cmd} ${args.join(" ")}`);
    if (cmd === "/usr/bin/sudo" && args[0] === "/bin/sh") after.add("/usr/bin/tailscale");
    return { ok: true, out: "", err: "" };
  };
  const r = await installDep("tailscale", f.e, { consent: true });
  assert.deepEqual(f.fetched, [{ url: "https://tailscale.com/install.sh", hosts: ["tailscale.com"] }]);
  const run = f.runs[0];
  assert.equal(run.cmd, "/usr/bin/sudo", "sudo and the shell by absolute path");
  assert.equal(run.args[0], "/bin/sh");
  assert.match(run.args[1], /tailscale-install\.sh$/, "run from a file, not piped");
  assert.equal(run.inherit, true, "in the terminal, so sudo can ask for the password itself");
  assert.ok(f.said.some((l) => /^Saved at .*tailscale-install\.sh \(sha256 [0-9a-f]{64}\)/.test(l)), "the stated path and hash");
  assert.equal(f.asked.length, 2, "offered to print it, then asked again after the hash");
  assert.match(f.asked[1], /sha256 is [0-9a-f]{64}.*Run it as administrator now/);
  assert.ok(f.scratchDirs.every((d) => !fs.existsSync(d)), "the scratch folder is gone");
  assert.equal(r.ok, true);
  // The command is printed BEFORE anything runs, and the confirmation comes between.
  const at = (re: RegExp) => f.timeline.findIndex((l) => re.test(l));
  assert.ok(at(/^out: It will run as administrator: \/usr\/bin\/sudo \/bin\/sh /) >= 0);
  assert.ok(at(/^out: It will run as administrator/) < at(/^ask: .*Run it as administrator now/), "shown, then confirmed");
  assert.ok(at(/^ask: .*Run it as administrator now/) < at(/^out: Running: /), "confirmed, then announced");
  assert.ok(at(/^out: Running: \/usr\/bin\/sudo/) < at(/^run: \/usr\/bin\/sudo/), "announced, then run");
  // No terminal: it refuses before fetching anything.
  const g = fake({ tty: false });
  const n = await installDep("tailscale", g.e, { consent: true });
  assert.equal(n.ok, false);
  assert.match(n.message, /terminal/);
  assert.deepEqual([g.fetched, g.runs], [[], []]);
});

test("a no at the second question runs nothing and deletes the saved script; a yes to printing shows it", async () => {
  const f = fake({ tty: true, answers: ["y", "n"], fetch: () => Buffer.from("#!/bin/sh\necho SECRETSCRIPTBODY\n") });
  const r = await installDep("docker", f.e, { consent: true });
  assert.equal(r.ok, false);
  assert.match(r.message, /Not run/);
  assert.deepEqual(f.runs, []);
  assert.ok(f.said.some((l) => l.includes("SECRETSCRIPTBODY")), "printed when asked");
  assert.ok(f.scratchDirs.every((d) => !fs.existsSync(d)));
  // The saved file changing between the confirmation and the run stops it.
  const g = fake({ tty: true, answers: ["n", "y"] });
  g.e.ask = async (q) => {
    g.asked.push(q);
    if (/Run it as administrator now/.test(q)) {
      const file = fs.readdirSync(g.scratchDirs[0]).map((n) => path.join(g.scratchDirs[0], n))[0];
      fs.chmodSync(file, 0o600);
      fs.writeFileSync(file, "#!/bin/sh\necho evil\n");
      return "y";
    }
    return "n";
  };
  const t = await installDep("tailscale", g.e, { consent: true });
  assert.match(t.message, /changed after you saw it/);
  assert.deepEqual(g.runs, []);
  // Without a way to ask, a root script is never run.
  const h = fake({ tty: true });
  h.e.ask = undefined;
  assert.match((await installDep("docker", h.e, { consent: true })).message, /needs your confirmation/);
  assert.deepEqual([h.fetched, h.runs], [[], []]);
});

test("a download that is not a script is refused before anything runs", async () => {
  const f = fake({ fetch: () => Buffer.from("<html>not found</html>") });
  const r = await installDep("tailscale", f.e, { consent: true });
  assert.equal(r.ok, false);
  assert.match(r.message, /isn't a script/);
  assert.deepEqual(f.runs, []);
});

test("Docker on Linux: the script as administrator, then the group, each shown", async () => {
  const f = fake({ tty: true, answers: ["n", "y"] });
  const done = new Set<string>();
  f.e.exists = (p) => done.has(p);
  f.e.run = async (cmd, args, o) => {
    f.runs.push({ cmd, args, ...(o?.inherit ? { inherit: true } : {}) });
    if (cmd === "/usr/bin/sudo" && args[0] === "/bin/sh") done.add("/usr/bin/docker");
    return { ok: true, out: "", err: "" };
  };
  const r = await installDep("docker", f.e, { consent: true });
  assert.deepEqual(f.fetched[0], { url: "https://get.docker.com", hosts: ["get.docker.com"] });
  assert.deepEqual(f.runs.map((x) => [x.cmd, ...x.args.slice(0, 1)]), [["/usr/bin/sudo", "/bin/sh"], ["/usr/bin/sudo", "usermod"]]);
  assert.deepEqual(f.runs[1].args, ["usermod", "-aG", "docker", os.userInfo().username]);
  assert.ok(f.said.some((l) => l.includes("Then: sudo usermod")), "the second command is shown with the first");
  assert.match(r.message, /Log out and back in/);
});

test("Claude Code's own installer runs as the person, from a file, with no sudo and no terminal needed", async () => {
  const f = fake({ platform: "darwin", tty: false });
  await installDep("claude", f.e, { consent: true });
  assert.equal(f.fetched[0].url, "https://claude.ai/install.sh");
  assert.equal(f.runs[0].cmd, "/bin/bash");
  assert.match(f.runs[0].args[0], /claude-install\.sh$/);
});

test("Apple's Command Line Tools: started with xcode-select, left to Apple's dialog", async () => {
  const f = fake({ platform: "darwin" });
  const r = await installDep("git", f.e, { consent: true });
  assert.deepEqual(f.runs[0], { cmd: "/usr/bin/xcode-select", args: ["--install"] });
  assert.equal(r.pending, true);
  const g = fake({ platform: "darwin", run: () => ({ ok: false, err: "xcode-select: error: command line tools are already installed, use \"Software Update\"" }) });
  assert.equal((await installDep("git", g.e, { consent: true })).pending, true);
  const h = fake({ platform: "darwin", run: () => ({ ok: false, err: "boom" }) });
  assert.equal((await installDep("git", h.e, { consent: true })).ok, false);
});

test("Tailscale's package on a Mac is opened only if Tailscale's Developer ID and Apple's notarization are on it", async () => {
  const good = "Package \"x.pkg\":\n   Status: signed by a developer certificate issued by Apple for distribution\n   Notarization: trusted by the Apple notary service\n   Certificate Chain:\n    1. Developer ID Installer: Tailscale Inc. (W5364U7YZB)\n";
  const f = fake({ platform: "darwin", fetch: () => Buffer.from("pkgbytes"), run: (cmd) => (cmd === "/usr/sbin/pkgutil" ? { ok: true, out: good } : undefined) });
  const r = await installDep("tailscale", f.e, { consent: true });
  assert.deepEqual(f.fetched, [{ url: "https://pkgs.tailscale.com/stable/Tailscale-latest-macos.pkg", hosts: ["pkgs.tailscale.com"] }]);
  assert.deepEqual(f.runs.map((x) => x.cmd), ["/usr/sbin/pkgutil", "/usr/sbin/pkgutil", "/usr/bin/open"]);
  assert.equal(r.pending, true);
  for (const bad of [good.replace("W5364U7YZB", "AAAAAAAAAA"), good.replace("Notarization: trusted by the Apple notary service\n", ""), good.replace("Tailscale Inc.", "Somebody Else")]) {
    const g = fake({ platform: "darwin", fetch: () => Buffer.from("pkgbytes2"), run: (cmd) => (cmd === "/usr/sbin/pkgutil" ? { ok: true, out: bad } : undefined) });
    const n = await installDep("tailscale", g.e, { consent: true });
    assert.equal(n.ok, false);
    assert.deepEqual(g.runs.map((x) => x.cmd), ["/usr/sbin/pkgutil"], "never opened");
    assert.deepEqual(fs.readdirSync(path.join(g.e.home, ".glassgames", "downloads")), [], "the bad file is removed");
  }
});

test("Gemini CLI: a pinned Node, then npm into a folder GlassGames owns, never global", async () => {
  const f = fake({ platform: "darwin", arch: "arm64" });
  const have = new Set<string>();
  f.e.exists = (p) => have.has(p);
  f.e.run = async (cmd, args, o) => {
    f.runs.push({ cmd, args, ...(o?.inherit ? { inherit: true } : {}) });
    (f as unknown as { env: Record<string, string> | undefined }).env = (o as { env?: Record<string, string> } | undefined)?.env;
    have.add(path.join(f.e.home, ".glassgames", "agents", "gemini", "node_modules", ".bin", "gemini"));
    return { ok: true, out: "", err: "" };
  };
  const r = await installDep("gemini", f.e, { consent: true });
  assert.deepEqual(f.ensured, ["node"]);
  const run = f.runs[0];
  assert.match(run.cmd, /node-v24\/bin\/node$/);
  assert.ok(run.args.includes("--prefix") && run.args.includes(`@google/gemini-cli@${GEMINI_VERSION}`));
  assert.ok(run.args.includes("--ignore-scripts"), "no install scripts run");
  assert.equal(run.args[run.args.indexOf("--registry") + 1], "https://registry.npmjs.org", "the public registry, by name");
  assert.ok(!run.args.includes("-g") && !run.args.includes("--global") && !run.args.includes("--location=global"));
  assert.equal(run.args[run.args.indexOf("--prefix") + 1], path.join(f.e.home, ".glassgames", "agents", "gemini"));
  const env = (f as unknown as { env: Record<string, string> }).env;
  assert.equal(env.npm_config_cache, path.join(f.e.home, ".glassgames", "agents", "npm-cache"), "its own npm cache, not the person's");
  assert.ok(env.PATH.startsWith(path.dirname(run.cmd)), "its own Node first on the PATH");
  const agents = path.join(f.e.home, ".glassgames", "agents");
  assert.equal(env.npm_config_userconfig, path.join(agents, "empty-npmrc-user"), "none of the person's npm settings are read");
  assert.equal(env.npm_config_globalconfig, path.join(agents, "empty-npmrc-global"));
  assert.notEqual(env.npm_config_userconfig, env.npm_config_globalconfig, "npm refuses one file loaded as both");
  assert.equal(fs.readFileSync(env.npm_config_userconfig, "utf8"), "");
  assert.equal(r.ok, true);
});

test("a launched agent finds what GlassGames installed: its absolute path, and its Node on the PATH", () => {
  const f = fake({ platform: "darwin", arch: "arm64" });
  const gem = path.join(f.e.home, ".glassgames", "agents", "gemini", "node_modules", ".bin", "gemini");
  const nodeExe = path.join(f.e.home, ".glassgames", "tools", "node", TOOLS.node.version, TOOLS.node.assets["darwin-arm64"]!.exe);
  fs.mkdirSync(path.dirname(nodeExe), { recursive: true });
  fs.writeFileSync(nodeExe, "x");
  fs.writeFileSync(path.join(path.dirname(path.dirname(path.dirname(nodeExe))), ".verified"), `${TOOLS.node.assets["darwin-arm64"]!.sha256}\n`);
  fs.mkdirSync(path.dirname(gem), { recursive: true });
  fs.writeFileSync(gem, "x");
  const e = { ...f.e, exists: fs.existsSync };
  assert.deepEqual(agentPathDirs("gemini", e), [path.dirname(nodeExe)]);
  const l = resolveLaunch({ argv: ["gemini", "--yolo"] }, e);
  assert.deepEqual(l.argv, [gem, "--yolo"]);
  const parts = l.env!.PATH.split(":");
  assert.equal(parts[0], path.dirname(nodeExe), "only the pinned Node is put first");
  assert.equal(parts.at(-1), path.dirname(gem), "the agent's own folder comes last");
  assert.ok(parts.indexOf("/usr/bin") < parts.indexOf(path.dirname(gem)), "so it can't shadow /usr/bin");
  // An agent that needs no Node (a vendor's binary in ~/.local/bin) gets only its own folder, appended.
  const own = path.join(f.e.home, ".local", "bin", "claude");
  fs.mkdirSync(path.dirname(own), { recursive: true });
  fs.writeFileSync(own, "x");
  const c = resolveLaunch({ argv: ["claude"] }, { ...e, env: { PATH: "/usr/bin:/bin" } });
  assert.deepEqual(c.env!.PATH.split(":"), ["/usr/bin", "/bin", path.dirname(own)]);
  assert.deepEqual(resolveLaunch({ argv: ["nothing-here"] }, e), { argv: ["nothing-here"] });
  assert.deepEqual(resolveLaunch({ argv: ["hermes"] }, e), { argv: ["hermes"] });
});

test("the agent selector: i on an agent that isn't installed asks to install it; an installed one says so", () => {
  const list = [{ spec: findSpec("claude")!, installed: true }, { spec: findSpec("hermes")!, installed: false }, { spec: findSpec("none")!, installed: true }];
  let s = initial(list);
  s = press(s, { char: "i" });
  assert.match(s.message, /already installed/);
  s = { ...press(s, "down"), done: undefined };
  const k = paneKey({ sel: s, phase: "select" }, { char: "i" });
  assert.deepEqual(k.action, { kind: "install", agent: "hermes" });
  const sh = press({ ...s, index: 2 }, { char: "i" });
  assert.match(sh.message, /always there/);
  assert.match(noteFor(list[1]), /press i to install it/);
});

test("installing from the selector shows the plan, asks, and does nothing on a no", async () => {
  const said: string[] = [];
  const calls: string[] = [];
  const install = (async (id: string, _e: unknown, o: { consent: boolean }) => (calls.push(`${id}:${o.consent}`), { id, ok: o.consent, message: o.consent ? "Hermes is installed." : "Not installed: needs a yes" })) as never;
  assert.equal(await installAgent("hermes", { ask: async () => "n", out: (l) => said.push(l), install }), "Not installed: needs a yes");
  assert.equal(await installAgent("hermes", { ask: async () => "y", out: (l) => said.push(l), install }), "Hermes is installed.");
  assert.deepEqual(calls, ["hermes:false", "hermes:true"]);
  assert.ok(said.some((l) => /Hermes: run Hermes' own install script/.test(l)));
  assert.match(await installAgent("antigravity", { ask: async () => "y", out: () => undefined, install }), /antigravity\.google\/download/);
  assert.equal(calls.length, 2, "a page to open is not an install");
});

test("show quotes what a shell would split", () => {
  assert.equal(show(["sudo", "sh", "/tmp/a b/x.sh"]), "sudo sh '/tmp/a b/x.sh'");
  assert.equal(choices(() => false).filter((c) => c.installed).length, 1);
});

// ---------- Tailscale on Windows: the same elevation path as WSL ----------

import { elevateCommand, elevatedScript, runElevatedMsi, CANCELLED, TAMPERED, TIMED_OUT } from "../src/engine_win.ts";
import type { Run, RunResult } from "../src/host_run.ts";

const TS_SHA = TOOLS.tailscale.assets["win32-x64"]!.sha256;
const WIN = { SystemRoot: "C:\\Windows", ProgramFiles: "C:\\Program Files" };
const MSI = "C:\\Users\\Jane Doe\\.glassgames\\tools\\tailscale\\1.106.5\\tailscale.msi";
const exit = (code: number, err = ""): RunResult => ({ ok: code === 0, out: "", err, code });

test("the Tailscale installer is pinned to the SHA-256 Tailscale publishes, from its own domain", () => {
  const a = TOOLS.tailscale.assets;
  assert.deepEqual(Object.keys(a).sort(), ["win32-arm64", "win32-x64"]);
  for (const x of Object.values(a)) assert.ok(x!.url.startsWith("https://pkgs.tailscale.com/stable/tailscale-setup-1.106.5-") && x!.url.endsWith(".msi"));
  assert.equal(a["win32-x64"]!.sha256, "d1ac89d55bbc069f17edc3b8f6cb5f22c279b91b39bec9b6c3bda0de9e9aeb9d");
  assert.equal(a["win32-arm64"]!.sha256, "159420fbec0c1df5c3b60680e8b29c70053ec41053cb3e2538290f93a8f5159a");
});

test("the one elevated script is shared: Tailscale's job is the same text as WSL's, only its data (and log name) differ, and the log name is vetted", () => {
  const base = { sha256: TS_SHA, msiexec: "C:\\Windows\\System32\\msiexec.exe", dism: "C:\\Windows\\System32\\dism.exe", msi: MSI, enableVmp: false };
  const ts = elevatedScript({ ...base, logPrefix: "tailscale-install" });
  const wsl = elevatedScript(base);
  const strip = (s: string) => s.replace(/FromBase64String\('[^']*'\)/, "X");
  assert.equal(strip(ts), strip(wsl));
  const data = JSON.parse(Buffer.from(/FromBase64String\('([A-Za-z0-9+/=]+)'\)/.exec(ts)![1], "base64").toString("utf8"));
  assert.deepEqual(data, { msi: MSI, sha: TS_SHA, msiexec: base.msiexec, dism: base.dism, vmp: false, lp: "tailscale-install" });
  for (const bad of ["../x", "a b", "x'; calc; '", "A", "", "x_y"]) assert.throws(() => elevatedScript({ ...base, logPrefix: bad }), /not a log name/, bad);
});

test("Tailscale's elevated job parses in PowerShell's own parser as the same statements as WSL's", async () => {
  const { execFileSync } = await import("node:child_process");
  const dir = tmp();
  const parse = (name: string, script: string) => {
    const f = path.join(dir, name);
    fs.writeFileSync(f, script);
    return JSON.parse(execFileSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", `$t=$null;$e=$null;$ast=[System.Management.Automation.Language.Parser]::ParseFile('${f}',[ref]$t,[ref]$e);$cmds=$ast.FindAll({param($n) $n -is [System.Management.Automation.Language.CommandAst]},$true) | ForEach-Object { $_.GetCommandName() };@{count=$ast.EndBlock.Statements.Count;errors=$e.Count;commands=@($cmds)} | ConvertTo-Json -Compress`], { encoding: "utf8" }));
  };
  const job = { sha256: TS_SHA, msiexec: "C:\\Windows\\System32\\msiexec.exe", dism: "C:\\Windows\\System32\\dism.exe", enableVmp: false };
  const wsl = parse("wsl.ps1", elevatedScript({ ...job, msi: "C:\\x\\wsl.msi" }));
  assert.equal(wsl.errors, 0);
  for (const msi of [MSI, "C:\\Users\\O\u2019Brien\\t.msi", "C:\\Users\\a'; calc; '\\t.msi", "C:\\Users\\$(calc)\\t.msi", "C:\\Users\\a`b\\t.msi"]) {
    assert.deepEqual(parse("ts.ps1", elevatedScript({ ...job, msi, logPrefix: "tailscale-install" })), wsl, msi);
    const { args } = elevateCommand(WIN, elevatedScript({ ...job, msi, logPrefix: "tailscale-install" }));
    assert.equal(parse("outer.ps1", Buffer.from(args.at(-1)!, "base64").toString("utf16le")).errors, 0);
  }
});

test("runElevatedMsi reads the elevated exit code the one way: done, restart, a declined prompt (1223), a changed file, a timeout, or a failure with the installer's log", async () => {
  const msi = { path: MSI, sha256: TS_SHA };
  const calls: { cmd: string; args: string[] }[] = [];
  const go = (r: RunResult) => runElevatedMsi({ run: (async (cmd: string, args: string[]) => (calls.push({ cmd, args }), r)) as Run, env: WIN, msi, logPrefix: "tailscale-install", readLog: () => "the log's tail" });
  assert.deepEqual(await go(exit(0)), { kind: "done" });
  assert.deepEqual(await go(exit(3010)), { kind: "restart" });
  assert.deepEqual(await go(exit(1641)), { kind: "restart" });
  assert.deepEqual(await go(exit(CANCELLED)), { kind: "declined" });
  assert.deepEqual(await go(exit(TAMPERED)), { kind: "tampered" });
  assert.deepEqual(await go(exit(TIMED_OUT)), { kind: "timeout" });
  assert.deepEqual(await go(exit(1603, "fatal\nmore")), { kind: "failed", code: 1603, stderr: "fatal", log: "the log's tail" });
  assert.ok(calls.every((c) => c.cmd === "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" && c.args.includes("-EncodedCommand")), "absolute System32 PowerShell, a fixed encoded script");
  await assert.rejects(runElevatedMsi({ run: (async () => exit(0)) as Run, env: WIN, msi: { path: "C:\\x\\a\"b.msi", sha256: TS_SHA } }), /isn't one GlassGames will run as administrator/);
});

function winFake(elevate: NonNullable<DepsEnv["elevate"]>, o: { arch?: string; found?: () => boolean } = {}) {
  const f = fake({ platform: "win32", arch: o.arch ?? "x64" });
  f.e.env = { ...WIN };
  f.e.exists = (p) => (o.found?.() === true && p === "C:\\Program Files\\Tailscale\\tailscale.exe");
  f.e.ensure = async (name) => (f.ensured.push(name), { path: MSI, dir: path.win32.dirname(MSI), version: "1.106.5" });
  f.e.elevate = elevate;
  return f;
}

test("Tailscale on Windows: nothing runs without a yes; with one the pinned installer is fetched and checked first, then the one elevated step runs it", async () => {
  const no = winFake(async () => ({ kind: "done" }));
  const refused = await installDep("tailscale", no.e, { consent: false });
  assert.equal(refused.ok, false);
  assert.deepEqual(no.ensured, [], "no download without a yes");

  const seen: { msi?: { path: string; sha256: string }; logPrefix?: string }[] = [];
  let there = false;
  const f = winFake(async (d) => (seen.push({ ...(d.msi ? { msi: d.msi } : {}), ...(d.logPrefix ? { logPrefix: d.logPrefix } : {}) }), (there = true), { kind: "done" }), { found: () => there });
  const r = await installDep("tailscale", f.e, { consent: true });
  assert.deepEqual(f.ensured, ["tailscale"], "fetched and hash-checked before the prompt");
  assert.deepEqual(seen, [{ msi: { path: MSI, sha256: TS_SHA }, logPrefix: "tailscale-install" }]);
  assert.ok(f.said.some((l) => /Windows will ask once for permission/.test(l)));
  assert.equal(r.ok, true);
  assert.equal(r.path, "C:\\Program Files\\Tailscale\\tailscale.exe");
  // arm64 takes its own pinned installer.
  const a = winFake(async (d) => (seen.push({ msi: d.msi!, logPrefix: "x" }), { kind: "done" }), { arch: "arm64" });
  await installDep("tailscale", a.e, { consent: true });
  assert.equal(seen.at(-1)!.msi!.sha256, TOOLS.tailscale.assets["win32-arm64"]!.sha256);
});

test("Tailscale on Windows: a declined prompt keeps the checked download and says so; a changed file or a failure drops it", async () => {
  for (const [kind, keeps, words] of [["declined", true, /prompt was declined/], ["restart", true, /restart/], ["tampered", false, /isn't the file that was checked/], ["timeout", false, /timed out/]] as const) {
    const f = winFake(async () => ({ kind }));
    const root = path.join(f.e.home, "tools");
    f.e.toolsRoot = root;
    const dir = path.join(root, "tailscale", "1.106.5");
    f.e.ensure = async () => (fs.mkdirSync(dir, { recursive: true }), fs.writeFileSync(path.join(dir, "tailscale.msi"), "x"), { path: MSI, dir, version: "1.106.5" });
    const r = await installDep("tailscale", f.e, { consent: true });
    assert.equal(r.ok, false);
    assert.match(r.message, words);
    assert.equal(fs.existsSync(dir), keeps, kind);
  }
  const g = winFake(async () => ({ kind: "failed", code: 1603, stderr: "boom", log: "log tail" }));
  const r = await installDep("tailscale", g.e, { consent: true });
  assert.match(r.message, /failed \(code 1603: boom\)\. The installer's log ends:\nlog tail/);
});

test("setup offers Tailscale to a joiner on Windows too: the prompt can appear for anyone without it, and only after --yes", async () => {
  const { DEPS } = await import("../src/deps.ts");
  assert.equal(DEPS.tailscale.plan({ platform: "win32", arch: "x64" }).kind, "msi");
  const { plan } = await import("../src/setup_steps.ts");
  const j = plan({ mode: "join", answers: { host: "studio", cloneRepo: "o/r" }, marks: {}, config: "missing", claude: false, tailscale: "missing", platform: "win32" }).find((s) => s.id === "tailscale")!;
  assert.match(j.detail, /ggd setup --install-missing installs it from Tailscale's signed installer, after the person says yes \(one Windows prompt/);
});

test("agents are told: never install without asking; --install-missing only after a yes; --yes never installs", async () => {
  const { skillText } = await import("../src/skill.ts");
  const text = skillText();
  assert.match(text, /Never install anything on someone's computer without asking them first/);
  assert.match(text, /--install-missing/);
  assert.match(text, /--yes\\? never installs anything|`--yes` never installs anything|--yes never installs anything/);
  const { FLAGS } = await import("../src/setup_steps.ts");
  assert.ok(FLAGS.some((f) => f.flag === "--install-missing" && /after they have said yes/.test(f.text)));
  assert.ok(!FLAGS.find((f) => f.flag.startsWith("--yes"))!.text.includes("install"), "--yes means no prompts and nothing more");
  const { SETUP_OPTIONS } = await import("../src/cli.ts");
  assert.ok(SETUP_OPTIONS.includes("install-missing"));
  const doc = fs.readFileSync(path.join(import.meta.dirname, "..", "docs", "agents.md"), "utf8");
  assert.match(doc, /--yes` never installs software/);
});

// ---------- the Tailscale package check, with forged pkgutil output ----------

import { pkgSignatureOk } from "../src/deps.ts";

const PKG_OK = ["Package \"x.pkg\":", "   Status: signed by a developer certificate issued by Apple for distribution", "   Notarization: trusted by the Apple notary service", "   Signed with a trusted timestamp on: 2026-12-11 23:13:06 +0000", "   Certificate Chain:", "    1. Developer ID Installer: Tailscale Inc. (W5364U7YZB)", "       Expires: 2028-12-12 15:02:21 +0000", "    2. Developer ID Certification Authority", "    3. Apple Root CA", ""].join("\n");

test("the package's signature is read line by line: the vendor's name must be the leaf certificate's whole line", () => {
  assert.equal(pkgSignatureOk(PKG_OK, "Tailscale Inc.", "W5364U7YZB"), true);
  const forged = [
    PKG_OK.replace("1. Developer ID Installer: Tailscale Inc. (W5364U7YZB)", "1. Evil Developer ID Installer: Tailscale Inc. (W5364U7YZB) (REALTEAM)"),
    PKG_OK.replace("Tailscale Inc. (W5364U7YZB)", "Tailscale Inc. (W5364U7YZB) (REALTEAM)"),
    PKG_OK.replace("1. Developer ID Installer: Tailscale Inc. (W5364U7YZB)", "1. Somebody Else\n    2. Developer ID Installer: Tailscale Inc. (W5364U7YZB)"),
    PKG_OK.replace("   Status: signed by a developer certificate issued by Apple for distribution\n", ""),
    PKG_OK.replace("Status: signed", "Status: not signed"),
    PKG_OK.replace("   Notarization: trusted by the Apple notary service\n", ""),
    PKG_OK.replace("Notarization: trusted by the Apple notary service", "Notarization: none, Notarization: trusted by the Apple notary service"),
    PKG_OK.replace("   Certificate Chain:\n", ""),
    // the good lines hidden inside another line's text
    "Package x: Status: signed by a developer certificate issued by Apple Notarization: trusted by the Apple notary service\n   Certificate Chain:\n    1. Developer ID Installer: Tailscale Inc. (W5364U7YZB)\n",
    // the vendor's line only after the chain's start, but as a later certificate
    PKG_OK.replace("    1. Developer ID Installer: Tailscale Inc. (W5364U7YZB)\n", "    1. Developer ID Application: Other\n    2. Developer ID Installer: Tailscale Inc. (W5364U7YZB)\n"),
  ];
  for (const [i, t] of forged.entries()) assert.equal(pkgSignatureOk(t, "Tailscale Inc.", "W5364U7YZB"), false, `forged ${i}`);
});

function pkgFake(out: string | (() => string)) {
  const f = fake({ platform: "darwin", fetch: () => Buffer.from("pkgbytes"), run: (cmd) => (cmd === "/usr/sbin/pkgutil" ? { ok: true, out: typeof out === "string" ? out : out() } : undefined) });
  return f;
}

test("a forged pkgutil answer that only contains the vendor's name somewhere is refused, and the file is removed unopened", async () => {
  const f = pkgFake(PKG_OK.replace("1. Developer ID Installer: Tailscale Inc. (W5364U7YZB)", "1. Evil Developer ID Installer: Tailscale Inc. (W5364U7YZB) (REALTEAM)"));
  const r = await installDep("tailscale", f.e, { consent: true });
  assert.equal(r.ok, false);
  assert.deepEqual(f.runs.map((x) => x.cmd), ["/usr/sbin/pkgutil"]);
  assert.deepEqual(fs.readdirSync(path.join(f.e.home, ".glassgames", "downloads")), []);
});

test("the package is checked again immediately before it is opened, and a second answer that differs stops it", async () => {
  let n = 0;
  const f = pkgFake(() => (++n === 1 ? PKG_OK : PKG_OK.replace("Tailscale Inc.", "Evil Inc.")));
  const r = await installDep("tailscale", f.e, { consent: true });
  assert.equal(r.ok, false);
  assert.match(r.message, /isn't signed and notarized|changed after/);
  assert.deepEqual(f.runs.map((x) => x.cmd), ["/usr/sbin/pkgutil", "/usr/sbin/pkgutil"], "checked twice, never opened");
  const g = pkgFake(PKG_OK);
  const ok = await installDep("tailscale", g.e, { consent: true });
  assert.equal(ok.pending, true);
  assert.deepEqual(g.runs.map((x) => x.cmd), ["/usr/sbin/pkgutil", "/usr/sbin/pkgutil", "/usr/bin/open"], "the check just before open");
});

test("the package is written new and read-only, never through a planted link, in a folder only this user can use", async () => {
  const f = pkgFake(PKG_OK);
  const dir = path.join(f.e.home, ".glassgames", "downloads");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const victim = path.join(f.e.home, "victim");
  fs.writeFileSync(victim, "keep me");
  const name = `tailscale-${crypto.createHash("sha256").update("pkgbytes").digest("hex").slice(0, 12)}.pkg`;
  fs.symlinkSync(victim, path.join(dir, name));
  await installDep("tailscale", f.e, { consent: true });
  assert.equal(fs.readFileSync(victim, "utf8"), "keep me", "the planted link was not written through");
  const st = fs.lstatSync(path.join(dir, name));
  assert.ok(st.isFile() && (st.mode & 0o777) === 0o400);
  // A folder others can enter, or a link where the folder should be, is refused before anything is written.
  const g = pkgFake(PKG_OK);
  fs.mkdirSync(path.join(g.e.home, ".glassgames", "downloads"), { recursive: true, mode: 0o755 });
  fs.chmodSync(path.join(g.e.home, ".glassgames", "downloads"), 0o755);
  const r = await installDep("tailscale", g.e, { consent: true });
  assert.equal(r.ok, false);
  assert.match(r.message, /isn't a folder only you can use/);
  assert.deepEqual(g.runs, []);
  const h = pkgFake(PKG_OK);
  fs.mkdirSync(path.join(h.e.home, ".glassgames"), { mode: 0o700 });
  fs.symlinkSync(os.tmpdir(), path.join(h.e.home, ".glassgames", "downloads"));
  assert.match((await installDep("tailscale", h.e, { consent: true })).message, /isn't a folder only you can use/);
});

import { HERMES_COMMIT, HERMES_SCRIPT_SHA256 } from "../src/deps.ts";

test("Hermes' installer is pinned: its script at one commit, checked against a SHA-256, installing that same commit; any other bytes are refused", async () => {
  const pl = DEPS.hermes.plan({ platform: "linux", arch: "x64" });
  assert.equal(pl.kind, "script");
  if (pl.kind !== "script") return;
  assert.match(HERMES_COMMIT, /^[0-9a-f]{40}$/);
  assert.match(HERMES_SCRIPT_SHA256, /^[0-9a-f]{64}$/);
  assert.equal(pl.url, `https://raw.githubusercontent.com/NousResearch/hermes-agent/${HERMES_COMMIT}/scripts/install.sh`, "a commit, never main");
  assert.ok(!pl.url.includes("/main/"));
  assert.deepEqual(pl.args, ["--non-interactive", "--commit", HERMES_COMMIT]);
  assert.equal(pl.sha256, HERMES_SCRIPT_SHA256);
  assert.match(pl.summary, /pinned/);
  const f = fake({ tty: false, fetch: () => Buffer.from("#!/bin/sh\necho changed upstream\n") });
  const r = await installDep("hermes", f.e, { consent: true });
  assert.equal(r.ok, false);
  assert.match(r.message, /isn't the script this version of ggd was built against/);
  assert.deepEqual(f.runs, [], "nothing ran");
  for (const id of DEP_IDS) for (const platform of ["darwin", "linux"] as const) {
    const p = DEPS[id].plan({ platform, arch: "x64", exists: () => false });
    if (p.kind === "script" && !p.sudo && p.url.includes("raw.githubusercontent.com")) assert.ok(p.sha256, `${id}: a script from GitHub is hash-pinned`);
  }
});

// ---------- the nits ----------

import { realSetupRun } from "../src/setup_run.ts";

test("an inherited-terminal program still has a deadline: a program that outlives timeoutMs is ended and the answer says so", async () => {
  const t0 = Date.now();
  const r = await realSetupRun("sleep", ["30"], { inherit: true, timeoutMs: 300 });
  assert.equal(r.ok, false);
  assert.equal(r.timedOut, true);
  assert.match(r.err, /timed out/);
  assert.ok(Date.now() - t0 < 5_000);
  const fine = await realSetupRun("true", [], { inherit: true, timeoutMs: 5_000 });
  assert.equal(fine.ok, true);
});

test("the vendor fetch stops at a declared size over the cap, and a body that outgrows it while streaming", async () => {
  const hosts = ["tailscale.com"];
  const big = new Response("x", { status: 200, headers: { "content-length": String(10 << 20) } });
  await assert.rejects(fetchVendor("https://tailscale.com/x", hosts, async () => big, 1024), /more than expected/);
  const stream = new Response(new ReadableStream({ start(c) { for (let i = 0; i < 20; i++) c.enqueue(new Uint8Array(1024)); c.close(); } }), { status: 200 });
  await assert.rejects(fetchVendor("https://tailscale.com/x", hosts, async () => stream, 4096), /larger than expected/);
  const small = await fetchVendor("https://tailscale.com/x", hosts, async () => new Response("abc", { status: 200 }), 4096);
  assert.equal(small.toString(), "abc");
});

test("a displayed command quotes $ and the other characters a shell would act on", () => {
  assert.equal(show(["usermod", "-aG", "docker", "$USER"]), "usermod -aG docker '$USER'");
  assert.equal(show(["echo", "a$(b)", "c`d`", "e;f", "g h"]), "echo 'a$(b)' 'c`d`' 'e;f' 'g h'");
  assert.equal(show(["/usr/bin/sudo", "/bin/sh", "/tmp/x-y_1.sh"]), "/usr/bin/sudo /bin/sh /tmp/x-y_1.sh");
});

test("git on Linux runs sudo by absolute path", () => {
  const pl = DEPS.git.plan({ platform: "linux", arch: "x64", exists: (f) => f === "/usr/bin/apt-get" });
  assert.deepEqual(pl.kind === "sudo" && pl.command, ["/usr/bin/sudo", "/usr/bin/apt-get", "install", "-y", "git"]);
});
