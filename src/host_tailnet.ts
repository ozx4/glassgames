// Who is on the studio's tailnet, and whether each may come in: the host sees everyone the studio's machine can see on
// Tailscale and says Allow or Deny for each (owner, 2026-12-18: "I should also be able to see who is in my tailnet in the
// studio and Allow or Deny (default is deny, setting Deny should ensure a double confirmation to allow)").
//
// A person is one login, however many devices they have: allowing them lets them in from any device signed in as them
// (the door goes by login, src/identity.ts). A tagged machine has no login: it is allowed by its own node ID, never by its
// tags, which other machines can carry (the same rule as an approved join request, src/host_join.ts approve).
//
// Nobody is let in by being on the tailnet: everyone starts at Deny. A Deny the host set is remembered, and allowing that
// one again takes a second yes (--after-deny here; the apps ask twice). Allow gives viewer or dev, never owner, and an
// owner already in the list is never changed from here (ggd host people does it), so a misclick can't lock the host out.
//
// This must never take a tailnet member's word for who they are: every name here comes from the studio's own
// `tailscale status --json`, read inside its container, and is checked for its characters before it is shown or stored.
import type { Role } from "./config.ts";
import { requestKey } from "./host_join.ts";

export interface TailnetDevice {
  /** The node's stable ID (`ID` in `tailscale status --json`). */
  id: string;
  name: string;
  os?: string;
  online: boolean;
  /** ISO time it was last seen, when Tailscale says. */
  lastSeen?: string;
  tags: string[];
  /** The login it is signed in as; none for a tagged machine. */
  login?: string;
  /** It is another tailnet's machine, shared in to this one. */
  shared: boolean;
}

export interface TailnetView {
  /** The studio's tailnet (its MagicDNS suffix). */
  tailnet?: string;
  /** The studio's own name on it. */
  studio?: string;
  /** Who signed the studio's machine in (an untagged studio). */
  owner?: string;
  devices: TailnetDevice[];
}

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
const LOGIN = /^[\w.@+-]{1,100}$/;
const TAG = /^tag:[a-z0-9-]{1,60}$/;
const NODE = /^[A-Za-z0-9_-]{1,64}$/;
const OS = /^[\w .-]{1,30}$/;

/** `tailscale status --json` from inside the studio: its tailnet, its name, and every other device it can see. */
export function parseTailnet(out: string): TailnetView | undefined {
  let j: Record<string, any>;
  try {
    j = JSON.parse(out);
  } catch {
    return undefined;
  }
  if (!j || typeof j !== "object" || typeof j.BackendState !== "string") return undefined;
  const users = j.User && typeof j.User === "object" ? (j.User as Record<string, any>) : {};
  const loginOf = (uid: unknown): string | undefined => {
    const l = users[String(uid)]?.LoginName;
    return typeof l === "string" && LOGIN.test(l) ? l.toLowerCase() : undefined;
  };
  const suffix = typeof j.MagicDNSSuffix === "string" && /^[a-z0-9.-]{3,100}$/.test(j.MagicDNSSuffix) ? j.MagicDNSSuffix : undefined;
  const selfName = typeof j.Self?.DNSName === "string" ? j.Self.DNSName.replace(/\.$/, "") : undefined;
  const selfTags: string[] = Array.isArray(j.Self?.Tags) ? j.Self.Tags : [];
  const devices: TailnetDevice[] = [];
  for (const p of Object.values((j.Peer && typeof j.Peer === "object" ? j.Peer : {}) as Record<string, any>)) {
    if (!p || typeof p !== "object") continue;
    const id = typeof p.ID === "string" && NODE.test(p.ID) ? p.ID : undefined;
    const name = typeof p.HostName === "string" && NAME.test(p.HostName) ? p.HostName : typeof p.DNSName === "string" && NAME.test(p.DNSName.split(".")[0]) ? p.DNSName.split(".")[0] : undefined;
    if (!id || !name) continue;
    // The door lowercases tags, so they are lowercased here too. A device with any tag that isn't plain isn't listed: read
    // as untagged, it would show as its tags' owner account (found in review, 2026-12-18).
    const rawTags: unknown[] = Array.isArray(p.Tags) ? p.Tags : [];
    const tags = rawTags.map((t) => (typeof t === "string" ? t.toLowerCase() : "")).filter((t) => TAG.test(t));
    if (tags.length !== rawTags.length) continue;
    const login = tags.length ? undefined : loginOf(p.UserID);
    // A device with no tags and no login we can read can't be allowed safely: it isn't listed.
    if (!tags.length && !login) continue;
    devices.push({
      id, name, online: p.Online === true, tags, shared: p.ShareeNode === true,
      ...(typeof p.OS === "string" && OS.test(p.OS) ? { os: p.OS } : {}),
      ...(typeof p.LastSeen === "string" && /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(p.LastSeen) && !p.LastSeen.startsWith("0001") ? { lastSeen: p.LastSeen } : {}),
      ...(login ? { login } : {}),
    });
  }
  const owner = selfTags.length ? undefined : loginOf(j.Self?.UserID);
  return { ...(suffix ? { tailnet: suffix } : {}), ...(selfName ? { studio: selfName } : {}), ...(owner ? { owner } : {}), devices };
}

