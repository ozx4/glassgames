import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { loadConfig } from "../src/config.ts";
import { STARTER_GUIDES } from "../src/self.ts";
import type { HostOptions } from "../src/host.ts";
import type { RunResult } from "../src/host_run.ts";
import { hostDir, readState, writeState } from "../src/host_state.ts";
import { githubOf, setupCommand, type SetupDeps, type SetupOptions } from "../src/setup.ts";
import type { SetupRun } from "../src/setup_run.ts";
import type { Role } from "../src/config.ts";
import { complete, FLAGS, plan, STEPS, type Facts } from "../src/setup_steps.ts";
import { diffLines, getPolicy, mergePolicy, parseStrictPolicy, setPolicy, validatePolicy, type Api, type Fetch } from "../src/setup_tailscale.ts";
import { skillText } from "../src/skill.ts";
import { checkSetupOptions, parseArgs, SETUP_OPTIONS } from "../src/cli.ts";
import { STAND_UP_MARK } from "../src/stage.ts";
import { INVITE_URL } from "../src/host_invite.ts";
import { sealInvite } from "../src/host_join.ts";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "ggd-setup-"));
const ok = (out = ""): RunResult => ({ ok: true, out, err: "" });
const bad = (err = "failed", extra: Partial<RunResult> = {}): RunResult => ({ ok: false, out: "", err, ...extra });

// ---------- the planner ----------

const host = (f: Partial<Facts> = {}): Facts => ({ mode: "host", answers: {}, marks: {}, ...f });

test("the host plan: a fresh computer needs the repo first and everything behind it is blocked", () => {
  const steps = plan(host());
  const by = Object.fromEntries(steps.map((s) => [s.id, s]));
  assert.equal(by.repo.status, "needed");
  assert.match(by.repo.command!, /ggd setup --host --yes --only repo --new-workspace --name NAME   \(or --github OWNER\/NAME, --new-github OWNER\/NAME, or --repo PATH\)/);
  assert.equal(by.config.status, "blocked");
  assert.equal(by.service.status, "blocked");
  assert.equal(by["host-up"].status, "blocked");
  assert.equal(by.finish.status, "blocked");
  assert.equal(complete(steps), false);
  assert.deepEqual(steps.filter((s) => s.outward).map((s) => s.id), ["tailscale-policy", "agent"], "the policy comes before the studio signs in");
});

const byIdOf = (f: Facts) => Object.fromEntries(plan(f).map((s) => [s.id, s]));

test("the host plan moves on as facts arrive, and says what outward steps need", () => {
  const people = { "a@github": "dev", "b@github": "viewer", "me@github": "owner" } as const;
  const f = host({ answers: { repo: "/g", github: "o/r" }, repoIsGit: true, githubKnown: true, config: "ready", serviceRunning: true, hostEnabled: true, hostPeople: { ...people }, gh: "ok", claude: true, mcpAdded: false, marks: {} });
  const by = Object.fromEntries(plan(f).map((s) => [s.id, s]));
  for (const id of ["repo", "tasks", "config", "service", "people", "host-up"]) assert.equal(by[id].status, "done", id);
  assert.equal(by["github-invites"], undefined, "host setup has no invite steps");
  assert.equal(by["tailscale-policy"].status, "skipped", "an untagged studio (the default) needs no tailnet policy");
  assert.match(byIdOf({ ...f, tags: ["tag:glassgames"] })["tailscale-policy"].command!, /--apply-tailscale-policy/, "a tagged one does");
  assert.equal(by.agent.status, "needed");
  const finished = plan({ ...f, mcpAdded: true, marks: { "tailscale-policy": "done" } });
  assert.equal(finished.find((s) => s.id === "finish")!.status, "needed");
  const all = plan({ ...f, mcpAdded: true, marks: { "tailscale-policy": "done", finish: "done" } });
  assert.equal(complete(all), true);
});

test("a running studio built from older code makes host-up needed again, with its command", () => {
  const f = host({ answers: { repo: "/g", github: "o/r" }, repoIsGit: true, githubKnown: true, config: "ready", serviceRunning: true, hostEnabled: true, hostPeople: { "me@github": "owner" }, marks: {} });
  assert.equal(plan(f).find((s) => s.id === "host-up")!.status, "done");
  assert.equal(plan({ ...f, hostStale: false }).find((s) => s.id === "host-up")!.status, "done");
  const stale = plan({ ...f, hostStale: true }).find((s) => s.id === "host-up")!;
  assert.equal(stale.status, "needed");
  assert.match(stale.detail, /older GlassGames code: ggd host up updates it/);
  assert.match(stale.command!, /--only host-up/);
});

test("setup reads the running studio's code label: another one is stale, the same one is not, no Docker is unknown", async () => {
  const ctr = (label?: string) => (cmd: string, args: string[]) => cmd === "docker" && args[0] === "inspect" ? ok(JSON.stringify([{ State: { Status: "running" }, Config: { Image: "glassgames:0.1.0", Labels: label ? { "dev.glassgames.context": label } : {} }, Image: "sha256:1" }])) : undefined;
  for (const [run, want] of [[ctr("h-old"), true], [ctr(), true], [ctr("h-current"), false], [undefined, undefined]] as const) {
    const h = harness({ run });
    writeState(hostDir(h.deps.env, h.home), { enabled: true, people: {}, run: { image: "x" } as never });
    await setupCommand("status", args(h, { json: true }), h.deps);
    assert.equal(/older GlassGames code/.test(h.out.join("\n")), want === true, String(want));
  }
});

test("a ggd without its build context doesn't crash setup: the studio's code is just not compared", async () => {
  const run = (cmd: string, a: string[]) => (cmd === "docker" && a[0] === "inspect" ? ok(JSON.stringify([{ State: { Status: "running" }, Config: { Image: "glassgames:0.1.0", Labels: { "dev.glassgames.context": "h-old" } }, Image: "sha256:1" }])) : undefined);
  const h = harness({ run });
  h.deps.contextHash = () => {
    throw new Error("no build context in this ggd");
  };
  writeState(hostDir(h.deps.env, h.home), { enabled: true, people: {}, run: { image: "x" } as never });
  await setupCommand("status", args(h, { json: true }), h.deps);
  assert.doesNotMatch(h.out.join("\n"), /older GlassGames code/);
  assert.equal(JSON.parse(h.out.join("\n")).steps.find((s: { id: string }) => s.id === "host-up").status, "done");
});

test("host setup's plan has no invite steps, and the coding-agent step is optional: finish and completion don't wait for it", () => {
  const ids = (f: Facts) => plan(f).map((s) => s.id);
  const f = host({ answers: { repo: "/g", github: "o/r" }, repoIsGit: true, githubKnown: true, config: "ready", serviceRunning: true, hostEnabled: true, hostPeople: { "me@github": "owner", "a@github": "dev", "b@github": "viewer" }, gh: "ok", claude: true, mcpAdded: false, marks: {} });
  for (const tags of [undefined, ["tag:glassgames"]]) {
    const have = ids({ ...f, ...(tags ? { tags, marks: { "tailscale-policy": "done" } } : {}) });
    assert.ok(!have.includes("github-invites") && !have.includes("tailscale-share"), `no invite steps, tags ${tags}`);
  }
  assert.ok(!STEPS.some((s) => s.id === "github-invites" || s.id === "tailscale-share"), "not in the steps table either");
  // The agent step is open, and finish is not held back by it.
  const steps = plan(f);
  const by = Object.fromEntries(steps.map((s) => [s.id, s]));
  assert.equal(by.agent.status, "needed");
  assert.equal(by.agent.optional, true);
  assert.equal(by.finish.status, "needed", "finish runs with the agent step still open");
  assert.equal(complete(steps), false, "finish itself still has to run");
  const done = plan({ ...f, marks: { finish: "done" } });
  assert.equal(done.find((s) => s.id === "agent")!.status, "needed");
  assert.equal(complete(done), true, "setup completes with the agent step still open");
  // A required step still open blocks finish as before.
  assert.equal(plan({ ...f, hostEnabled: false }).find((s) => s.id === "finish")!.status, "blocked");
});

test("a game without GitHub is local (hub.json is written), and no claude skips the agent step", () => {
  const f = host({ answers: { repo: "/g" }, repoIsGit: true, githubKnown: false, config: "missing", hostPeople: { "a@github": "dev" } });
  const local = Object.fromEntries(plan(f).map((s) => [s.id, s]));
  assert.equal(local.config.status, "needed");
  assert.match(local.config.detail, /local/);
  assert.match(local.repo.detail, /local: no GitHub/);
  const g = host({ answers: { repo: "/g", github: "o/r" }, repoIsGit: true, githubKnown: true, config: "ready", hostPeople: { "a@github": "dev" }, gh: "signed-out", claude: false });
  const by = Object.fromEntries(plan(g).map((s) => [s.id, s]));
  assert.equal(by.agent.status, "skipped");
  assert.equal(plan(host({ answers: { tasks: "glasswitness" }, glasswitness: false })).find((s) => s.id === "tasks")!.status, "blocked");
});

// ---------- a local workspace, for a team without GitHub ----------

/** git as a new workspace sees it: a repo once it's made, no remote, and (optionally) no user name of the person's. */
const workspaceGit = (h: () => Harness, named = false) => (cmd: string, args: string[]): RunResult | undefined => {
  if (cmd !== "git" || !args.some((x) => x.includes(`${path.sep}GlassGames${path.sep}`))) return undefined;
  if (args.includes("rev-parse")) return fs.existsSync(path.join(args[1], "README.md")) ? ok("true\n") : bad("not a repo");
  if (args.includes("get-url")) return bad("No such remote 'origin'");
  if (args.includes("user.email") || args.includes("user.name")) return named ? ok("me\n") : bad("");
  if (args.includes("glassgames.remote") && args.includes("--get")) return bad("");
  if (args.includes("symbolic-ref")) return ok("main\n");
  return ok();
};

test("host --new-workspace: starts ~/GlassGames/workspace-ID, writes hub.json without github, mirrors it, leaves GitHub invites out", async () => {
  let h!: Harness;
  h = harness({ run: workspaceGit(() => h) });
  await setupCommand(undefined, { host: true, yes: true, json: true, newWorkspace: true, people: "a@github=dev" }, h.deps);
  const made = fs.readdirSync(path.join(h.home, "GlassGames"));
  assert.equal(made.length, 1);
  assert.match(made[0], /^workspace-[0-9a-f]{8}$/);
  const dir = path.join(h.home, "GlassGames", made[0]);
  assert.match(fs.readFileSync(path.join(dir, "README.md"), "utf8"), /A game made with GlassGames/);
  // The brief the person's agent stands the game up from: AGENTS.md, which Claude Code takes in through CLAUDE.md.
  assert.ok(fs.readFileSync(path.join(dir, "AGENTS.md"), "utf8").includes(STAND_UP_MARK));
  assert.equal(fs.readFileSync(path.join(dir, "CLAUDE.md"), "utf8"), "@AGENTS.md\n");
  const git = h.runs.filter((r) => r.cmd === "git" && r.args[1] === dir).map((r) => r.args.slice(2).join(" "));
  assert.ok(git.includes("init --quiet -b main"), git.join(" | "));
  assert.ok(git.includes(`add -- README.md .gitignore AGENTS.md CLAUDE.md .gemini/settings.json ${STARTER_GUIDES.map((g) => `guides/${g}`).join(" ")}`), "every starter file is in the first commit, the guides included");
  for (const g of STARTER_GUIDES) assert.ok(fs.readFileSync(path.join(dir, "guides", g), "utf8").startsWith("# "), `guides/${g}`);
  assert.ok(git.some((g) => g.startsWith("-c user.name=GlassGames -c user.email=glassgames@localhost -c commit.gpgsign=false commit")), "no git name of the person's: GlassGames signs the first commit, unsigned");
  assert.match(h.say(), /Game repo: .*workspace-[0-9a-f]{8} \(local\)/, "setup says it stays local");
  const cfg = loadConfig(h.deps.env.GLASSGAMES_CONFIG!);
  assert.equal(cfg.github, undefined);
  assert.equal(cfg.project?.repo, dir);
  // Its shared repo, beside it: made from the folder, refusing deletes and backward moves, and the folder's origin.
  assert.equal(cfg.project?.shared, `${dir}.git`);
  const shared = h.runs.filter((r) => r.cmd === "git").map((r) => r.args.join(" "));
  assert.ok(shared.includes(`clone --quiet --bare --no-hardlinks -- ${dir} ${dir}.git`), shared.join(" | "));
  assert.ok(shared.includes(`-C ${dir}.git config receive.denyNonFastForwards true`) && shared.includes(`-C ${dir}.git config receive.denyDeletes true`));
  assert.ok(shared.includes(`-C ${dir} remote add origin ${dir}.git`) && shared.includes(`-C ${dir} config glassgames.remote origin`));

  const report = JSON.parse(h.out.join("\n"));
  const steps = Object.fromEntries(report.steps.map((s: { id: string }) => [s.id, s]));
  assert.equal(report.standUp, true, "the game isn't stood up yet: the Mac app opens the agent on it");
  // The line for co-devs comes with the report, for the Mac app to show as it is.
  assert.match(report.joinLine, /^curl -fsSL https:\/\/glassgames\.dev\/install\.sh \| sh -s -- --join glassgames --repo studio:workspace-[0-9a-f]{8}$/);
  assert.equal(steps.repo.status, "done");
  assert.equal(steps.config.status, "done");
  assert.equal(steps.service.status, "done");
  assert.equal(steps["github-invites"], undefined);
  assert.ok(!h.runs.some((r) => r.cmd === "gh" && r.args[0] === "api"), "no GitHub invite is tried");
  // Nothing asks for a GitHub invite or a GitHub name (found live on 2026-12-12: the share step and the line for co-devs did).
  assert.equal(steps["tailscale-share"], undefined);
  assert.doesNotMatch(h.say(), /GitHub invite|--github GHUSER|admin console|Share \(their email\)/);
});

test("finish is a short summary: the studio is ready, where invites live; no line to send, no GitHub or Tailscale advice", async () => {
  let h!: Harness;
  h = harness({ run: workspaceGit(() => h) });
  await setupCommand(undefined, { host: true, yes: true, newWorkspace: true, people: "a@github=dev", done: "tailscale-policy", noAgent: true, noOpen: true }, h.deps);
  assert.match(h.say(), /Your studio is ready: glassgames \(ssh studio@glassgames\)\./);
  assert.match(h.say(), /Invite people from the Studio Manager's Invites page, or ask your coding agent\./);
  assert.match(h.say(), /The game is empty, and your coding agent stands it up with you/, "the empty-game note stays");
  assert.doesNotMatch(h.say(), /Send each co-dev|Tailscale share|admin console|GitHub invite|--github GHUSER|--invite-github|curl -fsSL/);
});

test("host, in a terminal: Enter at the game's folder starts a local workspace, with the person's own git name", async () => {
  let h!: Harness;
  h = harness({ tty: true, answers: [""], run: workspaceGit(() => h, true) });
  await setupCommand(undefined, { host: true, only: "repo" }, h.deps);
  assert.ok(h.say().includes("Name your game (a local game), or give its GitHub repo as owner/name"), "one question");
  const [made] = fs.readdirSync(path.join(h.home, "GlassGames"));
  const dir = path.join(h.home, "GlassGames", made);
  const commit = h.runs.find((r) => r.cmd === "git" && r.args[1] === dir && r.args.includes("commit"))!;
  assert.ok(!commit.args.includes("user.name=GlassGames"), "the person's own name signs it");
  assert.ok(!h.say().includes("GitHub repo, owner/name"), "no remote: no GitHub question");
});

/** git and gh as a host's GitHub clone sees them: gh clones by making the folder; git knows a folder with a README. */
const cloneRuns = (o: { ghSignedIn: boolean; fail?: boolean }) => (cmd: string, args: string[]): RunResult | undefined => {
  if (cmd === "gh" && args[0] === "auth") return o.ghSignedIn ? ok() : bad("not logged in");
  if ((cmd === "gh" && args[0] === "repo" && args[1] === "clone") || (cmd === "git" && args[0] === "clone")) {
    if (o.fail) return bad("fatal: repository not found");
    const dir = cmd === "gh" ? args[3] : args[args.length - 1];
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "README.md"), "x");
    return ok();
  }
  if (cmd === "git" && args.includes("rev-parse") && args[1].includes(`${path.sep}GlassGames${path.sep}`)) return fs.existsSync(path.join(args[1], "README.md")) ? ok("true\n") : bad("not a repo");
  if (cmd === "git" && args.includes("get-url") && args[1].includes(`${path.sep}GlassGames${path.sep}`)) return ok("https://github.com/o/star-fall.git\n");
  return undefined;
};

