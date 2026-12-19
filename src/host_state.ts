// What `ggd host` keeps on the host: ~/.config/glassgames/host/ (mode 0700), every file 0600. The people the shared
// studio lets in, whether the background service should keep the container up, the settings to run it with, the
// container's own config, and (only if the owner gave one) a Tailscale auth key.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Role } from "./config.ts";
import { cleanEngine, type EngineRecord } from "./engine.ts";
import type { RunSettings } from "./host_core.ts";
import { restrictToUser, type AclOptions } from "./private.ts";
import { cleanCodes, cleanRequests, type CodeInvite, type JoinRequest } from "./host_join.ts";

export interface HostState {
  /** `ggd host up` set it and `ggd host down` clears it: the service keeps the container up only while it is true. */
  enabled: boolean;
  people: Record<string, Role>;
  /** Tagged devices that count as a person: tag to a login in people (hub.json's devices). */
  devices?: Record<string, string>;
  hostname?: string;
  tags?: string[];
  /** The absolute PATH of a file holding a Tailscale user API key, kept for invites (never the key itself). */
  apiKeyFile?: string;
  /** Share invites sent and not yet accepted. */
  invites?: PendingInvite[];
  /** Tagged machines approved one at a time: Tailscale node ID to a key in people. */
  machines?: Record<string, string>;
  /** Invite codes (src/host_join.ts): the code's id, its role and a hash of its join token, never the code. */
  codes?: CodeInvite[];
  /** Knocks on the studio's door with a code, waiting for the host, or answered. */
  requests?: JoinRequest[];
  /** People and machines the host set to Deny in the studio's tailnet list (src/host_tailnet.ts), with when. */
  denied?: Record<string, number>;
  /** An invite let someone in since the tailnet policy lines were last shown: `ggd host status` shows them once. */
  policyDue?: boolean;
  /** What `docker run` needs, so the service can make the container again without ggd's help. */
  run?: RunSettings;
  /**
   * The container engine this host runs on (src/engine.ts). Absent on a host made before engines were recorded
   * (0.2.x), which is on Docker: it stays there, with its volumes.
   */
  engine?: EngineRecord;
}

export interface PendingInvite {
  /** Tailscale's id for the device invite. */
  id: string;
  role: Role;
  email?: string;
  github?: string;
  /** ISO time. */
  created: string;
  /** The studio node's ID the invite is for (to look it up in the device's invite list). */
  device?: string;
  /** ISO time: Tailscale first answered 404 for it (it may be gone, or the key is for another tailnet). */
  unknownSince?: string;
}

/** The pending invites as kept; anything malformed is dropped (a bad file lets nobody in). */
export function cleanInvites(raw: unknown): PendingInvite[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: PendingInvite[] = [];
  for (const r of raw as Record<string, unknown>[]) {
    if (!r || typeof r !== "object" || typeof r.id !== "string" || !/^[A-Za-z0-9_-]{1,100}$/.test(r.id)) continue;
    if (r.role !== "viewer" && r.role !== "dev" && r.role !== "owner") continue;
    out.push({ id: r.id, role: r.role, ...(typeof r.email === "string" ? { email: r.email } : {}), ...(typeof r.github === "string" ? { github: r.github } : {}), ...(typeof r.device === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(r.device) ? { device: r.device } : {}), ...(typeof r.unknownSince === "string" ? { unknownSince: r.unknownSince } : {}), created: typeof r.created === "string" ? r.created : "" });
  }
  return out.length ? out : undefined;
}

export function hostDir(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string {
  const base = env.XDG_CONFIG_HOME && path.isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : path.join(home, ".config");
  return path.join(base, "glassgames", "host");
}

export const files = (dir: string) => ({ state: path.join(dir, "state.json"), hubJson: path.join(dir, "hub.json"), authKey: path.join(dir, "ts-authkey"), mirror: path.join(dir, "mirror.json") });

/** The folder, made 0700 (and made so if it was looser). */
export function ensureDir(dir: string, acl: AclOptions = {}): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if ((acl.platform ?? process.platform) === "win32") restrictToUser(dir, { ...acl, dir: true });
  else fs.chmodSync(dir, 0o700);
}

