// What GlassGames needs on a computer, and how each program gets there without the person hunting for it.
//
//   ggd deps [--json]                      what is here and what isn't
//   ggd deps install ID [--yes] [--json]   put one in place (ID: gh git tailscale docker claude codex gemini opencode hermes antigravity)
//   ggd deps path ID                       where it is, or nothing
//
// There are four ways in, from least to most to ask of the person:
//   tool    A pinned release downloaded into GlassGames' own folder and checked against its SHA-256 (src/tools.ts): the GitHub
//           CLI, Codex, the Node that runs Gemini CLI. No prompt of any kind.
//   script  The vendor's own installer script, over https from the vendor's own domain, saved to a private file first (never
//           piped to a shell) and run from there. A script that needs administrator rights is shown as the exact `sudo ...`
//           command first and runs only in a terminal, where sudo asks for the password itself.
//   pkg     The vendor's signed package (Tailscale on a Mac): its signature and notarization are checked, then Apple's
//           Installer opens it, and Apple's own prompts are the person's.
//   os      The operating system's own installer (Apple's Command Line Tools dialog): started for them.
//
// Nothing here runs by itself: every install takes `consent` (a click in an app, `--yes`, or a yes in a terminal), and an agent
// must get that from the person first. Windows' Tailscale installer (kind msi) runs as administrator through src/engine_win.ts
// runElevatedMsi, the same reviewed path the WSL install uses: one UAC prompt, for joiners as well as hosts.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { realSetupRun, type SetupRun } from "./setup_run.ts";
import { runElevatedMsi, type ElevatedOutcome } from "./engine_win.ts";
import { ensureTool, forgetTool, installed, toolPath, toolsRoot, TOOLS, type EnsureOptions, type InstalledTool } from "./tools.ts";

export const DEP_IDS = ["gh", "git", "tailscale", "docker", "claude", "codex", "gemini", "opencode", "hermes", "antigravity"] as const;
export type DepId = (typeof DEP_IDS)[number];

/** Pinned: Gemini CLI as published on npm; the Node that runs it is a pinned tool (src/tools.ts). */
export const GEMINI_VERSION = "0.73.0";
/** Hermes: its installer script and the code it installs, both at this commit of its repository; the script's own SHA-256 is checked before it runs. */
export const HERMES_COMMIT = "0753ee435397a8420c23d17d1c3a572d4e2b3e66";
export const HERMES_SCRIPT_SHA256 = "834210f073bf44b46d7831cb909287a5582de9dcad322c76e8fd7a70339faa39";

/** What it takes to install one thing here: shown to the person before anything runs. */
export type Plan =
  | { kind: "tool"; tools: string[]; summary: string }
  | { kind: "os"; command: string[]; summary: string }
  | { kind: "pkg"; url: string; hosts: string[]; signer: string; teamId: string; summary: string }
  | { kind: "msi"; tool: string; summary: string }
  | { kind: "script"; url: string; hosts: string[]; interpreter: "sh" | "bash"; args: string[]; sudo: boolean; after?: string[]; sha256?: string; summary: string }
  | { kind: "sudo"; command: string[]; summary: string }
  | { kind: "npm"; pkg: string; version: string; summary: string }
  | { kind: "manual"; url: string; summary: string }
  | { kind: "none"; summary: string };

export interface Dep {
  id: DepId;
  name: string;
  /** What it is for, in the person's words. */
  does: string;
  /** The program's name on a PATH. */
  bin: string;
  /** The plan for this computer. */
  plan(t: { platform: NodeJS.Platform; arch: string; exists?: (f: string) => boolean }): Plan;
}

const VENDOR = (url: string): { url: string; hosts: string[] } => ({ url, hosts: [new URL(url).hostname] });

const linuxInstaller = (exists: (f: string) => boolean, pkg: string): string[] | undefined => {
  for (const [bin, args] of [["apt-get", ["install", "-y"]], ["dnf", ["install", "-y"]], ["pacman", ["-S", "--noconfirm"]], ["zypper", ["install", "-y"]]] as [string, string[]][]) {
    for (const dir of ["/usr/bin", "/bin", "/usr/sbin"]) if (exists(`${dir}/${bin}`)) return [`${dir}/${bin}`, ...args, pkg];
  }
  return undefined;
};

