// Invite codes and join requests: a host makes a short code, the joiner types it, and the host approves them (owner,
// 2026-12-13: "punch in an invite-code that is unique and the host be able to approve them from their coding agent").
//
// The code is 16 Crockford base32 characters (XXXX-XXXX-XXXX-XXXX). Its first 6 are an id; the rest never leave the two
// people's machines. The host seals the invite (where the studio is, the repo, a Tailscale share link when the joiner
// needs one, a join token) with a key made from the whole code, and puts only the sealed box at glassgames.dev under
// the id. The joiner's ggd fetches the box by id and opens it with the code. The service holds nothing it could use.
//
// The joiner then knocks: `ssh studio@HOST join TOKEN`. The studio's door asks Tailscale who they are (never the
// joiner), and hands the token with that to the host's bridge, which records a join request here. The host approves it
// with a role (ggd host approve, their coding agent, ggd manage, the Mac app): a person by their login, a tagged
// machine by its Tailscale node ID (it has no login, and its tags may be shared by other machines). One approval uses
// the code up.
//
// Nothing here lets anyone in without the host (owner, 2026-12-13: "dont provide access to projects without consent of
// the owner"). A code, leaked or not, only makes a waiting request that shows who knocked, as Tailscale says; it works
// once, expires (24 hours unless the host says otherwise, a week at most), and is revoked by deleting its box and its
// token. Both sides see a short check value, to confirm the request is the person the host means.
import crypto from "node:crypto";
import type { Role } from "./config.ts";
import { TS_TAG } from "./config.ts";
import { realFetch, type Fetch } from "./setup_tailscale.ts";

// ---------- the code ----------

export const CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const CODE_LEN = 16;
const ID_LEN = 6;

export function newCode(rand: (n: number) => Buffer = crypto.randomBytes): string {
  const bytes = rand(CODE_LEN);
  return [...bytes].map((b) => CODE_ALPHABET[b % 32]).join("");
}

/** XXXX-XXXX-XXXX-XXXX */
export const formatCode = (code: string): string => code.match(/.{1,4}/g)!.join("-");