/** Windows only: a rename that fails because something holds the target open (the container's mount of hub.json). */
const heldOpen = (e: unknown): boolean => ["EPERM", "EBUSY", "EACCES"].includes((e as NodeJS.ErrnoException).code ?? "");

export interface WriteOptions extends AclOptions {
  /** Tests: the rename and the wait between tries. */
  rename?: (from: string, to: string) => void;
  sleep?: (ms: number) => void;
}

/** Write `bytes` to a new file beside `file`, locked to the user before any byte is in it. */
function newPrivateFile(tmp: string, bytes: Buffer, win: boolean, acl: AclOptions): void {
  const fd = fs.openSync(tmp, "w", 0o600);
  try {
    // Windows has no mode bits: the file is locked to the user (icacls) before any secret is in it.
    if (win) restrictToUser(tmp, acl);
    else fs.fchmodSync(fd, 0o600);
    fs.writeSync(fd, bytes);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Write a file, 0600, whole or not at all: a new file (mode set before its bytes) renamed into place. The container
 * reads its config and key only when it starts, and a start finds the file by its path, so replacing it is safe.
 *
 * Windows can't replace a file something holds open (the container's bind mount of hub.json), so there, in order: the
 * rename is tried again (5 times, 100 ms apart); then the bytes go to a second new file, locked first, and that is
 * renamed; and only then the file is written in place, after being locked to the user, never before.
 */
export function writePrivate(file: string, data: string | Buffer, acl: WriteOptions = {}): void {
  const tmp = `${file}.${process.pid}.tmp`;
  const tmp2 = `${file}.${process.pid}.2.tmp`;
  const win = (acl.platform ?? process.platform) === "win32";
  const rename = acl.rename ?? fs.renameSync;
  const sleep = acl.sleep ?? ((ms: number) => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms));
  const bytes = typeof data === "string" ? Buffer.from(data) : data;
  try {
    newPrivateFile(tmp, bytes, win, acl);
    try {
      rename(tmp, file);
    } catch (e) {
      if (!win || !heldOpen(e) || !fs.existsSync(file)) throw e;
      let renamed = false;
      for (let i = 0; i < 5 && !renamed; i++) {
        sleep(100);
        try {
          rename(tmp, file);
          renamed = true;
        } catch (again) {
          if (!heldOpen(again)) throw again;
        }
      }
      if (!renamed) {
        try {
          newPrivateFile(tmp2, bytes, win, acl);
          rename(tmp2, file);
          renamed = true;
        } catch (second) {
          if (!heldOpen(second)) throw second;
        }
      }
      if (!renamed) {
        // The file itself, locked to the user first: whatever it was, nobody else can read the new bytes.
        restrictToUser(file, acl);
        fs.writeFileSync(file, bytes);
        fs.rmSync(tmp, { force: true });
      }
    }
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  } finally {
    fs.rmSync(tmp2, { force: true });
  }
}

