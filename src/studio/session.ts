// The shared Terminal Studio's door: the login shell of the hub container's `studio` user.
//
// A co-dev runs `ssh studio@glassgames` (Tailscale SSH: no keys; the tailnet's policy says who may). Whatever the
// SSH client asks to run, this starts the studio and nothing else: no shell, no command, no file transfer. Who is at
// the keys comes from Tailscale (`tailscale whois` of the address the SSH connection came from) and hub.json's
// people, never from anything the client sends; the studio gets a fresh environment with only that.
//
// bin/studio-shell (the user's actual login shell) clears the environment before Node starts, so nothing the client
// sends (NODE_OPTIONS and the like) reaches this process either.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../config.ts";
import { gamesOf } from "../games.ts";
import { selfArgv } from "../self.ts";
import { makeIdentify, plainAddress, tailnetSelf, tailscaleWhois, type Person, type Whois } from "../identity.ts";

/**
 * A knock with an invite code's token (`ssh studio@HOST join TOKEN`), from someone the door doesn't know: who they are
 * comes from Tailscale, never from them, and goes to the host's bridge, which records a request for the host to answer.
 * What it prints is the joiner's ggd's to read: one line, `waiting CHECK`, `approved ROLE`, `denied` or `invalid`.
 */
export async function knockOnDoor(token: string, sshClient: string | undefined, whois: Whois, self: ReadonlySet<string>, send: (k: Record<string, unknown>) => Promise<{ status?: string; role?: string; check?: string }>): Promise<{ line: string; code: number }> {
  const addr = plainAddress((sshClient ?? "").split(" ")[0]);
  if (!addr || self.has(addr) || self.size === 0) return { line: "invalid", code: 1 };
  const w = await whois(addr);
  if (!w?.machine) return { line: "invalid", code: 1 };
  const r = await send({ token, from: addr, machine: w.machine, ...(w.login && !(w.tags ?? []).length ? { login: w.login, name: w.name ?? "" } : {}), ...(w.tags?.length ? { tags: w.tags, ...(w.nodeId ? { nodeId: w.nodeId } : {}) } : {}), ...(w.os ? { os: w.os } : {}) });
  if (r.status === "waiting" && r.check) return { line: `waiting ${r.check}`, code: 3 };
  if (r.status === "approved" && r.role) return { line: `approved ${r.role}`, code: 0 };
  if (r.status === "denied") return { line: "denied", code: 4 };
  return { line: "invalid", code: 1 };
}

/** Who is at the keys of this SSH session, or why they can't come in. */
export async function whoIsHere(sshClient: string | undefined, cfg: Parameters<typeof makeIdentify>[0], whois: Whois, self: ReadonlySet<string>): Promise<Person | string> {
  const addr = plainAddress((sshClient ?? "").split(" ")[0]);
  if (!addr) return "This door is for SSH sessions over Tailscale.";
  // The machine's own tailnet addresses are a program here, not a person: the studio's machine belongs to whoever signed it
  // in, so Tailscale would name them as that person (found in review: the builder, running the game's code, could have
  // come in as the owner). Without them, nobody comes in.
  if (self.size === 0) return "This door can't learn its own tailnet addresses, so it lets nobody in. Try again in a moment.";
  // Never the local owner: a session on the container itself is nobody.
  const identify = makeIdentify({ ...cfg, localOwner: false }, whois, { selfAddresses: self });
  const person = await identify(addr);
  return person ?? "You're not on this hub's list. Ask its owner to add your Tailscale login.";
}

/** The views a co-dev's workspace may open one at a time (`ssh studio@hub pane VIEW`); anything else is the whole studio. */
export const VIEWS = ["tasks", "timeline", "activity", "features", "github", "world", "assets", "scenes", "overview", "phases", "code"] as const;
export const viewFor = (raw: string | undefined): string | undefined => (VIEWS as readonly string[]).find((v) => v === raw);