export type Access = "allowed" | "denied" | "default";

export interface TailnetEntry {
  /** What people and denied are keyed by: a login, or machine:NAME-XXXXXX for a tagged machine. */
  key: string;
  kind: "person" | "machine";
  name: string;
  login?: string;
  /** A machine's node ID (what it is allowed by). */
  nodeId?: string;
  tags?: string[];
  os?: string;
  devices: { name: string; os?: string; online: boolean }[];
  online: boolean;
  /** allowed: in the studio's list; denied: the host said Deny; default: never said (so: not let in). */
  access: Access;
  role?: Role;
  /** A tagged machine that comes in as a person through a claimed tag (ggd host devices). */
  claimedBy?: string;
  /** The account that signed the studio's machine in (its other devices are listed with it; it isn't let in by that). */
  studioOwner?: boolean;
}

export interface AccessState {
  people: Record<string, Role>;
  devices?: Record<string, string>;
  machines?: Record<string, string>;
  /** Keys the host set to Deny, with when (epoch seconds). */
  denied?: Record<string, number>;
}

/** One row per person (all their devices) and one per tagged machine, with what the studio's list says of each. */
export function entries(v: TailnetView, s: AccessState): TailnetEntry[] {
  const people = new Map<string, TailnetDevice[]>();
  const out: TailnetEntry[] = [];
  for (const dv of v.devices) {
    if (dv.login) people.set(dv.login, [...(people.get(dv.login) ?? []), dv]);
  }
  const accessOf = (key: string): { access: Access; role?: Role } =>
    Object.hasOwn(s.people, key) ? { access: "allowed", role: s.people[key] } : Object.hasOwn(s.denied ?? {}, key) ? { access: "denied" } : { access: "default" };
  for (const [login, devs] of people) {
    out.push({
      key: login, kind: "person", name: login, login, ...accessOf(login),
      devices: devs.map((x) => ({ name: x.name, ...(x.os ? { os: x.os } : {}), online: x.online })),
      online: devs.some((x) => x.online),
      ...(login === v.owner ? { studioOwner: true } : {}),
    });
  }
  for (const dv of v.devices) {
    if (dv.login) continue;
    // A machine already let in keeps the key it was let in by, whatever it calls itself now: its name is its own to
    // change, and a key made from the new name would show it as Deny while the door still lets it in, and a Deny would
    // remove nothing (found in review, 2026-12-18).
    const stored = s.machines && Object.hasOwn(s.machines, dv.id) ? s.machines[dv.id] : undefined;
    const key = stored ?? requestKey({ kind: "machine", machine: dv.name, nodeId: dv.id });
    const claim = dv.tags.map((t) => s.devices?.[t]).find((l): l is string => !!l);
    const own = stored ? accessOf(key) : Object.hasOwn(s.denied ?? {}, key) ? { access: "denied" as const } : { access: "default" as const };
    out.push({
      key, kind: "machine", name: dv.name, nodeId: dv.id, tags: dv.tags, ...(dv.os ? { os: dv.os } : {}),
      devices: [{ name: dv.name, ...(dv.os ? { os: dv.os } : {}), online: dv.online }], online: dv.online,
      ...(claim && own.access !== "denied" && Object.hasOwn(s.people, claim) ? { access: "allowed" as const, role: s.people[claim], claimedBy: claim } : own),
    });
  }
  // People first, then machines; online before offline; then by name.
  return out.sort((a, b) => (a.kind === b.kind ? 0 : a.kind === "person" ? -1 : 1) || Number(b.online) - Number(a.online) || a.name.localeCompare(b.name));
}