export const DEPS: Record<DepId, Dep> = {
  gh: {
    id: "gh", name: "GitHub CLI", does: "picks your game from your GitHub repos, and makes and invites to repos", bin: "gh",
    plan: () => ({ kind: "tool", tools: ["gh"], summary: "download the GitHub CLI (MIT) into GlassGames' tools folder, checked against a pinned SHA-256" }),
  },
  git: {
    id: "git", name: "Git", does: "reads and clones the game's repo", bin: "git",
    plan: (t) => {
      if (t.platform === "darwin") return { kind: "os", command: ["/usr/bin/xcode-select", "--install"], summary: "open Apple's Command Line Tools installer (Apple's own dialog: click Install)" };
      if (t.platform === "linux") {
        const c = linuxInstaller(t.exists ?? fs.existsSync, "git");
        return c ? { kind: "sudo", command: ["/usr/bin/sudo", ...c], summary: "install git with your distribution's package manager (needs your password)" } : { kind: "manual", url: "https://git-scm.com/downloads/linux", summary: "install git with your distribution's package manager" };
      }
      return { kind: "none", summary: "the Windows installer carries git" };
    },
  },
  tailscale: {
    id: "tailscale", name: "Tailscale", does: "your team's private network", bin: "tailscale",
    plan: (t) => {
      if (t.platform === "darwin") return { kind: "pkg", ...VENDOR("https://pkgs.tailscale.com/stable/Tailscale-latest-macos.pkg"), signer: "Tailscale Inc.", teamId: "W5364U7YZB", summary: "download Tailscale's signed installer package and open it with Apple's Installer (it asks for your password, then macOS asks you to approve Tailscale's network extension)" };
      if (t.platform === "linux") return { kind: "script", ...VENDOR("https://tailscale.com/install.sh"), interpreter: "sh", args: [], sudo: true, summary: "run Tailscale's own install script as administrator (it adds Tailscale's package source and installs it)" };
      // Windows: the vendor's signed MSI, pinned and checked, run through the WSL install's reviewed elevation path.
      return { kind: "msi", tool: "tailscale", summary: "download Tailscale's signed installer (checked against the SHA-256 Tailscale publishes) and run it once as administrator: Windows asks you once, and you choose Yes" };
    },
  },
  docker: {
    id: "docker", name: "Docker Engine", does: "runs the shared studio (hosts only)", bin: "docker",
    plan: (t) => {
      if (t.platform === "linux") return { kind: "script", ...VENDOR("https://get.docker.com"), interpreter: "sh", args: [], sudo: true, after: ["sudo", "usermod", "-aG", "docker", "$USER"], summary: "run Docker's own install script as administrator, then add you to the docker group (log out and in once after)" };
      if (t.platform === "darwin") return { kind: "none", summary: "on a Mac the studio's engine is Colima, which ggd host up fetches itself" };
      return { kind: "none", summary: "on Windows the studio's engine (WSL and Podman) comes with hosting" };
    },
  },
  claude: {
    id: "claude", name: "Claude Code", does: "the agent beside the studio", bin: "claude",
    plan: (t) => (t.platform === "win32" ? { kind: "manual", url: "https://claude.com/product/claude-code", summary: "install Claude Code from its page" } : { kind: "script", ...VENDOR("https://claude.ai/install.sh"), interpreter: "bash", args: [], sudo: false, summary: "run Claude Code's own native installer (no Node needed; it installs into your home folder)" }),
  },
  codex: {
    id: "codex", name: "Codex", does: "OpenAI's coding agent", bin: "codex",
    plan: () => ({ kind: "tool", tools: ["codex"], summary: "download Codex (Apache-2.0) into GlassGames' tools folder, checked against a pinned SHA-256" }),
  },
  gemini: {
    id: "gemini", name: "Gemini CLI", does: "Google's coding agent", bin: "gemini",
    plan: () => ({ kind: "npm", pkg: "@google/gemini-cli", version: GEMINI_VERSION, summary: `download a pinned Node into GlassGames' tools folder, then npm-install Gemini CLI ${GEMINI_VERSION} into a folder GlassGames owns (nothing global)` }),
  },
  opencode: {
    id: "opencode", name: "OpenCode", does: "an open-source coding agent", bin: "opencode",
    plan: (t) => (t.platform === "win32" ? { kind: "manual", url: "https://opencode.ai/docs/", summary: "install OpenCode from its page" } : { kind: "script", ...VENDOR("https://opencode.ai/install"), interpreter: "bash", args: ["--no-modify-path"], sudo: false, summary: "run OpenCode's own installer (it installs into ~/.opencode)" }),
  },
  hermes: {
    id: "hermes", name: "Hermes", does: "Nous Research's agent", bin: "hermes",
    plan: (t) => (t.platform === "win32" ? { kind: "manual", url: "https://github.com/NousResearch/hermes-agent", summary: "install Hermes from its page" } : { kind: "script", ...VENDOR(`https://raw.githubusercontent.com/NousResearch/hermes-agent/${HERMES_COMMIT}/scripts/install.sh`), interpreter: "bash", args: ["--non-interactive", "--commit", HERMES_COMMIT], sudo: false, sha256: HERMES_SCRIPT_SHA256, summary: `run Hermes' own install script (pinned: its repository at commit ${HERMES_COMMIT.slice(0, 12)}, the script checked against a SHA-256, installing that same commit; it fetches its own Python)` }),
  },
  antigravity: {
    id: "antigravity", name: "Antigravity", does: "Google's agent-first editor", bin: "agy",
    plan: () => ({ kind: "manual", url: "https://antigravity.google/download", summary: "Antigravity is an app you download: open its page" }),
  },
};