export function readState(dir: string): HostState {
  try {
    const j = JSON.parse(fs.readFileSync(files(dir).state, "utf8")) as Partial<HostState>;
    const devices = cleanDevices(j.devices);
    const invites = cleanInvites(j.invites);
    const codes = cleanCodes(j.codes);
    const requests = cleanRequests(j.requests);
    const engine = cleanEngine(j.engine);
    // A Deny the host set: a key and when. A malformed one is dropped (it only ever asks for a second yes; it lets nobody in).
    const denied = j.denied && typeof j.denied === "object" && !Array.isArray(j.denied) ? Object.fromEntries(Object.entries(j.denied as Record<string, unknown>).filter(([k, v]) => /^[\w.@+:-]{1,120}$/.test(k) && Number.isFinite(v)).map(([k, v]) => [k.toLowerCase(), v as number])) : {};
    return {
      ...(Object.keys(denied).length ? { denied } : {}),
      ...(codes ? { codes } : {}),
      ...(j.machines && typeof j.machines === "object" && !Array.isArray(j.machines) ? { machines: Object.fromEntries(Object.entries(j.machines as Record<string, unknown>).filter(([id, k]) => /^[A-Za-z0-9_-]{1,64}$/.test(id) && typeof k === "string").map(([id, k]) => [id, (k as string).toLowerCase()])) } : {}),
      ...(requests ? { requests } : {}), enabled: j.enabled === true, people: j.people && typeof j.people === "object" ? j.people : {}, ...(devices ? { devices } : {}), ...(typeof j.hostname === "string" ? { hostname: j.hostname } : {}), ...(typeof j.apiKeyFile === "string" && path.isAbsolute(j.apiKeyFile) ? { apiKeyFile: j.apiKeyFile } : {}), ...(invites ? { invites } : {}), ...(j.policyDue === true ? { policyDue: true } : {}), ...(Array.isArray(j.tags) ? { tags: j.tags.map(String) } : {}), ...(j.run && typeof j.run === "object" ? { run: j.run } : {}), ...(engine ? { engine } : {}) };
  } catch {
    return { enabled: false, people: {} };
  }
}

/**
 * The claimed devices as kept, lowercased. Whatever is malformed (not text, or one tag twice in different cases) is
 * dropped: a bad file lets fewer people in, never more. A tag that isn't a tag is left for the config's own check.
 */
export function cleanDevices(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  const twice = new Set<string>();
  for (const [tag, login] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof login !== "string") continue;
    const t = tag.toLowerCase();
    if (Object.hasOwn(out, t)) twice.add(t);
    out[t] = login.toLowerCase();
  }
  for (const t of twice) delete out[t];
  return Object.keys(out).length ? out : undefined;
}

/**
 * `next`, made ready to write after a long wait (a build, Docker): what the service changed meanwhile is kept. People
 * added since `prior` was read stay, and the invites, their key file's path and the policy flag are the file's own now.
 */
export function withFresh(dir: string, prior: HostState, next: HostState, given: ReadonlySet<string> = new Set()): HostState {
  const now = readState(dir);
  const people = { ...next.people };
  for (const [login, role] of Object.entries(now.people)) if (!Object.hasOwn(prior.people, login) && !Object.hasOwn(people, login)) people[login] = role;
  // Someone removed while this ran stays removed, unless this very command names them (found in review: a long host up
  // brought back a person removed during its build).
  for (const login of Object.keys(prior.people)) if (!Object.hasOwn(now.people, login) && !given.has(login)) delete people[login];
  const { apiKeyFile: _k, invites: _i, policyDue: _p, codes: _c, requests: _r, machines: _m, ...rest } = next;
  // Codes, their requests and the machines let in by them are the bridge's and the host's answers' to change, never up's.
  return { ...rest, people, ...(now.apiKeyFile ? { apiKeyFile: now.apiKeyFile } : {}), ...(now.invites ? { invites: now.invites } : {}), ...(now.policyDue ? { policyDue: true } : {}), ...(now.codes ? { codes: now.codes } : {}), ...(now.requests ? { requests: now.requests } : {}), ...(now.machines ? { machines: now.machines } : {}) };
}

/**
 * Run a read-change-write of the state with the state locked, so the bridge recording a knock and a command answering
 * one never undo each other (found in review: a stale write could have brought back someone the host had removed). A
 * lock left by a process that died is taken over after 10 seconds. Only the call that made the lock removes it.
 */