test("host: a local game by name, started once and found again; a name that can't be a folder is refused", async () => {
  let h!: Harness;
  h = harness({ run: workspaceGit(() => h) });
  await setupCommand(undefined, { host: true, yes: true, newWorkspace: true, name: "Star Fall!", only: "repo" }, h.deps);
  const dir = path.join(h.home, "GlassGames", "Star-Fall");
  assert.ok(fs.existsSync(path.join(dir, "README.md")), h.say());
  assert.match(fs.readFileSync(path.join(dir, "README.md"), "utf8"), /^# Star-Fall/);
  assert.match(h.say(), /Game repo: .*Star-Fall \(local\)/);
  // Run again: the same folder, left as it is.
  const before = fs.readFileSync(path.join(dir, "README.md"), "utf8");
  await setupCommand(undefined, { host: true, yes: true, newWorkspace: true, name: "Star Fall!", only: "repo" }, h.deps);
  assert.equal(fs.readFileSync(path.join(dir, "README.md"), "utf8"), before);
  assert.deepEqual(fs.readdirSync(path.join(h.home, "GlassGames")).filter((n) => !n.endsWith(".git")), ["Star-Fall"]);
  // A fresh setup (the one above has its game, so its repo step is done) with names that can't be used.
  let b!: Harness;
  b = harness({ run: workspaceGit(() => b) });
  assert.equal(await setupCommand(undefined, { host: true, yes: true, newWorkspace: true, name: "!!!", only: "repo" }, b.deps), 1);
  assert.match(b.say(), /"!!!" isn't a usable name for a game's folder/);
  fs.mkdirSync(path.join(b.home, "GlassGames", "taken"), { recursive: true });
  assert.equal(await setupCommand(undefined, { host: true, yes: true, newWorkspace: true, name: "taken", only: "repo" }, b.deps), 1);
  assert.match(b.say(), /taken is already there and isn't a game folder: pick another name/);
});

test("host: a GitHub game with no checkout is cloned under ~/GlassGames, by gh when signed in, else by git; a failed clone leaves nothing", async () => {
  const h = harness({ run: cloneRuns({ ghSignedIn: true }) });
  await setupCommand(undefined, { host: true, yes: true, github: "o/star-fall", only: "repo" }, h.deps);
  const dir = path.join(h.home, "GlassGames", "star-fall");
  assert.ok(h.runs.some((r) => r.cmd === "gh" && r.args.slice(0, 4).join(" ") === `repo clone o/star-fall ${dir}`), "gh, which carries the person's GitHub sign-in");
  assert.match(h.say(), /Cloned o\/star-fall into .*star-fall/);
  assert.match(h.say(), /Game repo: .*star-fall \(GitHub o\/star-fall\)/);
  // Again: found, not cloned twice.
  await setupCommand(undefined, { host: true, yes: true, github: "o/star-fall", only: "repo" }, h.deps);
  assert.equal(h.runs.filter((r) => r.cmd === "gh" && r.args[1] === "clone").length, 1);
  const g = harness({ run: cloneRuns({ ghSignedIn: false }) });
  await setupCommand(undefined, { host: true, yes: true, github: "o/star-fall", only: "repo" }, g.deps);
  assert.ok(g.runs.some((r) => r.cmd === "git" && r.args.includes("https://github.com/o/star-fall.git")), "a public repo needs no sign-in");
  const f = harness({ run: cloneRuns({ ghSignedIn: false, fail: true }) });
  assert.equal(await setupCommand(undefined, { host: true, yes: true, github: "o/secret", only: "repo" }, f.deps), 1);
  assert.match(f.say(), /Couldn't clone o\/secret: fatal: repository not found \(for a private repo, sign in to GitHub first: gh auth login\)/);
  assert.ok(!fs.existsSync(path.join(f.home, "GlassGames", "secret")), "nothing half-cloned");
});

/**
 * git and gh as a new GitHub game sees them: gh signed in, GitHub without the repo until gh repo create makes it (then
 * the folder's origin is it), and git as a new workspace has it.
 */
const newRepoRuns = (h: () => Harness, o: { exists?: boolean; signedOut?: boolean; createFails?: "before" | "after-remote"; upstream?: boolean; empty?: boolean } = {}) => {
  let made = false;
  return (cmd: string, args: string[]): RunResult | undefined => {
    if (cmd === "gh" && args[0] === "auth") return o.signedOut ? bad("You are not logged into any GitHub hosts") : ok();
    if (cmd === "gh" && args[0] === "repo" && args[1] === "view" && args.includes("isEmpty")) return ok(o.empty ? "true\n" : "false\n");
    if (cmd === "gh" && args[0] === "repo" && args[1] === "view") return o.exists || made ? ok('{"name":"x"}') : bad(`GraphQL: Could not resolve to a Repository with the name '${args[2]}'. (repository)`);
    if (cmd === "gh" && args[0] === "repo" && args[1] === "create") {
      if (o.createFails === "before") return bad("HTTP 422: name already exists on this account");
      made = true;
      return o.createFails === "after-remote" ? bad("error: failed to push some refs") : ok();
    }
    if (cmd === "git" && args.includes("get-url") && args[1].includes(`${path.sep}GlassGames${path.sep}`)) return made || o.upstream !== undefined ? ok("https://github.com/o/star-fall.git\n") : bad("No such remote 'origin'");
    if (cmd === "git" && args.includes("@{upstream}")) return o.upstream === false ? bad("no upstream configured") : ok("origin/main\n");
    return workspaceGit(h)(cmd, args);
  };
};

test("host --new-github: the game starts in ~/GlassGames/NAME with the agent's brief, then is made on GitHub from it, private unless --public", async () => {
  let h!: Harness;
  h = harness({ run: newRepoRuns(() => h) });
  await setupCommand(undefined, { host: true, yes: true, newGithub: "o/star-fall", only: "repo" }, h.deps);
  const dir = path.join(h.home, "GlassGames", "star-fall");
  assert.ok(fs.readFileSync(path.join(dir, "AGENTS.md"), "utf8").includes(STAND_UP_MARK), h.say());
  const gh = h.runs.filter((r) => r.cmd === "gh").map((r) => r.args.join(" "));
  assert.ok(gh.includes(`repo create o/star-fall --private --source ${dir} --remote origin --push`), gh.join(" | "));
  assert.ok(h.runs.findIndex((r) => r.cmd === "git" && r.args.includes("commit")) < h.runs.findIndex((r) => r.cmd === "gh" && r.args[1] === "create"), "committed before it goes up: the repo is never empty");
  assert.match(h.say(), /Made o\/star-fall on GitHub \(private\) and started the game in .*star-fall, with a brief for your coding agent/);
  assert.match(h.say(), /Game repo: .*star-fall \(GitHub o\/star-fall\)/);
  // Run again: the game made last time, pushed already: nothing is made twice.
  await setupCommand(undefined, { host: true, yes: true, newGithub: "o/star-fall", only: "repo" }, h.deps);
  assert.equal(h.runs.filter((r) => r.cmd === "gh" && r.args[1] === "create").length, 1);
  let p!: Harness;
  p = harness({ run: newRepoRuns(() => p) });
  await setupCommand(undefined, { host: true, yes: true, newGithub: "o/star-fall", public: true, only: "repo" }, p.deps);
  assert.ok(p.runs.some((r) => r.cmd === "gh" && r.args.slice(0, 4).join(" ") === "repo create o/star-fall --public"));
});

test("host --new-github refuses a repo GitHub has, a signed-out GitHub CLI, and leaves no half-made game; a made but unpushed one is pushed the next run", async () => {
  const fails = async (o: Parameters<typeof newRepoRuns>[1], want: RegExp) => {
    let h!: Harness;
    h = harness({ run: newRepoRuns(() => h, o) });
    assert.equal(await setupCommand(undefined, { host: true, yes: true, newGithub: "o/star-fall", only: "repo" }, h.deps), 1);
    assert.match(h.say(), want);
    return h;
  };
  let h = await fails({ exists: true }, /o\/star-fall is already on GitHub: bring it with --github o\/star-fall/);
  assert.ok(!fs.existsSync(path.join(h.home, "GlassGames", "star-fall")), "nothing started");
  h = await fails({ signedOut: true }, /Making o\/star-fall on GitHub needs the GitHub CLI signed in: gh auth login/);
  h = await fails({ createFails: "before" }, /Couldn't make o\/star-fall on GitHub: HTTP 422/);
  assert.ok(!fs.existsSync(path.join(h.home, "GlassGames", "star-fall")), "not made on GitHub: the folder goes too");
  h = await fails({ createFails: "after-remote" }, /the repo was made: run setup again to push the game to it/);
  assert.ok(fs.existsSync(path.join(h.home, "GlassGames", "star-fall", "AGENTS.md")), "made: the folder stays for the next run");
  // The next run: the folder is the repo's game, and the repo on GitHub is still empty, so it is pushed.
  let r!: Harness;
  r = harness({ run: newRepoRuns(() => r, { upstream: false, empty: true }) });
  fs.cpSync(path.join(h.home, "GlassGames"), path.join(r.home, "GlassGames"), { recursive: true });
  await setupCommand(undefined, { host: true, yes: true, newGithub: "o/star-fall", only: "repo" }, r.deps);
  assert.ok(r.runs.some((x) => x.cmd === "git" && x.args.slice(2).join(" ") === "push --quiet -u origin HEAD"), r.say());
  assert.ok(!r.runs.some((x) => x.cmd === "gh" && x.args[1] === "create"));
  // A repo that has the team's work already is never pushed to by setup (ggd sync shares; found in review).
  let full!: Harness;
  full = harness({ run: newRepoRuns(() => full, { upstream: false, empty: false }) });
  fs.cpSync(path.join(h.home, "GlassGames"), path.join(full.home, "GlassGames"), { recursive: true });
  await setupCommand(undefined, { host: true, yes: true, newGithub: "o/star-fall", only: "repo" }, full.deps);
  assert.ok(!full.runs.some((x) => x.cmd === "git" && x.args.includes("push")), full.say());
  // The flags that don't go together.
  for (const [o, want] of [[{ public: true }, /--public goes with --new-github/], [{ newGithub: "o/a", github: "o/b" }, /give one of them/], [{ newGithub: "o/a/b" }, /--new-github is owner\/name/]] as const) {
    const b = harness();
    await assert.rejects(setupCommand(undefined, { host: true, yes: true, only: "repo", ...o }, b.deps), want);
  }
});

test("host, in a terminal: owner/name GitHub doesn't have is made after a yes, and a no clones as before", async () => {
  let y!: Harness;
  y = harness({ tty: true, answers: ["o/star-fall", ""], run: newRepoRuns(() => y) });
  y.deps.cwd = y.dir;
  await setupCommand(undefined, { host: true, only: "repo" }, y.deps);
  assert.match(y.say(), /o\/star-fall isn't on GitHub\. Create it \(private\) and start the game in it\? \[Y\/n\]/);
  assert.ok(y.runs.some((r) => r.cmd === "gh" && r.args.slice(0, 4).join(" ") === "repo create o/star-fall --private"), y.say());
  let n!: Harness;
  n = harness({ tty: true, answers: ["o/star-fall", "n"], run: newRepoRuns(() => n) });
  n.deps.cwd = n.dir;
  await setupCommand(undefined, { host: true, only: "repo" }, n.deps);
  assert.ok(!n.runs.some((r) => r.cmd === "gh" && r.args[1] === "create"), "a no makes nothing");
  assert.ok(n.runs.some((r) => r.args.includes("clone")), "it is cloned, as a repo the person has");
});

test("host, in a terminal: one question; owner/name clones it, a name starts a local game", async () => {
  const gh = harness({ tty: true, answers: ["o/star-fall"], run: cloneRuns({ ghSignedIn: true }) });
  gh.deps.cwd = gh.dir;
  await setupCommand(undefined, { host: true, only: "repo" }, gh.deps);
  assert.ok(fs.existsSync(path.join(gh.home, "GlassGames", "star-fall", "README.md")), gh.say());
  let h!: Harness;
  h = harness({ tty: true, answers: ["Night Shift"], run: workspaceGit(() => h) });
  h.deps.cwd = h.dir;
  await setupCommand(undefined, { host: true, only: "repo" }, h.deps);
  assert.ok(fs.existsSync(path.join(h.home, "GlassGames", "Night-Shift", "README.md")), h.say());
});

test("a first commit that fails leaves no half-made workspace, and says why", async () => {
  let h!: Harness;
  h = harness({ run: (cmd, a) => (cmd === "git" && a.includes("commit") ? bad("fatal: no space left on device") : workspaceGit(() => h)(cmd, a)) });
  const code = await setupCommand(undefined, { host: true, yes: true, json: true, newWorkspace: true, only: "repo" }, h.deps);
  assert.equal(code, 1);
  assert.deepEqual(fs.readdirSync(path.join(h.home, "GlassGames")), [], "nothing left behind");
  assert.match(h.say(), /repo failed: git commit in .*no space left on device/);
});

test("join --new-workspace: a local workspace instead of a clone, and the workspace settings point at it", async () => {
  let h!: Harness;
  h = harness({ run: (cmd, a) => workspaceGit(() => h)(cmd, a) ?? (cmd === "tailscale" && a[0] === "status" ? ok(TS_UP) : cmd === "ssh" ? ok("overview") : undefined) });
  await setupCommand(undefined, { join: "glassgames", yes: true, json: true, newWorkspace: true }, h.deps);
  const [made] = fs.readdirSync(path.join(h.home, "GlassGames"));
  const dir = path.join(h.home, "GlassGames", made);
  const steps = Object.fromEntries(JSON.parse(h.out.join("\n")).steps.map((s: { id: string }) => [s.id, s]));
  assert.equal(steps.clone.status, "done");
  assert.equal(steps.clone.detail, dir);
  assert.ok(!h.runs.some((r) => r.cmd === "gh" && r.args[0] === "repo"), "nothing to clone");
  assert.equal(JSON.parse(fs.readFileSync(h.deps.settingsFile, "utf8")).repo, dir);
});

test("a missing gh: on Windows the installer carries it (so it says to run the installer again), elsewhere it says what fetches it", () => {
  const j = (platform: NodeJS.Platform): Facts => ({ mode: "join", answers: { host: "glassgames", cloneRepo: "o/r", dir: "/c/r" }, marks: {}, config: "missing", claude: false, tailscale: "ok", hostReachable: true, gh: "missing", platform });
  const win = plan(j("win32")).find((s) => s.id === "clone")!;
  assert.equal(win.status, "blocked");
  assert.match(win.detail, /GlassGames installer carries it/);
  assert.ok(!win.detail.includes("cli.github.com"), "nobody is sent to download it on Windows");
  const mac = plan(j("darwin")).find((s) => s.id === "clone")!;
  assert.match(mac.detail, /ggd deps install gh/);
  assert.doesNotMatch(mac.detail, /ggd setup --yes/);
});

test("the join plan: tailscale, the share, the clone, the workspace, the check", () => {
  const j = (f: Partial<Facts> = {}): Facts => ({ mode: "join", answers: { host: "glassgames", cloneRepo: "o/r", dir: "/c/r" }, marks: {}, config: "missing", claude: false, ...f });
  let by = Object.fromEntries(plan(j({ tailscale: "missing" })).map((s) => [s.id, s]));
  assert.equal(by.tailscale.status, "blocked");
  assert.equal(by["host-reachable"].status, "blocked");
  by = Object.fromEntries(plan(j({ tailscale: "ok", hostReachable: false, gh: "ok" })).map((s) => [s.id, s]));
  assert.match(by["host-reachable"].detail, /accept the Tailscale share/);
  assert.equal(by.clone.status, "needed");
  assert.equal(by.workspace.status, "blocked");
  assert.equal(by["ssh-check"].status, "blocked");
  by = Object.fromEntries(plan(j({ tailscale: "ok", hostReachable: true, gh: "ok", cloneIsGit: true, workspaceSaved: true })).map((s) => [s.id, s]));
  assert.equal(by.workspace.status, "done");
  assert.equal(by["ssh-check"].status, "needed");
  assert.equal(by.agent.status, "skipped");
  const done = plan(j({ tailscale: "ok", hostReachable: true, cloneIsGit: true, workspaceSaved: true, marks: { "ssh-check": "ok", finish: "done" } }));
  assert.equal(complete(done), true);
  assert.match(done.at(-1)!.command!, /ggd workspace open --remote studio@glassgames --repo \/c\/r/);
});

test("githubOf reads https and ssh remotes, and nothing else", () => {
  assert.equal(githubOf("https://github.com/o/r.git"), "o/r");
  assert.equal(githubOf("git@github.com:o/r"), "o/r");
  assert.equal(githubOf("https://example.com/o/r.git"), undefined);
  // GitHub's own address only, not "github.com" anywhere in a URL; and never a name gh would read as a flag.
  assert.equal(githubOf("https://evil.example/github.com/o/r"), undefined);
  assert.equal(githubOf("https://github.com/-u/r"), undefined);
});

// ---------- the policy merge ----------

const WANT = { tag: "tag:glassgames", sources: ["a@github", "b@github"] };

test("the policy merge adds only what is missing, never touches the owner's entries, and is idempotent", () => {
  const owner = {
    groups: { "group:x": ["z@example.com"] },
    acls: [{ action: "accept", src: ["*"], dst: ["*:*"] }],
    grants: [{ src: ["me@github"], dst: ["tag:other"], ip: ["*"] }],
    ssh: [{ action: "check", src: ["autogroup:member"], dst: ["autogroup:self"], users: ["root"] }],
    tagOwners: { "tag:other": ["me@github"] },
  };
  const before = JSON.stringify(owner);
  const { next, added } = mergePolicy(owner, WANT);
  assert.equal(JSON.stringify(owner), before, "the input is not changed");
  assert.equal(added.length, 5, "the tag owner, then a grant and an SSH rule for each of two people");
  assert.deepEqual((next.grants as unknown[]).slice(0, 1), owner.grants, "the owner's grants stay first and as they were");
  assert.deepEqual(next.acls, owner.acls);
  assert.deepEqual(next.groups, owner.groups);
  assert.deepEqual((next.ssh as unknown[])[0], owner.ssh[0]);
  assert.deepEqual((next.tagOwners as Record<string, unknown>)["tag:other"], ["me@github"]);
  assert.deepEqual((next.tagOwners as Record<string, unknown>)["tag:glassgames"], ["autogroup:admin"]);
  assert.deepEqual((next.ssh as { users: string[] }[]).at(-1)!.users, ["studio"]);
  // Again on the result: nothing to add. A new person adds only their two entries.
  assert.equal(mergePolicy(next, WANT).added.length, 0);
  assert.deepEqual(mergePolicy(next, { ...WANT, sources: ["a@github", "b@github", "c@github"] }).added.map((a) => a.section), ["grants", "ssh"]);
  assert.equal(diffLines(added).length, 5);
  assert.ok(diffLines(added).every((l) => l.startsWith("+ ")));
});

test("an existing entry that already covers a person (case aside, wider rules too) is left alone; an owner's tag owner is kept", () => {
  const p = {
    tagOwners: { "tag:glassgames": ["me@github"] },
    grants: [{ src: ["A@github", "b@github"], dst: ["tag:glassgames", "tag:x"], ip: ["*"] }],
    ssh: [{ action: "accept", src: ["a@github", "b@github"], dst: ["tag:glassgames"], users: ["studio", "root"] }],
  };
  const { next, added } = mergePolicy(p, WANT);
  assert.equal(added.length, 0);
  assert.deepEqual(next, p);
  assert.deepEqual((next.tagOwners as Record<string, string[]>)["tag:glassgames"], ["me@github"]);
});

test("a grant for another port or user doesn't count; the merge needs a tag", () => {
  const p = { grants: [{ src: ["a@github"], dst: ["tag:glassgames"], ip: ["tcp:443"] }], ssh: [{ action: "accept", src: ["a@github"], dst: ["tag:glassgames"], users: ["root"] }], tagOwners: { "tag:glassgames": [] } };
  assert.equal(mergePolicy(p, { tag: "tag:glassgames", sources: ["a@github"] }).added.length, 2);
  assert.throws(() => mergePolicy({}, { tag: "glassgames", sources: ["a@github"] }), /tagged machine/);
  assert.equal(parseStrictPolicy('{"a": 1}')?.a, 1);
  assert.equal(parseStrictPolicy('{\n // comment\n "a": 1,\n}'), undefined, "HuJSON with comments is not rewritten");
});

// ---------- the API calls ----------

function fakeApi(policy: string, opts: { validate?: string; setStatus?: number; getStatus?: number } = {}) {
  const calls: { method: string; url: string; headers: Record<string, string>; body?: string }[] = [];
  const fetch: Fetch = async (url, init) => {
    calls.push({ url, ...init });
    const reply = (status: number, text: string, headers: Record<string, string> = {}) => ({ status, text: async () => text, headers: { get: (k: string) => headers[k.toLowerCase()] ?? null } });
    if (init.method === "GET") return reply(opts.getStatus ?? 200, policy, { etag: '"abc123"' });
    if (url.endsWith("/acl/validate")) return reply(200, opts.validate ?? "");
    return reply(opts.setStatus ?? 200, "{}");
  };
  const api: Api = { fetch, key: "tskey-api-SECRETKEY", tailnet: "-" };
  return { api, calls };
}

test("the policy API calls use the documented endpoints, the ETag as If-Match, and refuse a failing validation", async () => {
  const policy = JSON.stringify({ acls: [] });
  const { api, calls } = fakeApi(policy);
  const got = await getPolicy(api);
  assert.equal(got.etag, '"abc123"');
  assert.equal(calls[0].url, "https://api.tailscale.com/api/v2/tailnet/-/acl");
  assert.equal(calls[0].headers.Accept, "application/hujson");
  const { next } = mergePolicy(JSON.parse(got.text), WANT);
  assert.equal(await validatePolicy(api, next), undefined);
  assert.equal(calls[1].url, "https://api.tailscale.com/api/v2/tailnet/-/acl/validate");
  assert.equal(calls[1].method, "POST");
  assert.deepEqual((await setPolicy(api, next, got.etag)).ok, true);
  const set = calls[2];
  assert.equal(set.url, "https://api.tailscale.com/api/v2/tailnet/-/acl");
  assert.equal(set.headers["If-Match"], '"abc123"');
  assert.deepEqual(JSON.parse(set.body!), next);
  const failing = fakeApi(policy, { validate: JSON.stringify({ message: "test(s) failed", data: [{ user: "x" }] }) });
  assert.match((await validatePolicy(failing.api, next))!, /test\(s\) failed/);
  const stale = fakeApi(policy, { setStatus: 412 });
  assert.match((await setPolicy(stale.api, next, "abc")).message, /changed since/);
  await assert.rejects(getPolicy(fakeApi("", { getStatus: 403 }).api), /HTTP 403/);
  await assert.rejects(getPolicy({ ...api, tailnet: "../x" }), /tailnet name looks wrong/);
});

// ---------- the engine ----------

interface Harness {
  deps: SetupDeps;
  out: string[];
  err: string[];
  runs: { cmd: string; args: string[] }[];
  hostUps: HostOptions[];
  deviceCalls: string[][];
  peopleCalls: string[][];
  ensures: number;
  dir: string;
  home: string;
  repo: string;
  config: string;
  say: () => string;
}

/** A computer made of fakes: one run function answers for git, gh, claude, tailscale, ssh and the clipboard. */
function harness(o: { tty?: boolean; answers?: string[]; run?: (cmd: string, args: string[]) => RunResult | undefined; fetch?: Fetch; hostUpFails?: boolean; hostOk?: boolean } = {}): Harness {
  const dir = tmp();
  const home = path.join(dir, "home");
  fs.mkdirSync(home);
  const repo = path.join(dir, "game");
  fs.mkdirSync(repo);
  const out: string[] = [];
  const err: string[] = [];
  const runs: { cmd: string; args: string[] }[] = [];
  const answers = [...(o.answers ?? [])];
  // The config is the test's own (absent unless a test writes it): never the hub.json a developer keeps in their checkout.
  const env: NodeJS.ProcessEnv = { XDG_CONFIG_HOME: path.join(home, ".config"), PATH: "/usr/bin", GLASSGAMES_CONFIG: path.join(home, "hub.json") };
  const claudeAdded = { v: false };
  const run: SetupRun = async (cmd, args) => {
    runs.push({ cmd, args });
    const mine = o.run?.(cmd, args);
    if (mine) return mine;
    const line = `${cmd} ${args.join(" ")}`;
    if (cmd === "git" && args.includes("rev-parse")) return args[1] === repo || args[1] === path.join(dir, "clone") ? ok("true\n") : bad("not a repo");
    if (cmd === "git" && args.includes("get-url")) return ok("git@github.com:example-org/example-game.git\n");
    if (cmd === "gh" && args[0] === "--version") return ok("gh 2");
    if (cmd === "gh" && args[0] === "auth") return ok();
    if (cmd === "gh") return ok();
    // What setup looks for before it starts (git's developer tools on a Mac, Tailscale): present, unless a test says otherwise.
    if (cmd === "/usr/bin/xcode-select" && args[0] === "-p") return ok("/Library/Developer/CommandLineTools\n");
    if (cmd === "tailscale" && args[0] === "version") return ok("1.0\n");
    if (cmd === "glasswitness") return bad("nope", { missing: true });
    if (cmd === "claude" && args[0] === "--version") return ok("2.1");
    if (cmd === "claude" && args[0] === "mcp" && args[1] === "get") return claudeAdded.v ? ok() : bad("not found");
    if (cmd === "claude" && args[0] === "mcp" && args[1] === "add") return (claudeAdded.v = true), ok();
    if (cmd === "pbcopy" || cmd === "open" || cmd === "xdg-open") return ok();
    return bad(`unexpected: ${line}`, { missing: true });
  };
  const h: Harness = {
    out,
    err,
    runs,
    hostUps: [],
    deviceCalls: [],
    peopleCalls: [],
    ensures: 0,
    dir,
    home,
    repo,
    config: path.join(dir, "hub.json"),
    say: () => out.join("\n") + "\n" + err.join("\n"),
    deps: {
      run,
      out: (l) => void out.push(l),
      err: (l) => void err.push(l),
      tty: o.tty === true,
      ask: async (q) => {
        out.push(`? ${q}`);
        if (!answers.length) throw new Error(`asked with nothing to answer: ${q}`);
        return answers.shift()!;
      },
      env,
      home,
      cwd: dir,
      platform: "darwin",
      fetch: o.fetch ?? (async () => { throw new Error("no network in this test"); }),
      stateFile: path.join(home, ".config", "glassgames", "setup.json"),
      settingsFile: path.join(home, ".config", "glassgames", "workspace.json"),
      ggd: "/opt/ggd/bin/ggd",
      contextHash: () => "h-current",
      service: { ensure: async () => (h.ensures++, "installed"), probe: async () => ({ loaded: "running", running: h.ensures > 0, answers: true, where: "x", logs: "x" }) },
      host: {
        up: async (ho, io) => {
          h.hostUps.push(ho);
          if (o.hostUpFails) throw new Error("docker is not installed");
          io.out("Sign the studio's machine in to your tailnet: https://login.tailscale.com/a/abc123");
          writeState(hostDir(env, home), { enabled: true, people: ho.people ? Object.fromEntries(ho.people.split(",").map((p) => p.split("="))) as never : {}, run: { image: "x" } as never, ...(ho.tags ? { tags: ho.tags.split(",") } : {}) });
          return 0;
        },
        status: async (_o, io) => (io.out("studio: running"), o.hostOk === false ? 1 : 0),
        devices: async (args, _o, io) => {
          h.deviceCalls.push(args);
          const dir = hostDir(env, home);
          const s = readState(dir);
          if (args[0] === "add") writeState(dir, { ...s, devices: { ...s.devices, [args[1].toLowerCase()]: args[2] } });
          io.out(`claimed ${args[1]}`);
          return 0;
        },
        people: async (args, _o, io) => {
          h.peopleCalls.push(args);
          const dir = hostDir(env, home);
          const s = readState(dir);
          if (args[0] === "add") writeState(dir, { ...s, people: { ...s.people, [args[1].toLowerCase()]: args[2] as never } });
          io.out(`${args[1]} may join as ${args[2]}.`);
          return 0;
        },
      },
    },
  };
  return h;
}

const args = (h: Harness, extra: SetupOptions): SetupOptions => ({ host: true, yes: true, repo: h.repo, config: h.config, ...extra });

test("flag-only host setup runs every local step with no prompts, never an outward one, and a second run does nothing", async () => {
  const h = harness();
  // The person added the policy lines by hand (a tagged studio can't sign in before they are there).
  const code = await setupCommand(undefined, args(h, { people: "a@github=dev,b@github=viewer", hostname: "studio-box", tags: "tag:glassgames", noOpen: true, json: true, done: "tailscale-policy" }), h.deps);
  const result = JSON.parse(h.out.join("\n"));
  assert.equal(code, 0, "setup completes: the agent step is optional");
  const by = Object.fromEntries(result.steps.map((s: { id: string; status: string }) => [s.id, s.status]));
  assert.equal(by.repo, "done");
  assert.equal(by.config, "done");
  assert.equal(by.service, "done");
  assert.equal(by["host-up"], "done");
  assert.equal(by["github-invites"], undefined);
  assert.equal(by["tailscale-policy"], "done");
  assert.equal(by.agent, "needed", "optional: still open");
  assert.equal(by.finish, "done", "finish ran with the agent step still open");
  assert.equal(result.complete, true, "setup is complete without the coding agent");
  assert.deepEqual(result.urls, ["https://login.tailscale.com/a/abc123"], "the sign-in link comes back as data");
  assert.equal(result.next, undefined, "with only the optional agent step left there is no next: an agent following it would change the person's Claude config");
  // Written: hub.json (valid, 0600, with the game's GitHub), and the progress file (0600).
  const cfg = loadConfig(h.config);
  assert.equal(cfg.github, "example-org/example-game");
  assert.equal(cfg.project?.repo, h.repo);
  assert.deepEqual(cfg.sources, [], "no asset command, no source");
  assert.equal(fs.statSync(h.config).mode & 0o777, 0o600);
  assert.equal(fs.statSync(h.deps.stateFile).mode & 0o777, 0o600);
  assert.deepEqual(h.hostUps.map((u) => [u.people, u.hostname, u.tags, u.noOpen]), [["a@github=dev,b@github=viewer", "studio-box", "tag:glassgames", true]]);
  // Nothing outward ran.
  assert.ok(!h.runs.some((r) => r.cmd === "gh" && r.args[0] === "api"), "no GitHub invite");
  assert.ok(!h.runs.some((r) => r.cmd === "claude" && r.args[1] === "add"), "no claude mcp add");
  assert.equal(h.hostUps.length, 1);
  // Again: resumable. Nothing is redone.
  h.out.length = 0;
  h.runs.length = 0;
  const ensures = h.ensures;
  await setupCommand(undefined, args(h, { json: true }), h.deps);
  assert.equal(h.hostUps.length, 1, "host up isn't run again");
  assert.equal(h.ensures, ensures, "the service isn't installed again");
  assert.deepEqual(h.runs.filter((r) => r.cmd === "git" && r.args.includes("get-url")), [], "the remote isn't read again");
});

test("with its own flag each outward step runs: the policy write, claude mcp add; the retired --invite-github sends nothing and says where invites live", async () => {
  const keyFile = path.join(tmp(), "ts.key");
  fs.writeFileSync(keyFile, "tskey-api-SECRETKEY\n", { mode: 0o600 });
  const policy = { acls: [{ action: "accept", src: ["*"], dst: ["*:*"] }] };
  const f = fakeApi(JSON.stringify(policy));
  const h = harness({ fetch: f.api.fetch });
  await setupCommand(undefined, args(h, { people: "a@github=dev,b@github=viewer,me@github=owner", tags: "tag:glassgames", noOpen: true, inviteGithub: true, applyTailscalePolicy: true, tailscaleApiKeyFile: keyFile, addClaudeMcp: true, json: true }), h.deps);
  assert.deepEqual(h.runs.filter((r) => r.cmd === "gh" && r.args[0] === "api"), [], "setup never invites anyone on GitHub, whatever the flag");
  assert.match(h.say(), /Ignored --invite-github \(deprecated\): Setup sends no invites\. Invite people from the Studio Manager's Invites page/);
  assert.deepEqual(h.runs.find((r) => r.cmd === "claude" && r.args[1] === "add")!.args, ["mcp", "add", "--scope", "user", "glassgames", "--", "/opt/ggd/bin/ggd", "mcp"]);
  const post = f.calls.find((c) => c.method === "POST" && c.url.endsWith("/acl"))!;
  assert.equal(post.headers["If-Match"], '"abc123"');
  assert.equal(JSON.parse(post.body!).acls.length, 4, "the policy has acls: an acl for each person, the owner too");
  const state = JSON.parse(fs.readFileSync(h.deps.stateFile, "utf8"));
  assert.equal(state.marks["tailscale-policy"], "done");
  assert.equal(state.marks["invited:a@github"], undefined);
  // The key never shows: not in output, not in any program's arguments, not in the progress file.
  const everything = JSON.stringify([h.out, h.err, h.runs, state]);
  assert.ok(!everything.includes("SECRETKEY"));
});

test("the policy is validated and shown, and not written without the flag; a policy with comments is shown too", async () => {
  const keyFile = path.join(tmp(), "ts.key");
  fs.writeFileSync(keyFile, "tskey-api-SECRETKEY\n", { mode: 0o600 });
  const f = fakeApi(JSON.stringify({ acls: [] }));
  const h = harness({ fetch: f.api.fetch });
  await setupCommand(undefined, args(h, { people: "a@github=dev", tags: "tag:glassgames", tailscaleApiKeyFile: keyFile, only: "tailscale-policy" }), h.deps);
  assert.ok(h.say().includes("+ acls:"), "the diff is shown");
  assert.match(h.say(), /pass --apply-tailscale-policy/);
  assert.ok(!f.calls.some((c) => c.method === "POST" && c.url.endsWith("/acl")), "no write");
  assert.ok(f.calls.some((c) => c.url.endsWith("/acl/validate")), "validated first");
  // A policy with comments is written as text (see setup_hujson.test.ts); here only that the line is shown and nothing sent.
  const writes = fakeApi('{\n  // mine\n  "acls": [],\n}');
  const c = harness({ fetch: writes.api.fetch });
  await setupCommand(undefined, args(c, { people: "a@github=dev", tags: "tag:glassgames", tailscaleApiKeyFile: keyFile, only: "tailscale-policy" }), c.deps);
  assert.ok(c.say().includes("+ acls:"));
  assert.ok(!writes.calls.some((x) => x.method === "POST" && x.url.endsWith("/acl")), "not written without the flag");
});

test("setup that needs an answer it wasn't given says so and asks nothing; it needs a side", async () => {
  const h = harness();
  await assert.rejects(setupCommand(undefined, { yes: true }, h.deps), /say which side/);
  const code = await setupCommand(undefined, { host: true, yes: true, config: h.config, json: true }, { ...h.deps, cwd: h.dir });
  assert.equal(code, 1);
  assert.equal(JSON.parse(h.out.join("\n")).steps.find((s: { id: string }) => s.id === "repo").status, "needed");
  assert.equal(h.out.some((l) => l.startsWith("?")), false, "nothing was asked");
});

test("in a terminal it asks the side, the folder and the coding agent: no invites, no policy, no art, no task source", async () => {
  const a2 = harness({ tty: true });
  a2.deps.cwd = a2.repo;
  const asked: string[] = [];
  // The people come with the flag; then only the coding agent (a no). Nothing about the people is asked or sent.
  const answersIn = ["host", "y", "n"];
  a2.deps.ask = async (q) => {
    asked.push(q);
    if (!answersIn.length) throw new Error(`unexpected question: ${q}`);
    return answersIn.shift()!;
  };
  await setupCommand(undefined, { config: a2.config, noOpen: true, people: "a@github=dev,b@github=viewer" }, a2.deps);
  assert.match(asked[0], /host a studio for your team, or join one/);
  assert.match(asked[1], /Use this folder as the game's repo/);
  assert.ok(!asked.some((q) => /policy|art manifest|GlassWitness|Who (else )?may join/i.test(q)), asked.join(" | "));
  assert.ok(!asked.some((q) => /invite|share/i.test(q)), "no invite or share question");
  assert.ok(asked.some((q) => /claude mcp add/.test(q)), "the coding agent is still asked");
  assert.deepEqual(a2.runs.filter((r) => r.cmd === "gh" && r.args[0] === "api"), [], "nothing is sent about people");
});

test("GitHub usernames follow GitHub's rule: no leading, trailing or doubled hyphen, 39 at most", async () => {
  const { GH_USER } = await import("../src/github_invite.ts");
  for (const ok of ["a", "sam-dev", "a-b-c", "a".repeat(39), "Sam1"]) assert.ok(GH_USER.test(ok), ok);
  for (const bad of ["", "-sam", "sam-", "sam--dev", "sam dev", "a".repeat(40), "sam_dev", "sam\n"]) assert.ok(!GH_USER.test(bad), JSON.stringify(bad));
});

test("--add-claude-mcp brings the coding agent step back after a no (--no-agent), and a retired --done is ignored with a note", async () => {
  const h = harness();
  await setupCommand(undefined, args(h, { noAgent: true, noOpen: true, json: true, done: "tailscale-policy" }), h.deps);
  assert.equal(JSON.parse(h.out.join("\n")).steps.find((s: { id: string }) => s.id === "agent").status, "skipped");
  h.out.length = 0;
  await setupCommand("status", args(h, { addClaudeMcp: true, json: true, done: "github-invites,tailscale-share" }), h.deps);
  const st = JSON.parse(h.out.join("\n")).steps;
  assert.equal(st.find((s: { id: string }) => s.id === "agent").status, "needed", "the person's later yes overrides the earlier not now");
  assert.match(h.err.join("\n"), /Ignored --done github-invites: that step is gone\. Setup sends no invites/);
  assert.ok(!st.some((s: { id: string }) => s.id === "github-invites" || s.id === "tailscale-share"));
});

test("setup status writes nothing and reports each step; --done records a manual step; --only runs one", async () => {
  const h = harness();
  await setupCommand("status", args(h, { json: true }), h.deps);
  assert.equal(fs.existsSync(h.deps.stateFile), false, "status leaves no progress file");
  assert.equal(JSON.parse(h.out.join("\n")).steps.length, STEPS.filter((s) => s.mode === "host").length);
  await assert.rejects(setupCommand(undefined, args(h, { done: "nonsense" }), h.deps), /no step "nonsense"/);
  h.out.length = 0;
  await setupCommand(undefined, args(h, { only: "repo", json: true }), h.deps);
  assert.equal(h.ensures, 0, "--only repo runs nothing else");
  assert.equal(h.hostUps.length, 0);
  assert.equal(JSON.parse(fs.readFileSync(h.deps.stateFile, "utf8")).answers.repo, h.repo);
});

test("a step that fails leaves the earlier ones done, so the next run resumes after it", async () => {
  const h = harness({ hostUpFails: true });
  const code = await setupCommand(undefined, args(h, { people: "a@github=dev", json: true, done: "tailscale-policy" }), h.deps);
  assert.equal(code, 1);
  assert.match(h.say(), /host-up failed: docker is not installed/);
  const state = JSON.parse(fs.readFileSync(h.deps.stateFile, "utf8"));
  assert.equal(state.answers.repo, h.repo);
  assert.ok(fs.existsSync(h.config));
  const ensures = h.ensures;
  h.runs.length = 0;
  await setupCommand(undefined, args(h, { json: true }), { ...h.deps, host: { ...h.deps.host, up: async (ho) => (h.hostUps.push(ho), writeState(hostDir(h.deps.env, h.home), { enabled: true, people: {}, run: { image: "x" } as never }), 0) } });
  assert.equal(h.ensures, ensures, "the service step isn't repeated");
  assert.equal(h.hostUps.at(-1)!.people, "a@github=dev", "the people answered before the failure are kept");
});

// ---------- joining ----------

const TS_UP = JSON.stringify({ BackendState: "Running", Peer: { n1: { HostName: "glassgames", DNSName: "glassgames.tail1234.ts.net." } } });

test("join: checks Tailscale and the share, clones, saves the workspace, checks ssh, offers the command", async () => {
  const h = harness({ run: (cmd, a) => (cmd === "tailscale" && a[0] === "status" ? ok(TS_UP) : cmd === "ssh" ? ok("overview") : cmd === "gh" && a[0] === "repo" ? (fs.mkdirSync(path.join(h.dir, "clone")), ok()) : undefined) });
  const code = await setupCommand(undefined, { join: "glassgames", yes: true, repo: "example-org/example-game", dir: path.join(h.dir, "clone"), json: true }, h.deps);
  assert.equal(code, 0, h.say());
  const result = JSON.parse(h.out.join("\n"));
  assert.equal(result.complete, true);
  assert.deepEqual(h.runs.find((r) => r.cmd === "gh" && r.args[0] === "repo")!.args, ["repo", "clone", "example-org/example-game", path.join(h.dir, "clone")]);
  const ssh = h.runs.find((r) => r.cmd === "ssh")!;
  // The full name the tailnet lists, not the short one: Windows can't resolve a shared-in machine's short name.
  assert.deepEqual(ssh.args, ["-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=accept-new", "-o", "ConnectTimeout=10", "studio@glassgames.tail1234.ts.net", "pane", "overview"]);
  const saved = JSON.parse(fs.readFileSync(h.deps.settingsFile, "utf8"));
  assert.deepEqual(saved, { remote: "studio@glassgames.tail1234.ts.net", repo: path.join(h.dir, "clone") });
  assert.ok(!h.runs.some((r) => r.cmd === "claude" && r.args[1] === "add"), "no outward step without its flag");
  assert.ok(h.say().includes("ggd workspace open --remote studio@glassgames.tail1234.ts.net"));
});

test("open: setup ends in the studio without asking; an all-done setup opens it at once; no terminal gets the command", async () => {
  // "Open when installed" (the installers) and the Start menu's GlassGames run `ggd open`: setup, then the studio.
  const opened = (h: Harness) => h.runs.filter((r) => r.cmd === "/opt/ggd/bin/ggd" && r.args[0] === "workspace");
  const tsRun = (h: () => Harness) => (cmd: string, a: string[]) => (cmd === "tailscale" && a[0] === "status" ? ok(TS_UP) : cmd === "ssh" ? ok("overview") : cmd === "gh" && a[0] === "repo" ? (fs.mkdirSync(path.join(h().dir, "clone")), ok()) : cmd === "/opt/ggd/bin/ggd" ? ok() : undefined);
  let h: Harness;
  h = harness({ tty: true, answers: [""], run: tsRun(() => h) });
  const flags = { join: "glassgames", repo: "example-org/example-game", dir: path.join(h.dir, "clone"), openStudio: true };
  assert.equal(await setupCommand(undefined, flags, h.deps), 0, h.say());
  assert.ok(!h.out.some((l) => l.includes("Open it now?")), "not asked: it was chosen");
  assert.ok(h.out.some((l) => l.includes("Setup is done. Press Enter to open the studio")), "what setup said can be read before the studio covers it");
  assert.deepEqual(opened(h).map((r) => r.args), [["workspace", "open", "--remote", "studio@glassgames.tail1234.ts.net", "--repo", path.join(h.dir, "clone")]], "opened once, at the end");
  // again, with everything done: straight to the studio, no step list
  h.runs.length = 0;
  h.out.length = 0;
  assert.equal(await setupCommand(undefined, { openStudio: true }, h.deps), 0, h.say());
  assert.equal(opened(h).length, 1);
  assert.ok(!h.out.some((l) => /finish\s+done/.test(l)), "no step list on the way in");
  assert.ok(!h.out.some((l) => l.includes("Press Enter")), "no pause when setup did nothing");
  // one step (--only) opens nothing
  h.runs.length = 0;
  await setupCommand(undefined, { only: "ssh-check", openStudio: true }, h.deps);
  assert.equal(opened(h).length, 0);
  // no terminal (an agent's shell): the command, not a studio
  const g = harness({ tty: false, run: tsRun(() => g) });
  assert.equal(await setupCommand(undefined, { join: "glassgames", yes: true, repo: "example-org/example-game", dir: path.join(g.dir, "clone"), openStudio: true }, g.deps), 0, g.say());
  assert.equal(opened(g).length, 0);
  assert.ok(g.say().includes("Open the studio: ggd workspace open --remote studio@glassgames.tail1234.ts.net --repo"));
  // not complete: nothing opens
  const n = harness({ tty: true, run: (cmd, a) => (cmd === "tailscale" && a[0] === "status" ? ok(JSON.stringify({ BackendState: "Running", Peer: {} })) : cmd === "/opt/ggd/bin/ggd" ? ok() : undefined) });
  await setupCommand(undefined, { join: "glassgames", yes: true, repo: "o/r", dir: path.join(n.dir, "r"), openStudio: true }, n.deps);
  assert.equal(opened(n).length, 0);
});

test("a computer that can't host (not a Mac, Linux or Windows PC): --host is refused, nobody is asked to host, and one saved as a host joins instead", async () => {
  // Found from the Windows installer (2026-12-11): a PC saved as a host carried on into "the bridge service is for a
  // Mac (launchd) or Linux (systemd)", because the bridge runs as a service only there.
  const win = (h: Harness) => ({ ...h.deps, platform: "freebsd" as NodeJS.Platform });
  const refused = harness({ tty: true });
  await assert.rejects(setupCommand(undefined, { host: true, yes: true }, win(refused)), /hosting a studio needs a Mac, Linux or Windows computer.*ggd setup --join HOST/);
  // fresh: straight to the studio's name, no host-or-join question
  const fresh = harness({ tty: true, answers: ["glassgames"], run: (cmd, a) => (cmd === "tailscale" && a[0] === "status" ? ok(JSON.stringify({ BackendState: "Running", Peer: {} })) : undefined) });
  await setupCommand(undefined, { only: "tailscale" }, win(fresh));
  assert.ok(!fresh.out.some((l) => l.includes("host a studio for your team, or join one")), "not asked to host");
  assert.ok(fresh.out.some((l) => l.includes("This computer joins a studio (hosting one needs a Mac, Linux or Windows computer).")));
  assert.equal(JSON.parse(fs.readFileSync(fresh.deps.stateFile, "utf8")).mode, "join");
  // saved as a host (a Windows laptop, found live): it joins instead, the host answers set aside, and the service step never runs
  const saved = harness({ tty: true, answers: ["glassgames"], run: (cmd, a) => (cmd === "tailscale" && a[0] === "status" ? ok(JSON.stringify({ BackendState: "Running", Peer: {} })) : undefined) });
  fs.mkdirSync(path.dirname(saved.deps.stateFile), { recursive: true });
  fs.writeFileSync(saved.deps.stateFile, JSON.stringify({ mode: "host", answers: { hostname: "glassgames", tasks: "list" }, marks: { people: "done" } }));
  await setupCommand(undefined, { only: "tailscale" }, win(saved));
  assert.ok(saved.out.some((l) => l.includes("set up to host a studio, which needs a Mac, Linux or Windows computer: it joins one instead")));
  const st = JSON.parse(fs.readFileSync(saved.deps.stateFile, "utf8"));
  assert.equal(st.mode, "join");
  assert.equal(st.answers.host, "glassgames");
  assert.equal(st.marks.people, undefined, "the host's marks are set aside");
  assert.equal(saved.ensures, 0, "no bridge service");
  // status on such a PC: a join with nothing done (not the host's marks), and saves nothing
  const st2 = harness({ tty: false });
  fs.mkdirSync(path.dirname(st2.deps.stateFile), { recursive: true });
  const hostState = JSON.stringify({ mode: "host", answers: { hostname: "glassgames" }, marks: { people: "done", agent: "done" } });
  fs.writeFileSync(st2.deps.stateFile, hostState);
  await setupCommand("status", { json: true }, win(st2));
  const rep = JSON.parse(st2.out.join("\n"));
  assert.equal(rep.mode, "join");
  assert.notEqual(rep.steps.find((x: { id: string }) => x.id === "agent")?.status, "done", "the host's agent mark doesn't carry over");
  assert.equal(fs.readFileSync(st2.deps.stateFile, "utf8"), hostState, "status saved nothing");
  // a fresh PC's status points at joining only
  const st3 = harness({ tty: false });
  await setupCommand("status", { json: true }, win(st3));
  assert.equal(JSON.parse(st3.out.join("\n")).next, "ggd setup --join HOST");
});

test("Windows hosts: --host is allowed, a saved host stays a host, and with nobody there and no side chosen it joins as before", async () => {
  const win = (h: Harness) => ({ ...h.deps, platform: "win32" as NodeJS.Platform });
  const a = harness({ tty: false });
  await setupCommand("status", { host: true, json: true }, win(a));
  assert.equal(JSON.parse(a.out.join("\n")).mode, "host");
  // saved as a host: it stays one (status saves nothing)
  const b = harness({ tty: false });
  fs.mkdirSync(path.dirname(b.deps.stateFile), { recursive: true });
  fs.writeFileSync(b.deps.stateFile, JSON.stringify({ mode: "host", answers: { hostname: "glassgames" }, marks: { people: "done" } }));
  await setupCommand("status", { json: true }, win(b));
  assert.equal(JSON.parse(b.out.join("\n")).mode, "host");
  // the installer's no-flags run: joins, and says how to host
  const c = harness({ tty: false, answers: [] });
  await setupCommand(undefined, { only: "tailscale", yes: true }, win(c)).catch(() => undefined);
  assert.ok(c.out.some((l) => l.includes("No side chosen, so this computer joins a studio (to host one: ggd setup --host).")));
  // at a terminal it ASKS (the installer's "Open when installed" runs ggd open in an interactive PowerShell), and
  // hosts only when the person answers host
  const asked: string[] = [];
  const t = harness({ tty: true, answers: ["join", "glassgames"], run: (cmd, a) => (cmd === "tailscale" && a[0] === "status" ? ok(JSON.stringify({ BackendState: "Running", Peer: {} })) : undefined) });
  const ask = t.deps.ask;
  t.deps.ask = async (q) => (asked.push(q), ask(q));
  await setupCommand(undefined, { only: "tailscale" }, win(t));
  assert.ok(asked.some((q) => q.includes("host a studio for your team, or join one")), "asked which side");
  assert.equal(JSON.parse(fs.readFileSync(t.deps.stateFile, "utf8")).mode, "join");
  assert.equal(t.ensures, 0, "nothing hosted");
  const h2 = harness({ tty: true, answers: ["host"] });
  const q2: string[] = [];
  const ask2 = h2.deps.ask;
  h2.deps.ask = async (q) => (q2.push(q), ask2(q));
  await setupCommand(undefined, { only: "people", yes: false }, win(h2)).catch(() => undefined);
  assert.ok(q2[0].includes("host a studio for your team, or join one"));
  assert.equal(JSON.parse(fs.readFileSync(h2.deps.stateFile, "utf8")).mode, "host", "hosts because the person said host");
  // a Mac asked the same way still has to say which side
  await assert.rejects(setupCommand(undefined, { yes: true }, { ...c.deps, platform: "darwin" }), /say which side/);
});

test("join: the studio's door answering a session with no terminal counts as reached; not listed and real failures say so", async () => {
  // Found against a real door from a Windows PC (2026-12-11): the check asks for no terminal, the door lets the person
  // in and the studio says it needs one (exit 2), and setup read that as a failure, showing ssh's host-key warning.
  const warn = "Warning: Permanently added 'glassgames.tail1234.ts.net' (ED25519) to the list of known hosts.\r\n";
  const door = fs.readFileSync(path.join(import.meta.dirname, "..", "src", "studio", "app.ts"), "utf8").match(/The studio needs a terminal[^'"]*/)![0];
  const notListed = fs.readFileSync(path.join(import.meta.dirname, "..", "src", "studio", "session.ts"), "utf8").match(/You're not on this hub's list[^"]*/)![0];
  const run = (h: () => Harness, ssh: RunResult) => (cmd: string, a: string[]) => (cmd === "tailscale" && a[0] === "status" ? ok(TS_UP) : cmd === "ssh" ? ssh : cmd === "gh" && a[0] === "repo" ? (fs.mkdirSync(path.join(h().dir, "clone")), ok()) : undefined);
  const flags = (h: Harness) => ({ join: "glassgames", yes: true, repo: "example-org/example-game", dir: path.join(h.dir, "clone") });
  let h: Harness;
  h = harness({ run: run(() => h, bad(`${warn}${door}\n`, { code: 2 })) });
  assert.equal(await setupCommand(undefined, flags(h), h.deps), 0, h.say());
  assert.match(h.say(), /studio@glassgames\.tail1234\.ts\.net answers\./);
  let g: Harness;
  g = harness({ run: run(() => g, bad(`${warn}${notListed}\n`, { code: 1 })) });
  await setupCommand(undefined, flags(g), g.deps);
  assert.match(g.say(), /let you in over Tailscale, but you're not on the studio's list/);
  let f: Harness;
  f = harness({ run: run(() => f, bad(`${warn}ssh: connect to host glassgames.tail1234.ts.net port 22: Connection timed out\n`, { code: 255 })) });
  await setupCommand(undefined, flags(f), f.deps);
  assert.match(f.say(), /ssh didn't reach the studio \(ssh: connect to host .* Connection timed out\)/, "the real reason, not the host-key warning");
  // the door's words from something that didn't exit as the door does (2) don't count
  let e: Harness;
  e = harness({ run: run(() => e, bad(`${door}\n`, { code: 255 })) });
  await setupCommand(undefined, flags(e), e.deps);
  assert.doesNotMatch(e.say(), /answers\./);
});

test("join: a computer signed in as a tagged device is told so, not to accept a share", async () => {
  // Found on the owner's PC (2026-12-11): on its own tailnet it is tag:pc, the policy gives that tag no way to the studio,
  // and setup said to accept a share the host had never sent.
  const tagged = JSON.stringify({ BackendState: "Running", Self: { Tags: ["tag:pc"] }, Peer: {} });
  const h = harness({ run: (cmd, a) => (cmd === "tailscale" && a[0] === "status" ? ok(tagged) : undefined) });
  await setupCommand("status", { join: "glassgames", repo: "o/r", dir: path.join(h.dir, "r"), json: true }, h.deps);
  const step = JSON.parse(h.out.join("\n")).steps.find((s: { id: string }) => s.id === "host-reachable");
  assert.equal(step.status, "blocked");
  assert.match(step.detail, /signed in as a tagged device \(tag:pc\).*Switch Tailscale to the account the studio is shared with/);
  assert.doesNotMatch(step.detail, /accept the Tailscale share/);
});

test("join: a workspace saved by an earlier run under the short name still counts", async () => {
  const h = harness({ run: (cmd, a) => (cmd === "tailscale" && a[0] === "status" ? ok(TS_UP) : cmd === "ssh" ? ok("overview") : undefined) });
  fs.mkdirSync(path.join(h.dir, "clone"));
  fs.mkdirSync(path.dirname(h.deps.settingsFile), { recursive: true });
  fs.writeFileSync(h.deps.settingsFile, JSON.stringify({ remote: "studio@glassgames", repo: path.join(h.dir, "clone") }));
  await setupCommand("status", { join: "glassgames", repo: path.join(h.dir, "clone"), json: true }, h.deps);
  const steps = JSON.parse(h.out.join("\n")).steps;
  assert.equal(steps.find((s: { id: string }) => s.id === "workspace").status, "done");
});

test("join: a share not accepted blocks with what to do; Tailscale SSH's browser check is not a failure and its link comes back as data", async () => {
  const noPeer = harness({ run: (cmd, a) => (cmd === "tailscale" && a[0] === "status" ? ok(JSON.stringify({ BackendState: "Running", Peer: {} })) : undefined) });
  const code = await setupCommand(undefined, { join: "glassgames", yes: true, repo: "o/r", dir: path.join(noPeer.dir, "r"), json: true }, noPeer.deps);
  assert.equal(code, 1);
  const steps = JSON.parse(noPeer.out.join("\n")).steps;
  assert.match(steps.find((s: { id: string }) => s.id === "host-reachable").detail, /accept the Tailscale share/);
  assert.ok(!noPeer.runs.some((r) => r.cmd === "ssh"), "ssh isn't tried while the machine is invisible");
  const check = harness({ run: (cmd, a) => (cmd === "tailscale" && a[0] === "status" ? ok(TS_UP) : cmd === "ssh" ? bad("# Tailscale SSH requires an additional check.\n# To authenticate, visit: https://login.tailscale.com/a/xyz789") : undefined) });
  fs.mkdirSync(path.join(check.dir, "clone"));
  await setupCommand(undefined, { join: "glassgames", yes: true, repo: path.join(check.dir, "clone"), json: true }, check.deps);
  const out = JSON.parse(check.out.join("\n"));
  assert.deepEqual(out.urls, ["https://login.tailscale.com/a/xyz789"]);
  assert.equal(out.steps.find((s: { id: string }) => s.id === "ssh-check").status, "needed");
  assert.match(check.say(), /not a failure/);
});

test("join: Tailscale signed out surfaces its sign-in link; a bad machine name is refused", async () => {
  const h = harness({ run: (cmd, a) => (cmd === "tailscale" && a[0] === "status" ? ok(JSON.stringify({ BackendState: "NeedsLogin" })) : cmd === "tailscale" && a[0] === "up" ? bad("To authenticate, visit:\n\thttps://login.tailscale.com/a/in123") : undefined) });
  await setupCommand(undefined, { join: "glassgames", yes: true, only: "tailscale", json: true }, h.deps);
  assert.deepEqual(JSON.parse(h.out.join("\n")).urls, ["https://login.tailscale.com/a/in123"]);
  await assert.rejects(setupCommand(undefined, { join: "-oProxyCommand=x", yes: true }, h.deps), /isn't a machine name/);
});

test("join: a dotted public name is refused, even if a tailnet machine shares its first label; ssh only goes to a tailnet name", async () => {
  const h = harness({ run: (cmd, a) => (cmd === "tailscale" && a[0] === "status" ? ok(TS_UP) : cmd === "ssh" ? ok("overview") : undefined) });
  await assert.rejects(setupCommand(undefined, { join: "glassgames.attacker.example", yes: true }, h.deps), /isn't a machine name/);
  assert.ok(!h.runs.some((r) => r.cmd === "ssh"));
  // The full MagicDNS name works, matched whole; a different tailnet's name with the same label doesn't.
  fs.mkdirSync(path.join(h.dir, "clone"));
  await setupCommand(undefined, { join: "glassgames.tail1234.ts.net", yes: true, repo: path.join(h.dir, "clone"), json: true }, h.deps);
  assert.ok(h.runs.some((r) => r.cmd === "ssh" && r.args.includes("studio@glassgames.tail1234.ts.net")));
  const other = harness({ run: (cmd, a) => (cmd === "tailscale" && a[0] === "status" ? ok(TS_UP) : undefined) });
  fs.mkdirSync(path.join(other.dir, "clone"));
  await setupCommand(undefined, { join: "glassgames.other5678.ts.net", yes: true, repo: path.join(other.dir, "clone"), json: true }, other.deps);
  assert.ok(!other.runs.some((r) => r.cmd === "ssh"), "not on this tailnet: ssh isn't tried");
});

test("join: a link in the studio's ssh output that isn't Tailscale's is never offered as a setup link", async () => {
  const h = harness({ run: (cmd, a) => (cmd === "tailscale" && a[0] === "status" ? ok(TS_UP) : cmd === "ssh" ? bad("Please authenticate at https://phish.example/login and https://login.tailscale.com/a/ok1\x1b]8;;x\x07") : undefined) });
  fs.mkdirSync(path.join(h.dir, "clone"));
  await setupCommand(undefined, { join: "glassgames", yes: true, repo: path.join(h.dir, "clone"), json: true }, h.deps);
  const urls = JSON.parse(h.out.join("\n")).urls as string[];
  assert.ok(!urls.some((u) => u.includes("phish")), JSON.stringify(urls));
  assert.ok(urls.every((u) => /^https:\/\/login\.tailscale\.com\/[\x21-\x7e]+$/.test(u)));
});

// ---------- the guide ----------

test("skill show is written from the step and flag lists: every step and flag is in it, and the rules are", () => {
  const text = skillText();
  for (const s of STEPS) assert.ok(text.includes(`\`${s.id}\``), `step ${s.id}`);
  for (const f of FLAGS) assert.ok(text.includes(`\`${f.flag}\``), `flag ${f.flag}`);
  for (const f of ["--invite-github", "--apply-tailscale-policy", "--add-claude-mcp", "--no-agent"]) assert.ok(text.includes(f), f);
  assert.match(text, /Never paste a secret into chat/);
  assert.match(text, /OUTWARD: only after the person says yes/);
  assert.match(text, /ggd mcp/);
  assert.match(text, /\?` lists the keys/);
  for (const s of STEPS.filter((x) => x.outward)) assert.ok(text.includes(s.flags!.split(" ")[0]), s.id);
});

test("the plugin's setup command says to run ggd skill show", () => {
  const cmd = fs.readFileSync(path.join(import.meta.dirname, "..", "plugin", "commands", "setup.md"), "utf8");
  assert.match(cmd, /ggd skill show/);
  // Only the read-only commands are pre-approved: `ggd setup --yes …` (which can run outward steps with their flags)
  // goes through Claude Code's own permission prompt, a second yes from the person.
  const allowed = /^allowed-tools:(.*)$/m.exec(cmd)![1];
  assert.ok(!/Bash\(ggd:\*\)|Bash\(ggd setup:\*\)|Bash\(ggd setup --/.test(allowed), allowed);
  assert.match(allowed, /Bash\(ggd setup status:\*\)/);
});

// ---------- tagged devices (found live: a tailnet that tags its owner's Mac saw no person behind it) ----------

test("the policy names a person's claimed device tags, and setup says when this computer is tagged and unclaimed", async () => {
  const keyFile = path.join(tmp(), "ts.key");
  fs.writeFileSync(keyFile, "tskey-api-SECRETKEY\n", { mode: 0o600 });
  const f = fakeApi(JSON.stringify({ acls: [] }));
  const tagged = (cmd: string, a: string[]) => (cmd === "tailscale" && a[0] === "status" ? ok(JSON.stringify({ BackendState: "Running", Self: { Tags: ["tag:owner-mac"] } })) : undefined);
  const h = harness({ fetch: f.api.fetch, run: tagged });
  const opts = { people: "me@github=owner,a@github=dev", tags: "tag:glassgames", tailscaleApiKeyFile: keyFile, only: "tailscale-policy" };
  await setupCommand(undefined, args(h, opts), h.deps);
  assert.match(h.say(), /This computer is tagged tag:owner-mac/);
  assert.match(h.say(), /ggd host devices add tag:owner-mac me@github/);
  assert.match(h.say(), /\+ ssh: \{"action":"accept","src":\["me@github"\]/, "unclaimed: the login, as before");
  // Claimed, as ggd host devices add keeps it: the rules name the tag for that person, and the hint is gone.
  const dir = hostDir(h.deps.env, h.home);
  writeState(dir, { ...readState(dir), devices: { "tag:owner-mac": "me@github" } });
  const before = h.out.length;
  await setupCommand(undefined, args(h, opts), h.deps);
  const said = h.out.slice(before).join("\n");
  assert.doesNotMatch(said, /This computer is tagged/);
  assert.match(said, /\+ acls: \{"action":"accept","src":\["tag:owner-mac"\],"dst":\["tag:glassgames:22"\]\}/);
  assert.match(said, /\+ ssh: \{"action":"accept","src":\["tag:owner-mac"\],"dst":\["tag:glassgames"\],"users":\["studio"\]\}/);
  assert.match(said, /"src":\["a@github"\]/, "someone without devices is still named by login");
  assert.doesNotMatch(said, /"src":\["me@github"\]/);
  assert.ok(!f.calls.some((c) => c.method === "POST" && c.url.endsWith("/acl")), "nothing written without the flag");
});

// ---------- from installer to studio with nothing in the way (owner, 2026-12-10: "go to town") ----------

const tsStatus = (self: Record<string, unknown>, users: Record<string, { LoginName: string }> = {}) => (cmd: string, a: string[]): RunResult | undefined =>
  cmd === "tailscale" && a[0] === "status" ? ok(JSON.stringify({ BackendState: "Running", Self: self, User: users })) : undefined;
const byId = (f: Partial<Facts>) => Object.fromEntries(plan(host(f)).map((s) => [s.id, s]));

test("a solo host and a team host get the same plan: nothing about people is a setup step, tagged or not", () => {
  const base: Partial<Facts> = { answers: { repo: "/r", github: "o/n" }, repoIsGit: true, githubKnown: true, config: "ready", serviceRunning: true, hostEnabled: true, gh: "ok", claude: true, mcpAdded: true, marks: { "tailscale-policy": "done" } };
  for (const tags of [undefined, ["tag:glassgames"]]) {
    for (const people of [{ "me@github": "owner" }, { "me@github": "owner", "a@github": "dev" }] as Record<string, Role>[]) {
      const steps = byId({ ...base, ...(tags ? { tags } : {}), hostPeople: people });
      assert.equal(steps["tailscale-share"], undefined);
      assert.equal(steps["github-invites"], undefined);
      assert.equal(steps.finish.status, "needed", "nothing is left open");
    }
  }
});

test("a tagged studio waits for the policy before it signs in (found live: the sign-in was refused), unless an auth key signs it", () => {
  const base: Partial<Facts> = { answers: { repo: "/r", github: "o/n", people: { "me@github": "owner" } }, repoIsGit: true, githubKnown: true, config: "ready", serviceRunning: true, tags: ["tag:glassgames"] };
  const waiting = byId(base);
  assert.equal(waiting["tailscale-policy"].status, "needed");
  assert.match(waiting["tailscale-policy"].detail, /an owner for tag:glassgames/);
  assert.equal(waiting["host-up"].status, "blocked");
  assert.match(waiting["host-up"].detail, /refuses the studio's sign-in/);
  assert.equal(byId({ ...base, authKey: true })["host-up"].status, "needed");
  assert.equal(byId({ ...base, marks: { "tailscale-policy": "done" } })["host-up"].status, "needed");
  assert.equal(byId({ ...base, tags: [] })["host-up"].status, "needed", "an untagged studio has no tag to own");
  assert.equal(byId({ ...base, tags: [] })["tailscale-policy"].status, "skipped", "an untagged studio needs no policy, with people or without");
  const ids = plan(host(base)).map((s) => s.id);
  assert.ok(ids.indexOf("tailscale-policy") < ids.indexOf("host-up"));
});

test("the person running setup becomes the owner when this computer is signed in as them; an explicit list is theirs to choose", async () => {
  const me = tsStatus({ UserID: 42, Tags: [] }, { "42": { LoginName: "Me@GitHub" } });
  const h = harness({ run: me });
  await setupCommand(undefined, args(h, { done: "tailscale-policy", noOpen: true }), h.deps);
  assert.deepEqual(h.hostUps.map((u) => u.people), ["me@github=owner"]);
  assert.match(h.say(), /You \(me@github\) are the studio's owner/);
  assert.equal(loadConfig(h.config).hosting?.tags, undefined, "the studio's machine is untagged: a default tailnet needs no policy for it");
  const g = harness({ run: me });
  await setupCommand(undefined, args(g, { people: "a@github=dev", done: "tailscale-policy", noOpen: true }), g.deps);
  assert.deepEqual(g.hostUps.map((u) => u.people), ["a@github=dev"]);
  assert.match(g.say(), /people\s+done\s+a@github=dev \(you, me@github, aren't in it/, "said where status and agents see it");
});

test("a tagged host computer is claimed for the one owner, and a tagged studio's policy names its tag", async () => {
  const tagged = tsStatus({ UserID: 7, Tags: ["tag:Owner-Mac"] }, { "7": { LoginName: "tagged-devices" } });
  // The default studio is untagged: no policy, so the claim goes straight to ggd host up.
  const plain = harness({ run: tagged });
  await setupCommand(undefined, args(plain, { people: "me@github=owner", noOpen: true, claimDevices: true }), plain.deps);
  assert.doesNotMatch(plain.say(), /Add these yourself|"src":/);
  assert.deepEqual(plain.hostUps.map((u) => u.devices), ["tag:owner-mac=me@github"]);
  // A tagged studio (a tailnet whose policy names the tag) waits for its policy, which names the claimed tag.
  const h = harness({ run: tagged });
  await setupCommand(undefined, args(h, { people: "me@github=owner", noOpen: true, claimDevices: true, tags: "tag:glassgames" }), h.deps);
  assert.match(h.say(), /This computer \(tag:owner-mac\) counts as me@github/);
  assert.match(h.say(), /"src": \["tag:owner-mac"\]/, "the printed policy names the tag, not the login");
  assert.equal(h.hostUps.length, 0, "the studio waits for the policy");
  await setupCommand(undefined, args(h, { done: "tailscale-policy", noOpen: true }), h.deps);
  assert.deepEqual(h.hostUps.map((u) => u.devices), ["tag:owner-mac=me@github"], "ggd host up gets the claim");
  // A studio already up with its people: the claim goes through ggd host devices, so the running container gets it.
  const u = harness({ run: tagged });
  await setupCommand(undefined, args(u, { people: "me@github=owner", done: "tailscale-policy", noOpen: true, claimDevices: true }), u.deps);
  const dir = hostDir(u.deps.env, u.home);
  writeState(dir, { ...readState(dir), devices: {} });
  const st = JSON.parse(fs.readFileSync(u.deps.stateFile, "utf8"));
  delete st.answers.devices;
  fs.writeFileSync(u.deps.stateFile, JSON.stringify(st), { mode: 0o600 });
  await setupCommand(undefined, args(u, { only: "devices", claimDevices: true }), u.deps);
  assert.deepEqual(u.deviceCalls, [["add", "tag:owner-mac", "me@github"]]);
});

test("a tagged host computer needs no claim (it opens its studio directly): setup skips it and finishes; --claim-devices claims it", async () => {
  // Found live on 2026-12-13: the Mac app stopped at "say whose it is" on a tagged Mac, with nowhere to answer.
  const shared = (cmd: string, a: string[]): RunResult | undefined =>
    cmd === "tailscale" && a[0] === "status" ? ok(JSON.stringify({ BackendState: "Running", Self: { UserID: 7, Tags: ["tag:server"] }, Peer: { p1: { Tags: ["tag:server"] }, p2: { Tags: ["tag:server", "tag:x"] }, p3: { Tags: ["tag:lab"] } } })) : undefined;
  const h = harness({ run: shared });
  await setupCommand(undefined, args(h, { people: "me@github=owner", noOpen: true, noAgent: true }), h.deps);
  assert.equal(h.hostUps[0]?.devices, undefined, "nothing claimed unasked");
  assert.match(h.say(), /devices\s+skipped\s+this computer is tagged tag:server, and opens the studio directly: it needs no claim/);
  assert.match(h.say(), /Setup is complete\./);
  assert.ok(!h.say().includes("?"), "nothing asked");
  // Asked for: claimed for the owner.
  await setupCommand(undefined, args(h, { people: "me@github=owner", noOpen: true, noAgent: true, claimDevices: true }), h.deps);
  assert.deepEqual(h.deviceCalls, [["add", "tag:server", "me@github"]]);
  assert.match(h.say(), /devices\s+done\s+this computer \(tag:server\) counts as me@github/);
});

test("a tagged server nobody joins from finishes with no claim and no question, and the policy never names its tag", async () => {
  // Found live on 2026-12-12: a Linux server tagged tag:builder could finish setup only by claiming its tag for the
  // owner, and the policy lines then let every builder in.
  const shared = (cmd: string, a: string[]): RunResult | undefined =>
    cmd === "tailscale" && a[0] === "status" ? ok(JSON.stringify({ BackendState: "Running", Self: { UserID: 7, Tags: ["tag:server"] }, Peer: { p1: { Tags: ["tag:server"] } } })) : undefined;
  const h = harness({ run: shared });
  await setupCommand(undefined, args(h, { people: "me@github=owner", done: "tailscale-policy,devices", noOpen: true, noAgent: true }), h.deps);
  assert.equal(h.hostUps[0]?.devices, undefined, "nothing claimed");
  assert.doesNotMatch(h.say(), /"src":\s*\[[^\]]*tag:server/, "no policy line lets tag:server in");
  assert.doesNotMatch(h.say(), /devices\s+needed/);
  // In a terminal nothing is asked either.
  const t = harness({ run: shared, tty: true, answers: [] });
  await setupCommand(undefined, args(t, { people: "me@github=owner", done: "tailscale-policy", noOpen: true, yes: false, only: "devices" }), t.deps);
  assert.match(t.say(), /devices: skipped \(this computer is tagged tag:server, and opens the studio directly/);
});

test("a host computer that can't say whose it is (tagged): the owner is whoever approved the studio's sign-in, learned once it is up, with nothing asked", async () => {
  // The studio's machine is untagged, so it belongs to the person who approved its sign-in in their browser.
  let up = false;
  const studioTailnet = { value: "tail1.ts.net" };
  const run = (cmd: string, a: string[]): RunResult | undefined => {
    if (cmd === "tailscale" && a[0] === "status") return ok(JSON.stringify({ BackendState: "Running", Self: { UserID: 7, Tags: ["tag:owner-mac"] }, Peer: {}, CurrentTailnet: { MagicDNSSuffix: "tail1.ts.net" } }));
    if (cmd === "docker" && a[0] === "exec" && a.slice(2).join(" ") === "tailscale status --json") return up ? ok(JSON.stringify({ BackendState: "Running", Self: { UserID: 42, Tags: [] }, User: { "42": { LoginName: "Ada@Example.com" } }, CurrentTailnet: { MagicDNSSuffix: studioTailnet.value } })) : bad("not running");
    return undefined;
  };
  const h = harness({ run });
  const realUp = h.deps.host.up;
  h.deps.host.up = async (ho, io) => ((up = true), realUp(ho, io));
  await setupCommand(undefined, args(h, { noOpen: true, noAgent: true }), h.deps);
  assert.equal(h.hostUps[0]?.people, undefined, "the studio starts with nobody: its owner isn't known yet");
  assert.deepEqual(h.peopleCalls, [["add", "ada@example.com", "owner"]], "then its sign-in's owner is added");
  assert.match(h.say(), /ada@example\.com approved the studio's sign-in, so they own it\. Not them\? ggd host people remove ada@example\.com/);
  assert.match(h.say(), /people\s+done\s+ada@example\.com=owner/);
  assert.match(h.say(), /Setup is complete\./);
  // Before the studio is up, the step waits without holding anything up.
  const before = plan({ mode: "host", answers: { repo: "/g" }, repoIsGit: true, config: "ready", serviceRunning: true, marks: {}, selfTags: ["tag:owner-mac"], selfRunning: true });
  assert.equal(before.find((x) => x.id === "people")!.status, "skipped");
  assert.equal(before.find((x) => x.id === "host-up")!.status, "needed");
  // The host removes everyone on purpose: a later run (the Mac app runs one on every refresh) never adds them back.
  writeState(hostDir(h.deps.env, h.home), { ...readState(hostDir(h.deps.env, h.home)), people: {} });
  await setupCommand(undefined, args(h, { noOpen: true, noAgent: true }), h.deps);
  assert.equal(h.peopleCalls.length, 1, "not added again");
  assert.match(h.say(), /people\s+done\s+nobody yet \(chosen\)/);
  // A studio signed in to another tailnet than this computer's (its link reached someone else): nobody is made owner.
  up = false;
  studioTailnet.value = "tail9.ts.net";
  let x!: Harness;
  x = harness({ run });
  const xUp = x.deps.host.up;
  x.deps.host.up = async (ho, io) => ((up = true), xUp(ho, io));
  await setupCommand(undefined, args(x, { noOpen: true, noAgent: true }), x.deps);
  assert.deepEqual(x.peopleCalls, []);
  assert.match(x.say(), /people\s+skipped\s+the studio was signed in to another tailnet \(tail9\.ts\.net\) than this computer's/);
  studioTailnet.value = "tail1.ts.net";
  // A tagged studio belongs to no person: nobody is made its owner.
  let t!: Harness;
  t = harness({ run: (cmd, a) => (cmd === "docker" && a[0] === "exec" ? ok(JSON.stringify({ BackendState: "Running", Self: { UserID: 9, Tags: ["tag:glassgames"] }, User: { "9": { LoginName: "tagged-devices" } } })) : run(cmd, a)) });
  await setupCommand(undefined, args(t, { noOpen: true, noAgent: true }), t.deps);
  assert.deepEqual(t.peopleCalls, []);
});

test("ggd setup refuses a flag it doesn't know (an app newer than it), and knows every flag setup's guide gives", () => {
  // Found live on 2026-12-13: an older ggd ran past --new-github, so the Mac app's new repo was never made.
  assert.throws(() => checkSetupOptions(parseArgs(["--host", "--new-thing", "x"]).opt, "0.2.0"), /ggd setup doesn't know --new-thing: this is ggd 0\.2\.0/);
  const named = new Set([...FLAGS.map((f) => f.flag), ...STEPS.map((s) => s.flags ?? "")].flatMap((t) => [...t.matchAll(/--([a-z][a-z-]*)/g)].map((m) => m[1])));
  for (const f of named) assert.ok(SETUP_OPTIONS.includes(f), `--${f} is in setup's guide but ggd setup would refuse it`);
  for (const f of ["host", "no-open", "new-github", "public", "add-claude-mcp", "no-agent", "json", "yes", "only", "open-studio"]) assert.ok(SETUP_OPTIONS.includes(f), f);
});

test("the studio's own tag is never claimed, even when this computer carries it", async () => {
  const studioTagged = tsStatus({ UserID: 7, Tags: ["tag:glassgames"] });
  const h = harness({ run: studioTagged });
  await setupCommand(undefined, args(h, { people: "me@github=owner", tags: "tag:glassgames", done: "tailscale-policy", noOpen: true, claimDevices: true }), h.deps);
  assert.equal(h.hostUps[0]?.devices, undefined);
  assert.match(h.say(), /devices\s+skipped/);
});

test("people a hub.json already lists are kept: setup doesn't put the person running it in their place", async () => {
  const me = tsStatus({ UserID: 42, Tags: [] }, { "42": { LoginName: "me@github" } });
  const h = harness({ run: me });
  await setupCommand(undefined, args(h, { only: "config" }), h.deps);
  const j = JSON.parse(fs.readFileSync(h.config, "utf8"));
  fs.writeFileSync(h.config, JSON.stringify({ ...j, people: { "boss@github": "owner", "a@github": "dev" } }), { mode: 0o600 });
  await setupCommand(undefined, args(h, { done: "tailscale-policy", noOpen: true }), h.deps);
  assert.deepEqual(h.hostUps.map((u) => u.people), [undefined], "ggd host up falls back to hub.json's people");
  assert.match(h.say(), /people\s+done\s+boss@github=owner, a@github=dev \(you, me@github, aren't in it/);
});

test("Tailscale stopped here is said as stopped, not missing", () => {
  const s = byId({ answers: { repo: "/r", github: "o/n" }, selfRunning: false, selfTags: [] });
  assert.match(s.devices.detail, /isn't running on this computer/);
  assert.match(byId({ answers: {} }).devices.detail, /isn't on this computer/);
});

test("a policy with comments is written as HuJSON with every byte kept, validated first, with If-Match", async () => {
  const keyFile = path.join(tmp(), "ts.key");
  fs.writeFileSync(keyFile, "tskey-api-SECRETKEY\n", { mode: 0o600 });
  const policy = '// my policy\n{\n\t// who owns what\n\t"tagOwners": {},\n\t"acls": [\n\t\t{"action": "accept", "src": ["*"], "dst": ["*:*"]}, /* all */\n\t],\n\t"tests": [],\n}\n';
  const f = fakeApi(policy);
  const h = harness({ fetch: f.api.fetch });
  await setupCommand(undefined, args(h, { people: "a@github=dev", tags: "tag:glassgames", noOpen: true, applyTailscalePolicy: true, tailscaleApiKeyFile: keyFile, only: "tailscale-policy" }), h.deps);
  const validate = f.calls.find((c) => c.url.endsWith("/acl/validate"))!;
  const post = f.calls.find((c) => c.method === "POST" && c.url.endsWith("/acl"))!;
  assert.equal(post.headers["If-Match"], '"abc123"');
  assert.equal(post.headers["Content-Type"], "application/hujson");
  assert.equal(validate.headers["Content-Type"], "application/hujson");
  assert.equal(post.body, validate.body, "what was validated is what was written");
  for (const keep of ["// my policy", "// who owns what", "/* all */", '"dst": ["*:*"]}, /* all */\n\t],']) assert.ok(post.body!.includes(keep), keep);
  assert.match(post.body!, /GlassGames shared studio \(ggd setup, \d{4}-\d\d-\d\d\)\n\t\t\{ "action": "accept", "src": \["a@github"\], "dst": \["tag:glassgames:22"\] \},/);
  assert.match(post.body!, /"tests": \[\n\t\t\/\/ GlassGames[^\n]*\n\t\t\{ "src": "a@github", "accept": \["tag:glassgames:22"\] \},/);
  assert.ok(h.say().includes("+ acls:") && h.say().includes("The policy is updated."));
  assert.ok(!JSON.stringify([h.out, h.err]).includes("SECRETKEY"));
  // A policy setup can't merge safely is printed, never written.
  const odd = fakeApi('{\n  "acls": [],\n  "ssh": "x",\n}');
  const h2 = harness({ fetch: odd.api.fetch });
  await setupCommand(undefined, args(h2, { people: "a@github=dev", tags: "tag:glassgames", noOpen: true, applyTailscalePolicy: true, tailscaleApiKeyFile: keyFile, only: "tailscale-policy" }), h2.deps);
  assert.ok(!odd.calls.some((c) => c.method === "POST" && c.url.endsWith("/acl")));
});

// ---------- invite links ----------

const INVITE = "https://login.tailscale.com/admin/invite/abcDEF123_-xyz";

test("the plan: with an invite an unreachable studio is a step to do (accept it); without, still blocked; a co-dev host is pointed at ggd host invite", () => {
  const join = (f: Partial<Facts>) => Object.fromEntries(plan({ mode: "join", answers: { host: "glassgames", ...f.answers }, marks: {}, tailscale: "ok", hostReachable: false, ...f }).map((s) => [s.id, s]));
  const without = join({});
  assert.equal(without["host-reachable"].status, "blocked");
  const withInvite = join({ answers: { host: "glassgames", invite: INVITE } });
  assert.equal(withInvite["host-reachable"].status, "needed");
  assert.match(withInvite["host-reachable"].detail, /accept the studio's invite/);
  assert.ok(!withInvite["host-reachable"].detail.includes(INVITE), "the link isn't repeated in the plan");
  assert.equal(join({ answers: { host: "glassgames", invite: INVITE }, hostReachable: true })["host-reachable"].status, "done");
});

test("join --invite in a terminal opens the link through run, waits for Enter, and checks the studio again", async () => {
  let opened = 0;
  const asked: string[] = [];
  const h = harness({
    tty: true,
    run: (cmd, a) => (cmd === "open" ? (opened++, ok()) : cmd === "tailscale" && a[0] === "status" ? ok(opened ? TS_UP : JSON.stringify({ BackendState: "Running", Peer: {} })) : cmd === "ssh" ? ok("overview") : undefined),
  });
  h.deps.ask = async (q) => (asked.push(q), /Press Enter/.test(q) ? "" : "n");
  fs.mkdirSync(path.join(h.dir, "clone"));
  const code = await setupCommand(undefined, { join: "glassgames", invite: INVITE, repo: path.join(h.dir, "clone") }, h.deps);
  assert.equal(code, 0, h.say());
  const open = h.runs.filter((r) => r.cmd === "open");
  assert.deepEqual(open.map((r) => r.args), [[INVITE]]);
  assert.ok(asked.some((q) => /Press Enter once you have accepted it/.test(q)));
  assert.match(h.say(), /glassgames is on your tailnet now/);
  assert.ok(!h.say().includes(INVITE), "the link isn't printed when it was opened");
  assert.ok(h.runs.some((r) => r.cmd === "ssh"), "the rest of setup went on");
  // Kept in setup's answers (not a secret), so a second run still knows it.
  assert.equal(JSON.parse(fs.readFileSync(h.deps.stateFile, "utf8")).answers.invite, INVITE);
});

test("a Linux host whose services stop at logout is told to linger, at the service step and in status", async () => {
  // Found on a Linux host's first live run (2026-12-12): only ggd bridge install said it, so a host set up with
  // ggd setup lost its studio at logout.
  for (const linger of ["no", "yes"]) {
    const h = harness({ run: (cmd, a) => (cmd === "loginctl" && a[0] === "show-user" ? ok(`${linger}\n`) : undefined) });
    h.deps.platform = "linux";
    await setupCommand(undefined, args(h, { people: "a@github=dev", done: "tailscale-policy", noOpen: true, noAgent: true }), h.deps);
    await setupCommand("status", args(h, { noOpen: true }), h.deps);
    const said = h.say();
    if (linger === "no") {
      assert.ok(said.includes("loginctl enable-linger $USER"), said);
      assert.match(said, /service\s+done\s+the bridge service is running, but stops when you log out/);
    } else {
      assert.ok(!said.includes("enable-linger"), said);
      assert.match(said, /service\s+done\s+the bridge service is running\n/);
    }
    assert.ok(h.runs.some((r) => r.cmd === "loginctl" && r.args.join(" ") === `show-user ${h.deps.env.USER || h.deps.env.LOGNAME || os.userInfo().username} --property=Linger --value`));
  }
  // Not Linux: nothing asked.
  const mac = harness();
  await setupCommand(undefined, args(mac, { people: "a@github=dev", done: "tailscale-policy", noOpen: true, noAgent: true }), mac.deps);
  assert.ok(!mac.runs.some((r) => r.cmd === "loginctl"));
});

test("join --invite with no way to open it (or --no-open) prints the link once; on Linux it is xdg-open", async () => {
  const h = harness({ tty: true, run: (cmd, a) => (cmd === "xdg-open" ? bad("no display") : cmd === "tailscale" && a[0] === "status" ? ok(JSON.stringify({ BackendState: "Running", Peer: {} })) : undefined) });
  h.deps.platform = "linux";
  h.deps.ask = async () => "";
  await setupCommand(undefined, { join: "glassgames", invite: INVITE, only: "host-reachable" }, h.deps);
  assert.ok(h.runs.some((r) => r.cmd === "xdg-open" && r.args[0] === INVITE));
  assert.equal(h.out.filter((l) => l.includes(INVITE)).length, 1, h.say());
  assert.match(h.say(), /isn't visible yet/);
});

test("join --invite for an agent returns the link as data in urls, opens nothing, and says what to do", async () => {
  const h = harness({ run: (cmd, a) => (cmd === "tailscale" && a[0] === "status" ? ok(JSON.stringify({ BackendState: "Running", Peer: {} })) : undefined) });
  const code = await setupCommand(undefined, { join: "glassgames", invite: INVITE, yes: true, repo: "o/r", dir: path.join(h.dir, "r"), json: true }, h.deps);
  assert.equal(code, 1);
  const out = JSON.parse(h.out.join("\n"));
  assert.deepEqual(out.urls, [INVITE]);
  const step = out.steps.find((s: { id: string }) => s.id === "host-reachable");
  assert.equal(step.status, "needed");
  assert.match(step.detail, /accept the studio's invite/);
  assert.ok(!h.runs.some((r) => r.cmd === "open" || r.cmd === "xdg-open"), "an agent's setup opens no browser");
  assert.ok(!h.runs.some((r) => r.cmd === "ssh"));
  assert.ok(!h.err.join("\n").includes(INVITE), "the link is in the data, not also in the chatter");
  assert.match(h.err.join("\n"), /Open the invite link/);
});

test("--invite takes only Tailscale's invite page, and only when joining", async () => {
  const h = harness();
  for (const bad of ["https://evil.example/admin/invite/abcdef", "http://login.tailscale.com/admin/invite/abcdef", "https://login.tailscale.com/admin/invite/ab", "https://login.tailscale.com/admin/invite/abc?x=1", "https://login.tailscale.com.evil.example/admin/invite/abcdef", "https://login.tailscale.com/a/abcdef", `${INVITE}\n`, `${INVITE}/x`, "javascript:alert(1)", ""]) {
    await assert.rejects(setupCommand(undefined, { join: "glassgames", invite: bad, yes: true }, h.deps), /isn't a Tailscale invite link/, JSON.stringify(bad));
  }
  assert.ok(!h.runs.some((r) => r.cmd === "open"));
  await assert.rejects(setupCommand(undefined, { host: true, invite: INVITE, yes: true, repo: h.repo, config: h.config }, h.deps), /--invite is for joining/);
  assert.equal(INVITE_URL.test(INVITE), true);
});

test("the host's setup says policyDone to host up only once the policy is recorded as done, and finish says nothing about invites to send", async () => {
  const run = async (extra: Partial<SetupOptions>, hook?: (h: Harness) => void) => {
    const h = harness();
    hook?.(h);
    await setupCommand(undefined, args(h, { people: "a@github=dev", tags: "tag:glassgames", noOpen: true, addClaudeMcp: true, ...extra }), h.deps);
    return h;
  };
  const no = await run({ authKeyFile: "/nowhere/ts-authkey" }); // an auth key signs in without the policy
  assert.equal(no.hostUps[0].policyDone, undefined);
  const yes = await run({ done: "tailscale-policy" }, (h) => {
    const up = h.deps.host.up;
    h.deps.host.up = async (o, io) => {
      const r = await up(o, io);
      const dir = hostDir(h.deps.env, h.deps.home);
      writeState(dir, { ...readState(dir), invites: [{ id: "inv1", role: "dev", email: "a@example.com", github: "a-user", created: "2026-12-10T12:00:00.000Z" }] });
      return r;
    };
  });
  assert.equal(yes.hostUps[0].policyDone, true);
  assert.doesNotMatch(yes.say(), /Pending invite|--github GHUSER/, "finish says nothing about invites to send");
});

test("ggd join CODE: the code says which studio and repo; setup knocks, shows the check, and waits for the host's yes", async () => {
  const code = "K7QM2DXR9PFA3HWE";
  const token = "j".repeat(32);
  const box = sealInvite(code, { v: 1, studio: "glassgames", tailnet: "tail1234.ts.net", repo: "example-org/example-game", token, role: "dev", game: "Example Game" });
  const asked: string[] = [];
  const fetch: Fetch = async (url) => {
    asked.push(url);
    return url.endsWith(`/api/invites/${code.slice(0, 6)}`) ? { status: 200, text: async () => JSON.stringify({ box, expires: 0 }), headers: { get: () => null } } : { status: 404, text: async () => "{}", headers: { get: () => null } };
  };
  const notListed = fs.readFileSync(path.join(import.meta.dirname, "..", "src", "studio", "session.ts"), "utf8").match(/You're not on this hub's list[^"]*/)![0];
  const door = fs.readFileSync(path.join(import.meta.dirname, "..", "src", "studio", "app.ts"), "utf8").match(/The studio needs a terminal[^'"]*/)![0];
  const answers = ["waiting 7F3A", "waiting 7F3A", "approved dev"];
  const knocks: string[][] = [];
  const order: string[] = [];
  let h: Harness;
  h = harness({
    fetch,
    run: (cmd, a) => {
      if (cmd === "tailscale" && a[0] === "status") return ok(TS_UP);
      if (cmd === "gh" && a[0] === "repo") return order.push("clone"), fs.mkdirSync(path.join(h.dir, "clone"), { recursive: true }), ok();
      if (cmd === "ssh" && a.at(-2) === "join") return order.push("knock"), knocks.push(a), ok(`${answers.shift()}\n`);
      // once approved, the door lets them in (and the studio wants a terminal)
      if (cmd === "ssh") return answers.length ? bad(`${notListed}\n`, { code: 1 }) : bad(`${door}\n`, { code: 2 });
      return undefined;
    },
  });
  h.deps.sleep = async () => undefined;
  assert.equal(await setupCommand(undefined, { code: "k7qm-2dxr-9pfa-3hwe", yes: true, dir: path.join(h.dir, "clone") }, h.deps), 0, h.say());
  assert.deepEqual(asked, ["https://glassgames.dev/api/invites/K7QM2D"], "only the id goes to glassgames.dev");
  assert.match(h.say(), /Invite code accepted: joining Example Game at glassgames, as dev once your host approves you/);
  assert.match(h.say(), /Asked your host to let you in\. If they ask, your check is 7F3A\./);
  assert.match(h.say(), /Your host let you in, as dev/);
  assert.equal(knocks.length, 3);
  assert.equal(knocks[0].at(-1), token);
  assert.equal(order[0], "knock", "the host is asked before anything else comes through");
  assert.equal(knocks[0].at(-3), "studio@glassgames.tail1234.ts.net", "the full name the code gave, not a short one");
  assert.ok(h.runs.some((r) => r.cmd === "gh" && r.args.includes("example-org/example-game")), "the code's repo is cloned");
  // a code nobody has, or that isn't one
  await assert.rejects(setupCommand(undefined, { code: "K7QM-2DXR-9PFA-3HWF".replace("K7QM", "ZZZZ"), yes: true }, h.deps), /isn't known/);
  await assert.rejects(setupCommand(undefined, { code: "not a code", yes: true }, h.deps), /isn't an invite code/);
  await assert.rejects(setupCommand(undefined, { code: code, host: true }, h.deps), /for joining a studio/);
});

test("an invite code is opened once per computer: later runs, status included, don't fetch it again (glassgames.dev forgets a box after 20 fetches)", async () => {
  const code = "K7QM2DXR9PFA3HWE";
  const box = sealInvite(code, { v: 1, studio: "glassgames", tailnet: "tail1234.ts.net", repo: "example-org/example-game", token: "m".repeat(32), role: "dev" });
  const asked: string[] = [];
  const fetch: Fetch = async (url) => (asked.push(url), { status: 200, text: async () => JSON.stringify({ box, expires: 0 }), headers: { get: () => null } });
  const h = harness({ fetch, run: (cmd, a) => (cmd === "tailscale" && a[0] === "status" ? ok(TS_UP) : cmd === "ssh" ? ok("waiting 7F3A\n") : undefined) });
  h.deps.sleep = async () => undefined;
  const dir = path.join(h.dir, "clone");
  await setupCommand(undefined, { code, yes: true, noWait: true, dir }, h.deps);
  assert.equal(asked.length, 1, h.say());
  await setupCommand("status", { code, json: true, dir }, h.deps);
  await setupCommand(undefined, { code, yes: true, noWait: true, dir }, h.deps);
  assert.equal(asked.length, 1, "the saved invite is used, not a second fetch");
  // the knock still carries the code's token
  assert.ok(h.runs.filter((r) => r.cmd === "ssh" && r.args.at(-2) === "join").every((r) => r.args.at(-1) === "m".repeat(32)));
  // another code is opened afresh
  const other = "Z7QM2DXR9PFA3HWE";
  await assert.rejects(setupCommand(undefined, { code: other, yes: true, noWait: true }, h.deps), /doesn't open this invite/);
  assert.equal(asked.length, 2);
});

test("review: a host computer switching to a code keeps the code's token, and a second code takes nothing from the first", async () => {
  const boxes: Record<string, string> = {
    K7QM2D: sealInvite("K7QM2DXR9PFA3HWE", { v: 1, studio: "studioa", repo: "example-org/example-game", share: "https://login.tailscale.com/admin/invite/AaAa1111", token: "a".repeat(32), role: "dev" }),
    Z7QM2D: sealInvite("Z7QM2DXR9PFA3HWE", { v: 1, studio: "studiob", token: "b".repeat(32), role: "dev" }),
  };
  const fetch: Fetch = async (url) => {
    const box = boxes[url.slice(-6)];
    return box ? { status: 200, text: async () => JSON.stringify({ box, expires: 0 }), headers: { get: () => null } } : { status: 404, text: async () => "{}", headers: { get: () => null } };
  };
  const h = harness({ fetch, run: (cmd, a) => (cmd === "tailscale" && a[0] === "status" ? ok(TS_UP) : cmd === "ssh" ? ok("waiting 7F3A\n") : undefined) });
  h.deps.sleep = async () => undefined;
  fs.mkdirSync(path.dirname(h.deps.stateFile), { recursive: true });
  fs.writeFileSync(h.deps.stateFile, JSON.stringify({ mode: "host", answers: { github: "o/r" }, marks: {} }));
  await setupCommand(undefined, { code: "K7QM2DXR9PFA3HWE", yes: true, noWait: true }, h.deps);
  assert.equal(JSON.parse(fs.readFileSync(h.deps.stateFile, "utf8")).answers.joinToken, "a".repeat(32), `the switch to join kept the code's token: ${h.say()}`);
  await setupCommand(undefined, { code: "Z7QM2DXR9PFA3HWE", yes: true, noWait: true }, h.deps);
  const saved = JSON.parse(fs.readFileSync(h.deps.stateFile, "utf8"));
  assert.equal(saved.answers.host, "studiob");
  assert.equal(saved.answers.cloneRepo, undefined, "the first code's repo isn't cloned for the second studio");
  assert.equal(saved.answers.invite, undefined, "nor its share link kept");
  assert.equal(saved.answers.joinToken, "b".repeat(32));
});

test("a code with no repo starts a local workspace, and terminal setup takes the code when asked where to join", async () => {
  const code = "K7QM2DXR9PFA3HWE";
  const box = sealInvite(code, { v: 1, studio: "glassgames", token: "n".repeat(32), role: "viewer" });
  const fetch: Fetch = async () => ({ status: 200, text: async () => JSON.stringify({ box, expires: 0 }), headers: { get: () => null } });
  const h = harness({ tty: true, answers: ["join", "k7qm 2dxr 9pfa 3hwe"], fetch, run: (cmd, a) => (cmd === "tailscale" && a[0] === "status" ? ok(TS_UP) : cmd === "ssh" ? ok("waiting 7F3A\n") : undefined) });
  h.deps.sleep = async () => undefined;
  await setupCommand(undefined, { noWait: true, noOpen: true }, h.deps);
  assert.match(h.say(), /Invite code accepted: joining the studio at glassgames, as viewer/);
  assert.match(h.say(), /your check is 7F3A/);
  assert.ok(h.runs.some((r) => r.cmd === "ssh" && r.args.at(-1) === "n".repeat(32)), "it knocked with the code's token");
});

test("a game the studio shares waits for the host's yes before it is cloned through the door", async () => {
  const code = "K7QM2DXR9PFA3HWE";
  const token = "k".repeat(32);
  const box = sealInvite(code, { v: 1, studio: "glassgames", tailnet: "tail1234.ts.net", repo: "studio:star-fall", token, role: "dev" });
  const fetch: Fetch = async () => ({ status: 200, text: async () => JSON.stringify({ box, expires: 0 }), headers: { get: () => null } });
  const order: string[] = [];
  let approved = false;
  let h: Harness;
  h = harness({
    fetch,
    run: (cmd, a) => {
      if (cmd === "tailscale" && a[0] === "status") return ok(TS_UP);
      if (cmd === "ssh" && a.at(-2) === "join") return order.push("knock"), (approved = true), ok("approved dev\n");
      if (cmd === "git" && a.includes("clone")) {
        order.push(approved ? "clone after yes" : "clone before yes");
        return ok();
      }
      return undefined;
    },
  });
  h.deps.sleep = async () => undefined;
  await setupCommand(undefined, { code, yes: true }, h.deps);
  assert.equal(order[0], "knock", h.say());
  assert.ok(!order.includes("clone before yes"), order.join(","));
});

// ---------- fetching what the computer lacks ----------

function lacking(platform: NodeJS.Platform, o: { tty?: boolean; answers?: string[]; gone: string[] }) {
  const h = harness({ tty: o.tty, answers: o.answers, run: (cmd, args) => (o.gone.includes(cmd) ? bad("gone", { missing: true }) : cmd === "/usr/bin/xcode-select" && o.gone.includes("xcode-select") ? bad("no tools") : cmd === "tailscale" && args[0] === "version" && o.gone.includes("tailscale") ? bad("gone", { missing: true }) : undefined) });
  h.deps.platform = platform;
  const installs: string[] = [];
  h.deps.deps = { arch: "arm64", exists: () => false, out: (l) => void h.out.push(l), ensure: async (n) => (installs.push(`ensure:${n}`), { path: `/t/${n}`, dir: "/t", version: "1" }), run: h.deps.run, fetchVendor: async (url) => (installs.push(`fetch:${url}`), Buffer.from("#!/bin/sh\n")), scratch: () => fs.mkdtempSync(path.join(os.tmpdir(), "ggd-sc-")) };
  return { h, installs };
}

test("setup fetches a missing gh for a GitHub game only with --install-missing (never --yes alone), and says how when it isn't told yes", async () => {
  const withYes = lacking("darwin", { gone: ["gh"] });
  await setupCommand(undefined, { host: true, yes: true, installMissing: true, github: "o/r", repo: withYes.h.repo, config: withYes.h.config, noOpen: true, json: true, noAgent: true }, withYes.h.deps);
  assert.ok(withYes.installs.includes("ensure:gh"), "--install-missing: the pinned gh is fetched");
  const onlyYes = lacking("darwin", { gone: ["gh"] });
  await setupCommand(undefined, { host: true, yes: true, github: "o/r", repo: onlyYes.h.repo, config: onlyYes.h.config, noOpen: true, json: true, noAgent: true }, onlyYes.h.deps);
  assert.deepEqual(onlyYes.installs, [], "--yes alone installs nothing");
  const noYes = lacking("darwin", { gone: ["gh"] });
  await setupCommand(undefined, { host: true, yes: false, github: "o/r", repo: noYes.h.repo, config: noYes.h.config, noOpen: true, json: true, noAgent: true }, noYes.h.deps);
  assert.deepEqual(noYes.installs, [], "no yes, no terminal: nothing is fetched");
  assert.match(noYes.h.say(), /GitHub CLI isn't installed\. ggd setup --install-missing installs it once the person says yes \(or ggd deps install gh\)/);
  const local = lacking("darwin", { gone: ["gh"] });
  await setupCommand(undefined, { host: true, yes: true, newWorkspace: true, name: "g", config: local.h.config, noOpen: true, json: true, noAgent: true }, local.h.deps);
  assert.deepEqual(local.installs, [], "a local game doesn't need gh, so nothing is fetched");
});

test("in a terminal setup asks before it installs, naming what will run; a no installs nothing", async () => {
  const no = lacking("darwin", { tty: true, gone: ["gh"], answers: ["n", ...Array(20).fill("")] });
  await setupCommand(undefined, { host: true, github: "o/r", repo: no.h.repo, config: no.h.config, noOpen: true, noAgent: true }, no.h.deps).catch(() => undefined);
  assert.ok(no.h.out.some((l) => /GitHub CLI isn't installed\. Download the GitHub CLI \(MIT\).*Go ahead\? \[Y\/n\]/.test(l)), "the question names what will happen");
  assert.deepEqual(no.installs, []);
});

test("a Mac without developer tools has Apple's dialog started with --install-missing, and Tailscale's signed package fetched from its own host", async () => {
  const { h, installs } = lacking("darwin", { gone: ["xcode-select", "tailscale"] });
  const calls: string[] = [];
  const inner = h.deps.run;
  h.deps.run = async (cmd, args, o) => {
    calls.push(`${cmd} ${args.join(" ")}`);
    return cmd === "/usr/bin/xcode-select" && args[0] === "--install" ? ok() : cmd === "/usr/sbin/pkgutil" ? ok("Package \"x\":\n   Status: signed by a developer certificate issued by Apple for distribution\n   Notarization: trusted by the Apple notary service\n   Certificate Chain:\n    1. Developer ID Installer: Tailscale Inc. (W5364U7YZB)\n") : cmd === "/usr/bin/open" ? ok() : inner(cmd, args, o);
  };
  h.deps.deps = { ...h.deps.deps, run: h.deps.run };
  await setupCommand(undefined, { join: "studio", yes: true, installMissing: true, noAgent: true, noOpen: true, json: true, newWorkspace: true, name: "g" }, h.deps);
  assert.ok(calls.includes("/usr/bin/xcode-select --install"));
  assert.ok(installs.includes("fetch:https://pkgs.tailscale.com/stable/Tailscale-latest-macos.pkg"));
  assert.ok(calls.some((c) => c.startsWith("/usr/bin/open ")));
});

test("Docker Engine on Linux is offered to a host, and an administrator step is refused with no terminal even with --yes", async () => {
  const { h, installs } = lacking("linux", { tty: false, gone: ["docker"] });
  await setupCommand(undefined, { host: true, yes: true, installMissing: true, newWorkspace: true, name: "g", config: h.config, noOpen: true, json: true, noAgent: true }, h.deps);
  assert.deepEqual(installs, [], "nothing was fetched: sudo needs a terminal");
  assert.match(h.say(), /needs administrator rights/);
});