export interface DepsEnv {
  platform: NodeJS.Platform;
  arch: string;
  home: string;
  env: NodeJS.ProcessEnv;
  run: SetupRun;
  out: (line: string) => void;
  tty: boolean;
  /** Fetch a vendor's file over https: only from `hosts`, redirects included. */
  fetchVendor: (url: string, hosts: string[]) => Promise<Buffer>;
  ensure: (name: string, o?: EnsureOptions) => Promise<InstalledTool>;
  exists: (f: string) => boolean;
  /** One answer from the person at their terminal (for the confirmations before a script runs as administrator); absent when there is no terminal. */
  ask?: (question: string) => Promise<string>;
  /** Run a verified MSI as administrator (tests replace it). */
  elevate?: typeof runElevatedMsi;
  /** A private scratch folder (mode 700). */
  scratch: () => string;
  toolsRoot?: string;
}

/** The https-only, allowlisted fetch: every hop (the first URL and each redirect) must be https on one of the hosts. */
export async function fetchVendor(url: string, hosts: string[], f: typeof fetch = fetch, maxBytes = 200 << 20): Promise<Buffer> {
  let cur = url;
  for (let hop = 0; hop < 6; hop++) {
    const u = new URL(cur);
    if (u.protocol !== "https:" || !hosts.includes(u.hostname)) throw new Error(`${cur} is not an https address on ${hosts.join(", ")}: refused`);
    const r = await f(cur, { redirect: "manual", signal: AbortSignal.timeout(10 * 60_000) });
    if (r.status >= 300 && r.status < 400) {
      const loc = r.headers.get("location");
      if (!loc) throw new Error(`${cur} redirected nowhere`);
      cur = new URL(loc, cur).toString();
      continue;
    }
    if (!r.ok) throw new Error(`${cur}: HTTP ${r.status}`);
    const declared = Number(r.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > maxBytes) throw new Error(`${cur} says it is ${declared} bytes, more than expected: refused`);
    // Read as it arrives and stop at the cap: a body that never ends (or lies about its length) never fills memory.
    const parts: Buffer[] = [];
    let got = 0;
    for await (const chunk of r.body as unknown as AsyncIterable<Uint8Array>) {
      got += chunk.byteLength;
      if (got > maxBytes) throw new Error(`${cur} is larger than expected (over ${maxBytes} bytes): refused`);
      parts.push(Buffer.from(chunk));
    }
    const b = Buffer.concat(parts);
    return b;
  }
  throw new Error(`${url} redirected too many times`);
}

export const realDepsEnv = (out: (l: string) => void = console.log): DepsEnv => ({
  platform: process.platform, arch: process.arch, home: os.homedir(), env: process.env, run: realSetupRun, out,
  tty: process.stdin.isTTY === true && process.stdout.isTTY === true,
  ask: async (q) => {
    const rl = (await import("node:readline/promises")).createInterface({ input: process.stdin, output: process.stdout });
    try {
      return await rl.question(q);
    } finally {
      rl.close();
    }
  },
  fetchVendor: (u, h) => fetchVendor(u, h), ensure: ensureTool, exists: fs.existsSync,
  scratch: () => fs.mkdtempSync(path.join(os.tmpdir(), "ggd-vendor-")),
});