/** The game a co-dev asked for at the door (STUDIO_GAME, from bin/studio-shell): the game, nothing (none asked for), or a line saying why not. */
export function gameForDoor(env: NodeJS.ProcessEnv, games: { id: string }[]): { id: string } | undefined | string {
  if (env.STUDIO_GAME_BAD) return "That isn't a game id: they are lowercase letters, digits and dashes (at most 40).";
  if (!env.STUDIO_GAME) return undefined;
  return games.find((g) => g.id === env.STUDIO_GAME) ?? `This studio has no game "${env.STUDIO_GAME.slice(0, 40)}": ${games.map((g) => g.id).join(", ")}`;
}

/** A git request the door let through (bin/studio-shell): a fetch or a push of a repo by its plain name. */
export interface GitRequest {
  kind: "upload" | "receive" | "refused";
  repo: string;
}

export function gitRequest(env: NodeJS.ProcessEnv): GitRequest | undefined {
  const kind = env.STUDIO_GIT;
  if (!kind) return undefined;
  const repo = env.STUDIO_REPO ?? "";
  if ((kind === "upload" || kind === "receive") && /^[\w-][\w.-]{0,99}\.git$/.test(repo)) return { kind, repo };
  return { kind: "refused", repo: "" };
}

/** Why a git request is turned away, or undefined when it may go ahead (pushes are a dev's or the owner's). */
export function gitRefusal(want: GitRequest, person: Person, shared: string | undefined): string | undefined {
  if (want.kind === "refused" || !shared || want.repo !== `${shared}.git`) return shared ? `This studio shares one repo: ${shared}.git` : "This studio shares no repo: its game is on GitHub.";
  if (want.kind === "receive" && person.role !== "dev" && person.role !== "owner") return "A viewer can fetch the game but not share changes. Ask the owner to make you a dev.";
  return undefined;
}

/**
 * git as the door runs it: no system, global or XDG config, no prompts, a fixed PATH. HOME is a folder that doesn't
 * exist: never /tmp, where a build (the `builder` user) can write, and so could plant a .gitconfig that runs a command
 * as the studio on the next fetch (found by the second read, 2026-12-11).
 */
export const GIT_ENV = (person: Person, extra: Record<string, string> = {}): Record<string, string> => ({
  PATH: "/usr/local/bin:/usr/bin:/bin",
  HOME: "/nonexistent",
  XDG_CONFIG_HOME: "/nonexistent",
  LANG: "C.UTF-8",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
  STUDIO_PERSON: person.login,
  ...extra,
});
const SAFE_GIT = ["-c", "core.fsmonitor=", "-c", "protocol.ext.allow=never"];

/**
 * Serves a fetch from the read-only copy of the shared repo (/mirror/NAME.git), or takes a push into a scratch repo
 * made from that copy, whose one hook (bin/git-hooks/pre-receive) hands the new commits to the bridge, which applies
 * them on the host. Nothing is written to stdout but git's own protocol.
 */