/** Allow one row with a role (viewer or dev). A row the host set to Deny needs afterDeny: the second yes. */
export function allow<S extends AccessState>(s: S, e: TailnetEntry, role: Role, afterDeny: boolean): S {
  if (role !== "viewer" && role !== "dev") throw new Error("Allow as viewer or dev: an owner is made by hand (ggd host people add LOGIN owner).");
  if (s.people[e.key] === "owner") throw new Error(`${e.name} is an owner of the studio: change that by hand (ggd host people).`);
  if (e.claimedBy) throw new Error(`${e.name} comes in as ${e.claimedBy} through a claimed tag: change ${e.claimedBy} instead.`);
  if (e.access === "denied" && !afterDeny) throw new Error(`${e.name} is set to Deny. Allowing them again needs a second yes: --after-deny (the Studio Manager asks twice).`);
  const denied = { ...(s.denied ?? {}) };
  delete denied[e.key];
  const people = { ...s.people, [e.key]: role };
  let machines = s.machines;
  if (e.kind === "machine") {
    const had = s.machines?.[e.nodeId!];
    if (had && had !== e.key) throw new Error(`That machine already comes in as ${had}.`);
    machines = { ...(s.machines ?? {}), [e.nodeId!]: e.key };
  }
  const next: S = { ...s, people, ...(machines ? { machines } : {}) };
  if (Object.keys(denied).length) next.denied = denied;
  else delete next.denied;
  return next;
}

/** Deny one row: out of the studio's list (with its devices and machines), and remembered as a Deny. */
export function deny<S extends AccessState>(s: S, e: TailnetEntry, now: number): S {
  if (s.people[e.key] === "owner") throw new Error(`${e.name} is an owner of the studio: change that by hand (ggd host people).`);
  if (e.claimedBy) throw new Error(`${e.name} comes in as ${e.claimedBy} through a claimed tag: deny ${e.claimedBy}, or remove the claim (ggd host devices remove TAG).`);
  const people = { ...s.people };
  delete people[e.key];
  const devices = Object.fromEntries(Object.entries(s.devices ?? {}).filter(([, l]) => l !== e.key));
  const machines = Object.fromEntries(Object.entries(s.machines ?? {}).filter(([, k]) => k !== e.key));
  const next: S = { ...s, people, denied: { ...(s.denied ?? {}), [e.key]: now } };
  if (Object.keys(devices).length) next.devices = devices;
  else delete next.devices;
  if (Object.keys(machines).length) next.machines = machines;
  else delete next.machines;
  return next;
}

/** The tailnet this computer itself is on (its own Tailscale), from `tailscale status --json`. */
export function ownTailnet(out: string): string | undefined {
  try {
    const s = JSON.parse(out)?.MagicDNSSuffix;
    return typeof s === "string" && /^[a-z0-9.-]{3,100}$/.test(s) ? s : undefined;
  } catch {
    return undefined;
  }
}