// ---------- finding what is already here ----------

/** Folders the vendors' installers use and a terminal's PATH may not have yet. */
export const extraDirs = (home: string): string[] => [path.join(home, ".local", "bin"), path.join(home, ".opencode", "bin"), path.join(home, ".claude", "local"), path.join(home, ".hermes", "bin")];

/** Where Gemini CLI lives once installed: a folder of GlassGames' own. */
export const geminiPrefix = (env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string => path.join(path.dirname(toolsRoot(env, home)), "agents", "gemini");

/** The program, as a person's terminal or our own folders would find it: an absolute path, or undefined. */
export function find(id: DepId, e: Pick<DepsEnv, "platform" | "arch" | "home" | "env" | "exists">): string | undefined {
  const dep = DEPS[id];
  const root = toolsRoot(e.env, e.home);
  const target = { platform: e.platform, arch: e.arch };
  const exe = e.platform === "win32" ? `${dep.bin}.exe` : dep.bin;
  if (id === "gh" && e.env.GH_BIN && e.exists(e.env.GH_BIN)) return e.env.GH_BIN;
  if (id === "codex") {
    const t = safe(() => toolPath("codex", { root, target, exists: e.exists }));
    if (t) return t;
  }
  if (id === "gemini") {
    const g = path.join(geminiPrefix(e.env, e.home), "node_modules", ".bin", "gemini");
    if (e.exists(g)) return g;
  }
  const dirs = (e.env.PATH ?? "").split(e.platform === "win32" ? ";" : ":").filter((d) => d && path.isAbsolute(d));
  if (id === "tailscale" && e.platform === "win32") {
    const tsw = path.win32.join(e.env.ProgramFiles || "C:\\Program Files", "Tailscale", "tailscale.exe");
    if (e.exists(tsw)) return tsw;
  }
  for (const d of [...dirs, ...(e.platform === "win32" ? [] : extraDirs(e.home)), ...(id === "tailscale" && e.platform === "darwin" ? ["/Applications/Tailscale.app/Contents/MacOS"] : [])]) {
    const p = path.join(d, id === "tailscale" && d.endsWith("MacOS") ? "Tailscale" : exe);
    if (e.exists(p)) return p;
  }
  if (id === "gh") {
    const t = safe(() => toolPath("gh", { root, target, exists: e.exists }));
    if (t) return t;
  }
  return undefined;
}

const safe = <T>(f: () => T): T | undefined => {
  try {
    return f();
  } catch {
    return undefined;
  }
};

/** The directories a launched agent needs on its PATH to find what it was installed with (Gemini's Node). */
export function agentPathDirs(id: DepId, e: Pick<DepsEnv, "platform" | "arch" | "home" | "env" | "exists">): string[] {
  if (id !== "gemini") return [];
  const root = toolsRoot(e.env, e.home);
  const node = safe(() => installed("node", { root, target: { platform: e.platform, arch: e.arch }, exists: e.exists }));
  return node ? [path.dirname(node.path)] : [];
}

export interface Status {
  id: DepId;
  name: string;
  does: string;
  found: boolean;
  path?: string;
  /** What installing would do on this computer. */
  how: string;
  kind: Plan["kind"];
}

export function status(e: Pick<DepsEnv, "platform" | "arch" | "home" | "env" | "exists">): Status[] {
  return DEP_IDS.map((id) => {
    const p = find(id, e);
    const plan = DEPS[id].plan({ platform: e.platform, arch: e.arch, exists: e.exists });
    return { id, name: DEPS[id].name, does: DEPS[id].does, found: p !== undefined, ...(p ? { path: p } : {}), how: plan.summary, kind: plan.kind };
  });
}

// ---------- installing ----------

export interface InstallResult {
  id: DepId;
  ok: boolean;
  /** Where it is now, when it is in place. */
  path?: string;
  /** What the person should know or do next. */
  message: string;
  /** The install started but finishes in the person's hands (an OS dialog, a vendor page). */
  pending?: boolean;
}

export interface InstallOptions {
  /** The person said yes: a click, `--yes`, or a yes in a terminal. Nothing installs without it. */
  consent: boolean;
}

const sha = (b: Buffer): string => crypto.createHash("sha256").update(b).digest("hex");
const quoteArg = (s: string): string => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);
export const show = (argv: string[]): string => argv.map(quoteArg).join(" ");