export function serveGit(want: GitRequest, person: Person, shared: string, config: string, mirror = "/mirror", hooks = "/app/bin/git-hooks"): number {
  const served = path.join(mirror, `${shared}.git`);
  // The copy belongs to the host's user (a read-only mount): git's ownership check is told it's the one to trust.
  const trust = ["-c", `safe.directory=${served}`];
  if (want.kind === "upload") {
    return spawnSync("git", [...SAFE_GIT, ...trust, "-c", "core.hooksPath=/dev/null", "upload-pack", "--strict", served], { stdio: "inherit", env: GIT_ENV(person) }).status ?? 1;
  }
  // Scratch repos a cut-off session left (ssh hung up before the cleanup below ran): the studio's own, six hours old
  // (a push takes 35 minutes at most, so none of them is still in use).
  for (const old of fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith("push-"))) {
    const p = path.join(os.tmpdir(), old);
    try {
      const st = fs.lstatSync(p);
      if (st.isDirectory() && st.uid === process.getuid?.() && Date.now() - st.mtimeMs > 6 * 3_600_000) fs.rmSync(p, { recursive: true, force: true });
    } catch {
      // gone already, or not ours
    }
  }
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "push-"));
  try {
    const made = spawnSync("git", [...SAFE_GIT, ...trust, "-c", "core.hooksPath=/dev/null", "clone", "--quiet", "--bare", "--shared", "--", served, scratch], { stdio: ["ignore", "ignore", "pipe"], env: GIT_ENV(person) });
    if (made.status !== 0) {
      process.stderr.write(`The studio's copy of ${shared} isn't ready yet: try again in a minute.\n`);
      return 1;
    }
    return (
      spawnSync("git", [...SAFE_GIT, "-c", `core.hooksPath=${hooks}`, "-c", "receive.denyDeletes=true", "-c", "receive.denyNonFastForwards=true", "receive-pack", scratch], {
        stdio: "inherit",
        env: GIT_ENV(person, { GLASSGAMES_CONFIG: config }),
      }).status ?? 1
    );
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

/** The studio's environment: only what it needs, and who is at the keys. */
export function studioEnv(person: Person, from: NodeJS.ProcessEnv): Record<string, string> {
  const keep = (k: string) => (typeof from[k] === "string" && /^[\w .:/+@-]{0,200}$/.test(from[k]!) ? { [k]: from[k]! } : {});
  return {
    PATH: "/usr/local/bin:/usr/bin:/bin",
    HOME: from.HOME && path.isAbsolute(from.HOME) ? from.HOME : "/tmp",
    LANG: "C.UTF-8",
    ...keep("TERM"),
    ...keep("COLORTERM"),
    ...keep("TERM_PROGRAM"),
    ...keep("GLASSGAMES_CONFIG"),
    ...keep("HUB_RUNNER"),
    STUDIO_PERSON: person.login,
    STUDIO_NAME: person.name.replace(/[^\w .@+-]/g, "").slice(0, 40) || person.login,
    STUDIO_ROLE: person.role,
  };
}

if (import.meta.main) {
  const config = process.env.GLASSGAMES_CONFIG ?? "/run/hub/hub.json";
  const cfg = loadConfig(config);
  const who = await whoIsHere(process.env.SSH_CLIENT, cfg, tailscaleWhois(), tailnetSelf());
  const joinToken = process.env.STUDIO_JOIN;
  if (joinToken) {
    // Someone with an invite code: let in already, or a knock for the host to answer.
    if (typeof who !== "string") {
      process.stdout.write(`approved ${who.role}\n`);
      process.exit(0);
    }
    if (!cfg.shared) {
      process.stdout.write("invalid\n");
      process.exit(1);
    }
    // Loaded only for a knock: every other session starts without the bridge's code.
    const { BridgeClient } = await import("../bridge.ts");
    const bridge = new BridgeClient(cfg.shared.bridge, fs.readFileSync(cfg.shared.tokenFile, "utf8").trim(), "door");
    const r = await knockOnDoor(joinToken, process.env.SSH_CLIENT, tailscaleWhois(), tailnetSelf(), (k) => bridge.call("/join/knock", k)).catch(() => ({ line: "invalid", code: 1 }));
    process.stdout.write(`${r.line}\n`);
    process.exit(r.code);
  }
  if (typeof who === "string") {
    process.stderr.write(`${who}\n`);
    process.exit(1);
  }
  // A fetch or a push of the shared repo: git's protocol on stdout, so nothing else is written there.
  const want = gitRequest(process.env);
  if (want) {
    const why = gitRefusal(want, who, cfg.shared?.repo);
    if (why) {
      process.stderr.write(`${why}\n`);
      process.exit(1);
    }
    process.exit(serveGit(want, who, cfg.shared!.repo!, config));
  }
  const view = viewFor(process.env.STUDIO_VIEW);
  if (!view) process.stdout.write(`Welcome to the Terminal Studio, ${who.name} (${who.role}).\n`);
  // A game of the studio, when the co-dev asked for one the studio holds; otherwise its first. One that was asked for and
  // isn't there is said so, never turned into the first game.
  const chosen = gameForDoor(process.env, gamesOf(cfg));
  if (typeof chosen === "string") {
    process.stderr.write(`${chosen}\n`);
    process.exit(1);
  }
  const wantGame = chosen;
  const [studio, ...studioArgs] = selfArgv(["studio", ...(view ? ["--pane", view] : []), ...(wantGame ? ["--game", wantGame.id] : [])]);
  const r = spawnSync(studio, studioArgs, { stdio: "inherit", env: studioEnv(who, { ...process.env, GLASSGAMES_CONFIG: config, HUB_RUNNER: "/run/hub/runner.sock" }) });
  process.exit(r.status ?? 0);
}