/** A code as a person typed it: any case, dashes or spaces anywhere, O for 0 and I or L for 1. Undefined if it isn't one. */
export function parseCode(input: string): string | undefined {
  const c = input.toUpperCase().replace(/[\s-]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");
  return c.length === CODE_LEN && [...c].every((ch) => CODE_ALPHABET.includes(ch)) ? c : undefined;
}

export const codeId = (code: string): string => code.slice(0, ID_LEN);

// ---------- the sealed invite ----------

export interface InvitePayload {
  v: 1;
  /** The studio's machine name on the tailnet: `ssh studio@STUDIO`. */
  studio: string;
  /** The tailnet it is on (MagicDNS suffix), so the joiner's ggd can tell whether they need the share. */
  tailnet?: string;
  /** OWNER/NAME on GitHub, or studio:NAME for a game the studio itself shares. */
  repo?: string;
  /** Tailscale's one-use share link, when the host could make one. */
  share?: string;
  token: string;
  role: Role;
  game?: string;
}

const keyOf = (code: string): Buffer => crypto.scryptSync(code, `glassgames-invite:${codeId(code)}`, 32, { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });

export function sealInvite(code: string, payload: InvitePayload): string {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", keyOf(code), iv);
  const body = Buffer.concat([c.update(JSON.stringify(payload), "utf8"), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]).toString("base64url");
}

const SHARE = /^https:\/\/login\.tailscale\.com\/admin\/invite\/[A-Za-z0-9_-]{4,200}$/;
const HOSTNAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
const REPO = /^(studio:[\w-][\w.-]{0,99}|[\w-][\w.-]{0,99}\/[\w-][\w.-]{0,99})$/;
export const TOKEN = /^[A-Za-z0-9_-]{22,64}$/;

/** Open a box with its code; anything that isn't a sound invite throws (a wrong code, a changed box, a bad field). */
export function openInvite(code: string, box: string): InvitePayload {
  let p: Record<string, unknown>;
  try {
    const raw = Buffer.from(box, "base64url");
    if (raw.length < 12 + 16 + 2) throw new Error("short");
    const d = crypto.createDecipheriv("aes-256-gcm", keyOf(code), raw.subarray(0, 12), { authTagLength: 16 });
    d.setAuthTag(raw.subarray(12, 28));
    p = JSON.parse(Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString("utf8")) as Record<string, unknown>;
  } catch {
    throw new Error("That code doesn't open this invite: check it with whoever sent it.");
  }
  const s = (k: string, re: RegExp) => (typeof p[k] === "string" && re.test(p[k] as string) ? (p[k] as string) : undefined);
  const studio = s("studio", HOSTNAME);
  const token = s("token", TOKEN);
  const role = p.role === "viewer" || p.role === "dev" || p.role === "owner" ? p.role : undefined;
  if (p.v !== 1 || !studio || !token || !role) throw new Error("This invite is from a newer GlassGames: update ggd, then try the code again.");
  const tailnet = s("tailnet", /^[a-z0-9.-]{3,100}$/);
  const repo = s("repo", REPO);
  const share = s("share", SHARE);
  const game = typeof p.game === "string" ? p.game.replace(/[^\w .-]/g, "").slice(0, 60) : undefined;
  return { v: 1, studio, token, role, ...(tailnet ? { tailnet } : {}), ...(repo ? { repo } : {}), ...(share ? { share } : {}), ...(game ? { game } : {}) };
}

// ---------- glassgames.dev ----------

export interface InviteApi {
  put(id: string, box: string, revokeHash: string, ttl: number): Promise<{ expires: number }>;
  get(id: string): Promise<{ box: string; expires: number } | undefined>;
  revoke(id: string, revokeToken: string): Promise<void>;
}

export const INVITES_URL = "https://glassgames.dev/api/invites";

export function inviteApi(fetchFn: Fetch = realFetch, base = process.env.GLASSGAMES_INVITES_URL || INVITES_URL): InviteApi {
  const url = (id = "") => `${base.replace(/\/$/, "")}${id ? `/${id}` : ""}`;
  const fail = (status: number, what: string): never => {
    const why = status === 429 ? "too many tries a minute; wait a minute" : status === 409 ? "that code is taken" : `glassgames.dev answered ${status}`;
    throw Object.assign(new Error(`Couldn't ${what}: ${why}.`), { status });
  };
  const json = async (r: { text: () => Promise<string> }): Promise<Record<string, unknown>> => {
    try {
      return JSON.parse(await r.text()) as Record<string, unknown>;
    } catch {
      return {};
    }
  };
  return {
    async put(id, box, revokeHash, ttl) {
      // CloudFront signs the request on to the function, and for a POST that needs the body's hash from the sender.
      const body = JSON.stringify({ id, box, revokeHash, ttl });
      const r = await fetchFn(url(), { method: "POST", headers: { "content-type": "application/json", "x-amz-content-sha256": crypto.createHash("sha256").update(body).digest("hex") }, body });
      if (r.status !== 201) return fail(r.status, "save the invite");
      const j = await json(r);
      return { expires: typeof j.expires === "number" ? j.expires : Math.floor(Date.now() / 1000) + ttl };
    },
    async get(id) {
      const r = await fetchFn(url(id), { method: "GET", headers: {} });
      if (r.status === 404) return undefined;
      if (r.status !== 200) return fail(r.status, "look up the code");
      const j = await json(r);
      if (typeof j.box !== "string") throw new Error("Couldn't look up the code: glassgames.dev sent something unexpected.");
      return { box: j.box, expires: typeof j.expires === "number" ? j.expires : 0 };
    },
    async revoke(id, revokeToken) {
      const r = await fetchFn(url(id), { method: "DELETE", headers: { "x-revoke-token": revokeToken } });
      if (r.status !== 204 && r.status !== 404) fail(r.status, "revoke the invite");
    },
  };
}

/** What a code says, for the joiner to see before they go on: never the join token or the share link itself. */
export interface InvitePeek {
  code: string;
  studio: string;
  tailnet?: string;
  repo?: string;
  game?: string;
  role: Role;
  /** The code carries a Tailscale share link: the joiner is on another tailnet and accepts it in their browser. */
  share: boolean;
  /** Epoch seconds (0 when glassgames.dev didn't say). */
  expires: number;
}

/** Look a code up and open it, to show what it says (`ggd join CODE --peek`). Throws on a malformed, unknown or wrong code. */
export async function peekCode(input: string, api: InviteApi): Promise<InvitePeek> {
  const code = parseCode(input);
  if (!code) throw new Error("That isn't an invite code: it looks like XXXX-XXXX-XXXX-XXXX (16 letters and digits).");
  const box = await api.get(codeId(code));
  if (!box) throw new Error("That code isn't known: it may have expired, been used or been revoked. Ask your host for a new one.");
  const p = openInvite(code, box.box);
  return { code: formatCode(code), studio: p.studio, ...(p.tailnet ? { tailnet: p.tailnet } : {}), ...(p.repo ? { repo: p.repo } : {}), ...(p.game ? { game: p.game } : {}), role: p.role, share: Boolean(p.share), expires: box.expires };
}

// ---------- what the host keeps ----------

export interface CodeInvite {
  /** The code's id (its first 6 characters); the rest of the code isn't kept. */
  id: string;
  role: Role;
  /** sha256 of the join token, hex. */
  tokenHash: string;
  /** What deletes the box at glassgames.dev. */
  revokeToken: string;
  /** Epoch seconds. */
  created: number;
  expires: number;
  /** Set when a request on it was approved: a code lets one person or machine in. */
  used?: number;
}

export interface JoinRequest {
  id: string;
  /** The code invite it came on. */
  invite: string;
  kind: "person" | "machine";
  login?: string;
  name?: string;
  machine: string;
  /** A tagged machine's Tailscale node ID (StableID): what it is approved by. */
  nodeId?: string;
  os?: string;
  tags?: string[];
  /** Shown to the joiner and to the host: the same four characters on both sides. */
  check: string;
  /** Wrong check values given when approving: three turn the request down. */
  misses?: number;
  role: Role;
  /** Epoch seconds. */
  at: number;
  status: "waiting" | "approved" | "denied";
}

export interface JoinState {
  people: Record<string, Role>;
  devices?: Record<string, string>;
  /** Tagged machines let in one by one: Tailscale node ID to a key in people. */
  machines?: Record<string, string>;
  codes?: CodeInvite[];
  requests?: JoinRequest[];
  /** Keys the host set to Deny (src/host_tailnet.ts): a code doesn't get them in. */
  denied?: Record<string, number>;
}

export const hashToken = (t: string): string => crypto.createHash("sha256").update(t).digest("hex");
export const newToken = (): string => crypto.randomBytes(24).toString("base64url");
/** What deletes a box at glassgames.dev: 32 random bytes as hex; the service keeps the sha256 of the bytes. */
export const newRevoke = (): { token: string; hash: string } => {
  const b = crypto.randomBytes(32);
  return { token: b.toString("hex"), hash: crypto.createHash("sha256").update(b).digest("hex") };
};

/**
 * The people key a request is approved under: a person's login, or `machine:NAME-XXXXXX` for a tagged machine, where the
 * suffix comes from its node ID: two machines with one name are two keys, two requests and two check values (found in
 * review: keyed by name alone, a machine named like the real joiner's could have taken its place).
 */
export const requestKey = (r: Pick<JoinRequest, "kind" | "login" | "machine" | "nodeId">): string =>
  r.kind === "person" ? r.login!.toLowerCase() : `machine:${r.machine.toLowerCase()}-${crypto.createHash("sha256").update(r.nodeId ?? "").digest("hex").slice(0, 6)}`;

const RANK: Record<Role, number> = { viewer: 0, dev: 1, owner: 2 };

const ROLE_OK = (v: unknown): v is Role => v === "viewer" || v === "dev" || v === "owner";
const MACHINE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
const LOGIN = /^[\w.@+-]{1,100}$/;
export const NODE_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** Four characters from the token and who knocked: the joiner's screen and the host's request show the same. */
export const checkOf = (token: string, key: string): string => {
  const h = crypto.createHash("sha256").update(`${token}:${key}`).digest();
  return [...h.subarray(0, 4)].map((b) => CODE_ALPHABET[b % 32]).join("");
};

/** Kept invites and requests, with anything malformed dropped (a bad file lets fewer in, never more). */
export function cleanCodes(raw: unknown): CodeInvite[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return (raw as Record<string, unknown>[]).flatMap((c) =>
    c && typeof c.id === "string" && /^[0-9A-Z]{6}$/.test(c.id) && ROLE_OK(c.role) && typeof c.tokenHash === "string" && /^[0-9a-f]{64}$/.test(c.tokenHash) && typeof c.revokeToken === "string" && Number.isFinite(c.created) && Number.isFinite(c.expires)
      ? [{ id: c.id, role: c.role, tokenHash: c.tokenHash, revokeToken: c.revokeToken, created: c.created as number, expires: c.expires as number, ...(Number.isFinite(c.used) ? { used: c.used as number } : {}) }]
      : [],
  );
}

export function cleanRequests(raw: unknown): JoinRequest[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return (raw as Record<string, unknown>[]).flatMap((r) => {
    if (!r || typeof r.id !== "string" || typeof r.invite !== "string" || (r.kind !== "person" && r.kind !== "machine") || typeof r.machine !== "string" || !MACHINE.test(r.machine) || !ROLE_OK(r.role) || !Number.isFinite(r.at)) return [];
    if (r.status !== "waiting" && r.status !== "approved" && r.status !== "denied") return [];
    if (r.kind === "person" && (typeof r.login !== "string" || !LOGIN.test(r.login))) return [];
    const tags = Array.isArray(r.tags) ? r.tags.filter((t): t is string => typeof t === "string" && TS_TAG.test(t)) : undefined;
    if (r.kind === "machine" && (!tags?.length || typeof r.nodeId !== "string" || !NODE_ID.test(r.nodeId))) return [];
    if (typeof r.check !== "string" || !/^[0-9A-Z]{4}$/.test(r.check)) return [];
    return [{ id: r.id, invite: r.invite, kind: r.kind, machine: r.machine, role: r.role, at: r.at as number, status: r.status, check: r.check, ...(Number.isInteger(r.misses) ? { misses: r.misses as number } : {}), ...(typeof r.nodeId === "string" ? { nodeId: r.nodeId } : {}), ...(typeof r.login === "string" ? { login: r.login } : {}), ...(typeof r.name === "string" ? { name: r.name.slice(0, 80) } : {}), ...(typeof r.os === "string" ? { os: r.os.slice(0, 20) } : {}), ...(tags?.length ? { tags } : {}) }];
  });
}

/** Who knocked, as the studio's door learned it from Tailscale. */
export interface Knock {
  token: string;
  login?: string;
  name?: string;
  tags?: string[];
  machine: string;
  nodeId?: string;
  os?: string;
}

export type KnockAnswer = { status: "waiting" | "approved" | "denied"; role: Role; request: JoinRequest } | { status: "invalid" };

const MAX_REQUESTS = 50;
const PER_INVITE = 5;

/** A knock on the door with a code's token: a new waiting request, the answer already given, or invalid. */
export function knock<S extends JoinState>(s: S, k: Knock, now: number): { state: S; answer: KnockAnswer } {
  const h = hashToken(k.token);
  const inv = (s.codes ?? []).find((c) => crypto.timingSafeEqual(Buffer.from(c.tokenHash), Buffer.from(h)));
  const tags = (k.tags ?? []).map((t) => t.toLowerCase()).filter((t) => TS_TAG.test(t)).sort();
  const kind = tags.length ? "machine" : "person";
  if (!inv || !MACHINE.test(k.machine) || (kind === "person" && (!k.login || !LOGIN.test(k.login))) || (kind === "machine" && (!k.nodeId || !NODE_ID.test(k.nodeId)))) return { state: s, answer: { status: "invalid" } };
  const key = requestKey({ kind, login: k.login, machine: k.machine, nodeId: k.nodeId });
  const mine = (s.requests ?? []).find((r) => r.invite === inv.id && requestKey(r) === key);
  if (mine) return { state: s, answer: { status: mine.status, role: mine.role, request: mine } };
  // A used or expired code takes no new knocks; one person's answer above still stands.
  if (inv.used || inv.expires <= now || (s.requests ?? []).filter((r) => r.invite === inv.id).length >= PER_INVITE) return { state: s, answer: { status: "invalid" } };
  const request: JoinRequest = {
    id: `r${crypto.randomBytes(4).toString("hex")}`,
    invite: inv.id,
    kind,
    machine: k.machine,
    role: inv.role,
    at: now,
    status: "waiting",
    check: checkOf(k.token, key),
    ...(kind === "person" ? { login: k.login!, ...(k.name ? { name: k.name.replace(/[^\w .@+-]/g, "").slice(0, 80) } : {}) } : { tags, nodeId: k.nodeId! }),
    ...(k.os ? { os: k.os.replace(/[^\w .-]/g, "").slice(0, 20) } : {}),
  };
  const requests = [...(s.requests ?? []), request].slice(-MAX_REQUESTS);
  return { state: { ...s, requests }, answer: { status: "waiting", role: request.role, request } };
}

/** Approve a waiting request: they join with `role` (the invite's unless given), and its code is used up. */
export function approve<S extends JoinState>(s: S, id: string, now: number, role?: Role): { state: S; key: string; role: Role; note?: string } {
  const r = (s.requests ?? []).find((x) => x.id === id);
  if (!r) throw new Error(`No join request ${id.slice(0, 20)}: ggd host requests lists them.`);
  if (r.status !== "waiting") throw new Error(`That request was already ${r.status}.`);
  const code = (s.codes ?? []).find((c) => c.id === r.invite);
  if (!code || code.used || code.expires <= now) throw new Error("That request's code has expired or was used: make a new one with ggd host invite.");
  const give = role ?? r.role;
  // An answer never gives more than the code did: an owner is made by hand (ggd host people add LOGIN owner).
  if (RANK[give] > RANK[r.role]) throw new Error(`The code was for a ${r.role}: approve as ${r.role} or less, then change it by hand if you mean it (ggd host people add LOGIN ROLE).`);
  const key = requestKey(r);
  if (Object.hasOwn(s.denied ?? {}, key)) throw new Error(`${key} is set to Deny in the studio's tailnet list: allow them there first (it asks twice), then approve.`);
  if (Object.hasOwn(s.people, key) && s.people[key] !== give) throw new Error(`${key} is already a ${s.people[key]}: change that by hand (ggd host people add ${key} ROLE) rather than through a request.`);
  const people = { ...s.people, [key]: give };
  let machines = s.machines;
  let note: string | undefined;
  if (r.kind === "machine") {
    // This one machine, by its node ID: never its tags, which other machines can carry.
    const had = s.machines?.[r.nodeId!];
    if (had && had !== key) throw new Error(`That machine already comes in as ${had}.`);
    machines = { ...(s.machines ?? {}), [r.nodeId!]: key };
    note = `Only this machine (${r.machine}) comes in; other machines with its tags don't.`;
  }
  const requests = (s.requests ?? []).map((x) => (x.id === id ? { ...x, role: give, status: "approved" as const } : x));
  const codes = (s.codes ?? []).map((c) => (c.id === r.invite ? { ...c, used: now } : c));
  return { state: { ...s, people, ...(machines ? { machines } : {}), requests, codes }, key, role: give, ...(note ? { note } : {}) };
}

export function deny<S extends JoinState>(s: S, id: string): S {
  const r = (s.requests ?? []).find((x) => x.id === id);
  if (!r) throw new Error(`No join request ${id.slice(0, 20)}: ggd host requests lists them.`);
  if (r.status !== "waiting") throw new Error(`That request was already ${r.status}.`);
  return { ...s, requests: (s.requests ?? []).map((x) => (x.id === id ? { ...x, status: "denied" as const } : x)) };
}

/** Requests still waiting on a code that is still good. */
export const waiting = (s: JoinState, now: number): JoinRequest[] => (s.requests ?? []).filter((r) => r.status === "waiting" && (s.codes ?? []).some((c) => c.id === r.invite && !c.used && c.expires > now));