export async function installDep(id: DepId, e: DepsEnv, o: InstallOptions): Promise<InstallResult> {
  const dep = DEPS[id];
  const done = (r: Omit<InstallResult, "id">): InstallResult => ({ id, ...r });
  const here = find(id, e);
  if (here) return done({ ok: true, path: here, message: `${dep.name} is already here (${here}).` });
  const plan = dep.plan({ platform: e.platform, arch: e.arch, exists: e.exists });
  const say = e.out;
  if (plan.kind === "none") return done({ ok: true, message: plan.summary });
  if (plan.kind === "manual") return done({ ok: false, pending: true, message: `${plan.summary}: ${plan.url}` });
  say(`${dep.name}: ${plan.summary}.`);
  if (!o.consent) return done({ ok: false, message: `Not installed: installing ${dep.name} needs a yes (ggd deps install ${id} --yes, or the button in the app).` });
  const target = { platform: e.platform, arch: e.arch };
  const root = e.toolsRoot ?? toolsRoot(e.env, e.home);
  try {
    if (plan.kind === "tool") {
      let last: InstalledTool | undefined;
      for (const t of plan.tools) last = await e.ensure(t, { root, target, out: say });
      return done({ ok: true, path: find(id, e) ?? last?.path, message: `${dep.name} is in place.` });
    }
    if (plan.kind === "os") {
      const r = await e.run(plan.command[0], plan.command.slice(1), { timeoutMs: 30_000 });
      const out = `${r.out}${r.err}`;
      // xcode-select says so when the tools are already there or its dialog is already open; both are fine.
      if (!r.ok && !/already installed|already in progress|install requested/i.test(out)) return done({ ok: false, message: `Couldn't start Apple's installer: ${firstLine(out) || "failed"}` });
      return done({ ok: false, pending: true, message: "Apple's dialog is open: click Install there. This continues once it finishes." });
    }
    if (plan.kind === "pkg") return await installPkg(dep, plan, e);
    if (plan.kind === "msi") return await installMsi(dep, plan, e, root, target);
    if (plan.kind === "script") return await installScript(dep, plan, e);
    if (plan.kind === "sudo") return await installSudo(dep, plan.command, e);
    if (plan.kind === "npm") return await installNpm(dep, plan, e, root);
  } catch (err) {
    return done({ ok: false, message: `${dep.name} wasn't installed: ${(err as Error).message}` });
  }
  return done({ ok: false, message: "nothing to do" });
}

const firstLine = (s: string): string => s.trim().split(/\r?\n/)[0]?.slice(0, 200) ?? "";

/**
 * What `pkgutil --check-signature` must say, read line by line: the status line (signed by a developer certificate issued by
 * Apple), notarization, and the FIRST certificate of the chain (the leaf) being the vendor's Developer ID Installer. Anything
 * on a line of its own, never a substring of a longer line: a certificate whose name merely contains the vendor's is refused.
 */
export function pkgSignatureOk(text: string, signer: string, teamId: string): boolean {
  const lines = text.replace(/\r/g, "").split("\n");
  const chain = lines.findIndex((l) => l.trim() === "Certificate Chain:");
  if (chain < 0) return false;
  const head = lines.slice(0, chain).map((l) => l.trim());
  if (!head.some((l) => /^Status: signed by a developer certificate issued by Apple( for distribution)?$/.test(l))) return false;
  if (!head.includes("Notarization: trusted by the Apple notary service")) return false;
  const leaf = lines.slice(chain + 1).find((l) => /^\s*\d+\.\s/.test(l));
  return leaf !== undefined && /^\s*1\.\s+/.test(leaf) && leaf.replace(/^\s*1\.\s+/, "").trimEnd() === `Developer ID Installer: ${signer} (${teamId})`;
}

/**
 * A folder only this user can use: made 0700 if new, and refused when it is a link, belongs to someone else, or lets anyone else in.
 * (A planted link or a shared folder could swap the installer between the check and its opening.)
 */