export function withStateLock<T>(dir: string, fn: () => T): T {
  ensureDir(dir);
  const lock = path.join(dir, "state.lock");
  const mine = `${process.pid}.${crypto.randomBytes(6).toString("hex")}`;
  const wait = new Int32Array(new SharedArrayBuffer(4));
  for (let tries = 0; ; tries++) {
    try {
      fs.mkdirSync(lock);
      fs.writeFileSync(path.join(lock, "owner"), mine);
      break;
    } catch {
      try {
        // A dead holder's lock: moved aside in one step, so of two that see it stale only one takes it over.
        if (Date.now() - fs.statSync(lock).mtimeMs > 10_000) {
          const aside = `${lock}.stale.${mine}`;
          fs.renameSync(lock, aside);
          fs.rmSync(aside, { recursive: true, force: true });
        }
      } catch {
        // gone already, or another took it over: try again
      }
      if (tries > 200) throw new Error("the host's state is busy: try again in a moment");
      Atomics.wait(wait, 0, 0, 25);
    }
  }
  try {
    return fn();
  } finally {
    // Only the lock this call made: never one another process took over meanwhile.
    try {
      if (fs.readFileSync(path.join(lock, "owner"), "utf8") === mine) fs.rmSync(lock, { recursive: true, force: true });
    } catch {
      // already gone
    }
  }
}

/** Replace the state file whole and at once (the service reads it while ggd writes it). */
export function writeState(dir: string, s: HostState): void {
  ensureDir(dir);
  writePrivate(files(dir).state, `${JSON.stringify(s, null, 2)}\n`);
}

export interface MirrorNote {
  github: string;
  sha: string;
  /** Milliseconds since the epoch. */
  at: number;
}

/** The bridge notes each fetch of the mirror, for `ggd host status`; only where the host's folder already exists. */
export function recordMirror(github: string, sha: string, dir = hostDir(), now = Date.now()): void {
  if (!fs.existsSync(dir)) return;
  writePrivate(files(dir).mirror, `${JSON.stringify({ github, sha, at: now })}\n`);
}

export function readMirror(dir: string): MirrorNote | undefined {
  try {
    const j = JSON.parse(fs.readFileSync(files(dir).mirror, "utf8"));
    return typeof j.github === "string" && typeof j.sha === "string" && typeof j.at === "number" ? j : undefined;
  } catch {
    return undefined;
  }
}

/** What the engine layer needs from the state: the recorded engine, and whether a host was made here before (a 0.2.x host has settings but no engine). */
export function recordedEngine(dir: string): { record?: EngineRecord; hasHost: boolean } {
  const s = readState(dir);
  return { ...(s.engine ? { record: s.engine } : {}), hasHost: !!s.run };
}

/** The state file is there but can't be read as a state (damaged, or not JSON): `readState` shows that as an empty state, which is not the same as no host. */
export function stateUnreadable(dir: string): boolean {
  let text: string;
  try {
    text = fs.readFileSync(files(dir).state, "utf8");
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== "ENOENT";
  }
  try {
    const j = JSON.parse(text);
    return !j || typeof j !== "object" || Array.isArray(j);
  } catch {
    return true;
  }
}

/** The port a GLASSGAMES_BRIDGE_PORT names: a whole number from 1024 to 65535, never anything `Number()` would let through (-5, 3.5, 1e3, 0x1F90). */
export function parsePort(v: string): number {
  if (!/^[0-9]{1,5}$/.test(v) || Number(v) < 1024 || Number(v) > 65535) throw new Error(`GLASSGAMES_BRIDGE_PORT=${v.slice(0, 30)}: a port is a whole number from 1024 to 65535`);
  return Number(v);
}

/**
 * The bridge's port, the same in every process: GLASSGAMES_BRIDGE_PORT if set (validated), else the port the host was
 * made with (kept in its state, so the service, setup and the app agree without the variable), else 8791.
 */
export function bridgePort(env: NodeJS.ProcessEnv, dir: string): number {
  if (env.GLASSGAMES_BRIDGE_PORT !== undefined && env.GLASSGAMES_BRIDGE_PORT !== "") return parsePort(env.GLASSGAMES_BRIDGE_PORT);
  const kept = readState(dir).run?.port;
  return Number.isInteger(kept) && kept! >= 1 && kept! <= 65535 ? kept! : 8791;
}