function privateFolder(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(dir);
  const uid = process.getuid?.();
  if (!st.isDirectory() || st.isSymbolicLink() || (uid !== undefined && st.uid !== uid) || (st.mode & 0o777) !== 0o700) {
    throw new Error(`${dir} isn't a folder only you can use (owned by you, mode 700, not a link): remove it and run this again`);
  }
}

/** Tailscale's package on a Mac: fetched over https from its own domain, its Developer ID signature and notarization checked, then opened. */
async function installPkg(dep: Dep, plan: Extract<Plan, { kind: "pkg" }>, e: DepsEnv): Promise<InstallResult> {
  if (e.platform !== "darwin") return { id: dep.id, ok: false, message: "a package install is only for a Mac" };
  const bytes = await e.fetchVendor(plan.url, plan.hosts);
  const dir = path.join(e.home, ".glassgames", "downloads");
  privateFolder(path.join(e.home, ".glassgames"));
  privateFolder(dir);
  const file = path.join(dir, `${dep.id}-${sha(bytes).slice(0, 12)}.pkg`);
  // Never write through whatever is already there (a planted link): remove it, then create it new, read-only.
  fs.rmSync(file, { force: true });
  fs.writeFileSync(file, bytes, { flag: "wx", mode: 0o400 });
  fs.chmodSync(file, 0o400);
  const verify = async (): Promise<boolean> => {
    const sig = await e.run("/usr/sbin/pkgutil", ["--check-signature", file], { timeoutMs: 60_000 });
    return sig.ok && pkgSignatureOk(`${sig.out}${sig.err}`, plan.signer, plan.teamId);
  };
  if (!(await verify())) {
    fs.rmSync(file, { force: true });
    return { id: dep.id, ok: false, message: `${dep.name}'s package isn't signed and notarized by its vendor (${plan.signer}, team ${plan.teamId}): not opened` };
  }
  e.out(`Checked: signed by ${dep.name}'s Developer ID (${plan.teamId}) and notarized by Apple (sha256 ${sha(bytes)}).`);
  // Again, immediately before it is opened: the file is read-only in a folder only this user can use, and still has to be what was checked.
  if (!(await verify()) || sha(fs.readFileSync(file)) !== sha(bytes)) {
    fs.rmSync(file, { force: true });
    return { id: dep.id, ok: false, message: `${dep.name}'s package changed after it was checked: deleted, not opened. Run this again.` };
  }
  const open = await e.run("/usr/bin/open", [file], { timeoutMs: 30_000 });
  if (!open.ok) return { id: dep.id, ok: false, message: `Couldn't open the installer: ${firstLine(open.err)}. It is at ${file}` };
  return { id: dep.id, ok: false, pending: true, message: `Apple's Installer is open with ${dep.name}: follow it (it asks for your password), then approve the network extension in System Settings if macOS asks, and sign in.` };
}

/** A vendor's script: saved to a private file and run from there, never piped. As administrator only in a terminal, after showing the command. */
async function installScript(dep: Dep, plan: Extract<Plan, { kind: "script" }>, e: DepsEnv): Promise<InstallResult> {
  if (plan.sudo && !e.tty) {
    return { id: dep.id, ok: false, message: `${dep.name} needs administrator rights, so it can only be installed from a terminal where sudo can ask for your password: run ggd deps install ${dep.id} there.` };
  }
  if (plan.sudo && !e.ask) return { id: dep.id, ok: false, message: `${dep.name} runs a script as administrator, which needs your confirmation after you see its hash: run ggd deps install ${dep.id} in a terminal.` };
  const bytes = await e.fetchVendor(plan.url, plan.hosts);
  if (bytes.length === 0 || bytes.length > (2 << 20) || !bytes.subarray(0, 2).equals(Buffer.from("#!"))) throw new Error(`${plan.url} isn't a script (or isn't the size of one)`);
  // A script the vendor pinned (Hermes, by commit): the bytes must be exactly those, or nothing runs.
  if (plan.sha256 && sha(bytes) !== plan.sha256) throw new Error(`${plan.url} isn't the script this version of ggd was built against (sha256 ${sha(bytes)}, expected ${plan.sha256}): refused`);
  const dir = e.scratch();
  try {
    const file = path.join(dir, `${dep.id}-install.sh`);
    fs.writeFileSync(file, bytes, { mode: 0o400 });
    const cmd = [...(plan.sudo ? ["/usr/bin/sudo"] : []), plan.interpreter === "sh" ? "/bin/sh" : "/bin/bash", file, ...plan.args];
    e.out(`Fetched ${plan.url} (${bytes.length} bytes). It was not run while downloading.`);
    e.out(`Saved at ${file} (sha256 ${sha(bytes)}).`);
    if (plan.sudo) {
      // A script that will run as root: it stays at that path until the person has seen what they want of it and confirmed, twice.
      const yes = (a: string): boolean => /^y(es)?$/i.test(a.trim());
      if (yes(await e.ask!("Print the script first, to read it? [y/N] "))) e.out(bytes.toString("utf8"));
      e.out(`It will run as administrator: ${show(cmd)}${plan.after ? `\nThen: ${show(plan.after)}` : ""}`);
      if (!yes(await e.ask!(`Its sha256 is ${sha(bytes)}. Run it as administrator now? [y/N] `))) return { id: dep.id, ok: false, message: `Not run: ${dep.name} wasn't installed (the script is deleted).` };
      // Still the file that was shown, read-only in a folder of this user's.
      if (sha(fs.readFileSync(file)) !== sha(bytes)) return { id: dep.id, ok: false, message: `The saved script changed after you saw it: not run.` };
    } else if (plan.after) e.out(`Then: ${show(plan.after)}`);
    e.out(`Running: ${show(cmd)}`);
    const r = await e.run(cmd[0], cmd.slice(1), { inherit: true, timeoutMs: 30 * 60_000 });
    if (!r.ok) return { id: dep.id, ok: false, message: `${dep.name}'s installer didn't finish (${r.err || "failed"})` };
    if (plan.after) {
      const user = os.userInfo().username;
      const after = plan.after.map((a) => (a === "$USER" ? user : a)).map((a, i) => (i === 0 && a === "sudo" ? "/usr/bin/sudo" : a));
      const g = await e.run(after[0], after.slice(1), { inherit: true, timeoutMs: 60_000 });
      if (!g.ok) return { id: dep.id, ok: false, message: `${dep.name} is installed, but ${show(after)} failed` };
    }
    const p = find(dep.id, e);
    const more = dep.id === "docker" ? " Log out and back in once so the docker group applies." : dep.id === "tailscale" ? " Run `sudo tailscale up` (or sign in from its app) to join your network." : "";
    return { id: dep.id, ok: p !== undefined, ...(p ? { path: p } : {}), message: p ? `${dep.name} is installed.${more}` : `${dep.name}'s installer finished, but it isn't on this PATH yet: open a new terminal.${more}` };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Tailscale's MSI on Windows: the pinned file is downloaded and its SHA-256 checked first (no prompt yet), then the one elevated
 * step runs it. The prompt is shown for anyone without Tailscale, a joiner as much as a host. The caller has the person's yes.
 */
async function installMsi(dep: Dep, plan: Extract<Plan, { kind: "msi" }>, e: DepsEnv, root: string, target: { platform: NodeJS.Platform; arch: string }): Promise<InstallResult> {
  if (e.platform !== "win32") return { id: dep.id, ok: false, message: "an MSI install is only for Windows" };
  const spec = TOOLS[plan.tool];
  const asset = spec.assets[`win32-${target.arch === "arm64" ? "arm64" : "x64"}`];
  if (!asset) return { id: dep.id, ok: false, message: `${dep.name} has no pinned installer for ${target.arch}` };
  const t = await e.ensure(plan.tool, { root, target, out: e.out });
  e.out(`Allow GlassGames to install ${dep.name}: Windows will ask once for permission; choose Yes.`);
  const out: ElevatedOutcome = await (e.elevate ?? runElevatedMsi)({ run: e.run, env: e.env, msi: { path: t.path, sha256: asset.sha256 }, logPrefix: "tailscale-install" });
  // A "no" at the prompt, or a restart, leaves the checked download as it was; any other failure drops it, so the next try fetches a fresh one.
  if (out.kind !== "declined" && out.kind !== "restart") forget(plan.tool, root);
  switch (out.kind) {
    case "done": {
      const p = find(dep.id, e);
      return { id: dep.id, ok: true, ...(p ? { path: p } : {}), message: `${dep.name} is installed. Sign in from its tray icon (or run tailscale up).` };
    }
    case "restart": return { id: dep.id, ok: false, pending: true, message: `${dep.name} is installed, but Windows has to restart to finish it. Restart this PC, then run setup again.` };
    case "declined": return { id: dep.id, ok: false, message: `${dep.name} wasn't installed: the Windows prompt was declined. Run it again and choose Yes (joining a studio needs Tailscale).` };
    case "tampered": return { id: dep.id, ok: false, message: `the ${dep.name} installer on disk isn't the file that was checked, so nothing was installed and the file was deleted: run it again to fetch a fresh one` };
    case "timeout": return { id: dep.id, ok: false, message: `installing ${dep.name} timed out (no answer to the Windows prompt, or the installer didn't finish): run it again` };
    default: return { id: dep.id, ok: false, message: `installing ${dep.name} failed (code ${out.code}${out.stderr ? `: ${out.stderr}` : ""}).${out.log ? ` The installer's log ends:\n${out.log}` : ""}` };
  }
}

const forget = (name: string, root: string): void => forgetTool(name, { root });

/** One package-manager command, as administrator, in a terminal, shown first. */
async function installSudo(dep: Dep, command: string[], e: DepsEnv): Promise<InstallResult> {
  if (!e.tty) return { id: dep.id, ok: false, message: `${dep.name} needs administrator rights: run this in a terminal: ${show(command)}` };
  e.out(`Running: ${show(command)}`);
  const r = await e.run(command[0], command.slice(1), { inherit: true, timeoutMs: 30 * 60_000 });
  const p = find(dep.id, e);
  return { id: dep.id, ok: r.ok && p !== undefined, ...(p ? { path: p } : {}), message: r.ok ? `${dep.name} is installed.` : `${dep.name} wasn't installed (${r.err || "failed"})` };
}

/** Gemini CLI: a pinned Node (a TOOLS entry), then npm into a folder GlassGames owns, with an npm cache of its own: no global install, nothing in the person's npm. */
async function installNpm(dep: Dep, plan: Extract<Plan, { kind: "npm" }>, e: DepsEnv, root: string): Promise<InstallResult> {
  const target = { platform: e.platform, arch: e.arch };
  const node = await e.ensure("node", { root, target, out: e.out });
  const nodeRoot = path.dirname(path.dirname(node.path));
  const npmCli = path.join(nodeRoot, "lib", "node_modules", "npm", "bin", "npm-cli.js");
  const prefix = geminiPrefix(e.env, e.home);
  fs.mkdirSync(prefix, { recursive: true, mode: 0o700 });
  const cache = path.join(path.dirname(prefix), "npm-cache");
  // npm reads none of the person's configuration (an empty user and global config: no other registry, no auth token, no scripts
  // setting), takes the public registry by name, and runs no install scripts: the two that Gemini's dependencies have (node-pty,
  // keytar) are optional native add-ons.
  const emptyUser = path.join(path.dirname(prefix), "empty-npmrc-user");
  const emptyGlobal = path.join(path.dirname(prefix), "empty-npmrc-global"); // npm refuses one file loaded as both
  for (const f of [emptyUser, emptyGlobal]) fs.writeFileSync(f, "", { mode: 0o600 });
  const args = [npmCli, "install", "--prefix", prefix, "--ignore-scripts", "--registry", "https://registry.npmjs.org", "--no-fund", "--no-audit", "--loglevel=error", `${plan.pkg}@${plan.version}`];
  e.out(`Running: ${show([node.path, ...args])}`);
  const r = await e.run(node.path, args, { inherit: true, timeoutMs: 15 * 60_000, env: { npm_config_cache: cache, npm_config_userconfig: emptyUser, npm_config_globalconfig: emptyGlobal, npm_config_update_notifier: "false", PATH: `${path.dirname(node.path)}${path.delimiter}${e.env.PATH ?? ""}` } });
  if (!r.ok) return { id: dep.id, ok: false, message: `npm couldn't install ${plan.pkg}@${plan.version} (${r.err || "failed"})` };
  const p = find(dep.id, e);
  return { id: dep.id, ok: p !== undefined, ...(p ? { path: p } : {}), message: p ? `${dep.name} ${plan.version} is installed in ${prefix}.` : `npm finished but ${dep.bin} isn't in ${prefix}` };
}
