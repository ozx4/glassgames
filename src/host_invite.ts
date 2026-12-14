// Invite links for the shared studio: a host brings a co-dev in with one command, and the co-dev joins with one line.
//
// The share half is Tailscale's device-invite API (its public OpenAPI spec; Bearer auth with a user API key, which an
// OAuth client's token is not allowed to use for this):
//   POST   /api/v2/device/{deviceId}/device-invites   body [{"multiUse":false,"allowExitNode":false,"email":"x@y"}]
//                                                      (no email: nothing is sent, only the link comes back)
//                                                      answers [{ id, inviteUrl: "https://login.tailscale.com/admin/invite/<code>", ... }]
//   GET    /api/v2/device-invites/{id}                 { id, accepted, acceptedBy?: { id, loginName } }
//   DELETE /api/v2/device-invites/{id}                 revokes it
// `deviceId` is the studio node's stable ID (`Self.ID` in `tailscale status --json`).
//
// The host state keeps each invite as pending ({ id, role, email?, github?, created }) and the PATH of the key file (never
// the key). `checkInvites` reads each pending invite once; an accepted one adds `acceptedBy.loginName` to the people with
// the invite's role, drops the pending entry, and applies the change through the caller's `apply` (host.ts's
// applyPeople: it restarts a running container, which ends every session). The supervisor runs `inviteTick` every
// minute, which checks at most every two minutes and never throws.
import { atLeast } from "./config.ts";
import { validLogin } from "./host_core.ts";
import { firstLine } from "./host_run.ts";
import { readState, writeState, type HostState, type PendingInvite, withStateLock } from "./host_state.ts";
import { keyFileWarning, readKeyFile, TAILSCALE_API, type Fetch } from "./setup_tailscale.ts";

/** The only invite link accepted anywhere: Tailscale's own invite page. */
export const INVITE_URL = /^https:\/\/login\.tailscale\.com\/admin\/invite\/[A-Za-z0-9_-]{4,200}$/;
const ID = /^[A-Za-z0-9_-]{1,100}$/;
const EMAIL = /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,200}$/;
/** The supervisor reads pending invites at most this often. */
export const INVITE_CHECK_MS = 120_000;

export const validInviteId = (id: string): string => {
  if (!ID.test(id)) throw new Error(`"${id.slice(0, 40)}" isn't an invite id (ggd host invite list)`);
  return id;
};

export const validEmail = (e: string): string => {
  if (!EMAIL.test(e)) throw new Error(`--email: "${e.slice(0, 60)}" isn't an email address`);
  return e;
};

// ---------- the API ----------

export interface Auth {
  fetch: Fetch;
  key: string;
}

async function call(a: Auth, method: string, url: string, body?: string): Promise<{ status: number; text: string }> {
  try {
    const r = await a.fetch(url, { method, headers: { Authorization: `Bearer ${a.key}`, Accept: "application/json", ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body } : {}) });
    return { status: r.status, text: await r.text() };
  } catch (e) {
    throw new Error(`Tailscale didn't answer (${firstLine((e as Error).message) || "no connection"})`);
  }
}

const refused = (what: string, status: number): Error =>
  new Error(`Tailscale refused ${what} (HTTP ${status}${status === 401 || status === 403 ? ": it needs a user API key that hasn't expired; an OAuth client's token can't make or read device invites" : ""})`);

const inviteUrl = (id: string): string => `${TAILSCALE_API}/device-invites/${encodeURIComponent(id)}`;

/** A single-use invite for the device: its id and the link to send. */
export async function createDeviceInvite(a: Auth, deviceId: string, email?: string): Promise<{ id: string; url: string }> {
  const r = await call(a, "POST", `${TAILSCALE_API}/device/${encodeURIComponent(deviceId)}/device-invites`, JSON.stringify([{ multiUse: false, allowExitNode: false, ...(email ? { email } : {}) }]));
  if (r.status !== 200 && r.status !== 201) throw refused("the invite", r.status);
  let first: { id?: unknown; inviteUrl?: unknown } | undefined;
  try {
    const j = JSON.parse(r.text) as unknown;
    first = Array.isArray(j) ? (j[0] as typeof first) : undefined;
  } catch {
    // reported below
  }
  if (!first || typeof first.id !== "string" || !ID.test(first.id) || typeof first.inviteUrl !== "string" || !INVITE_URL.test(first.inviteUrl))
    throw new Error("Tailscale's answer wasn't an invite (no id, or a link that isn't Tailscale's invite page): nothing was recorded; look in the admin console (Machines) for a stray invite");
  return { id: first.id, url: first.inviteUrl };
}

export interface InviteView {
  /** Tailscale no longer knows it (revoked or expired). */
  gone: boolean;
  accepted: boolean;
  loginName?: string;
}

export async function getDeviceInvite(a: Auth, id: string): Promise<InviteView> {
  const r = await call(a, "GET", inviteUrl(id));
  if (r.status === 404) return { gone: true, accepted: false };
  if (r.status !== 200) throw refused(`the read of invite ${id}`, r.status);
  try {
    const j = JSON.parse(r.text) as { accepted?: unknown; acceptedBy?: { loginName?: unknown } };
    const login = j.acceptedBy?.loginName;
    return { gone: false, accepted: j.accepted === true, ...(typeof login === "string" ? { loginName: login } : {}) };
  } catch {
    throw new Error(`Tailscale's answer for invite ${id} wasn't JSON`);
  }
}

/** The device's own invite list (used when the invite's own read says 404): the invite in it, if it is listed. */
export async function findListedInvite(a: Auth, deviceId: string, id: string): Promise<InviteView | undefined> {
  const r = await call(a, "GET", `${TAILSCALE_API}/device/${encodeURIComponent(deviceId)}/device-invites`);
  if (r.status !== 200) return undefined;
  try {
    const list = JSON.parse(r.text) as { id?: unknown; accepted?: unknown; acceptedBy?: { loginName?: unknown } }[];
    const hit = Array.isArray(list) ? list.find((i) => i && i.id === id) : undefined;
    if (!hit) return undefined;
    const login = hit.acceptedBy?.loginName;
    return { gone: false, accepted: hit.accepted === true, ...(typeof login === "string" ? { loginName: login } : {}) };
  } catch {
    return undefined;
  }
}

export async function revokeDeviceInvite(a: Auth, id: string): Promise<void> {
  const r = await call(a, "DELETE", inviteUrl(id));
  if (r.status !== 200 && r.status !== 204 && r.status !== 404) throw refused(`the revoke of invite ${id}`, r.status);
}

// ---------- the host state ----------

/** The key to use: the file just given, else the kept one. Its path, its key, and a warning when others can read it. */
export function keyFor(s: HostState, given?: string, resolve: (p: string) => string = (p) => p): { file: string; key: string; warn?: string } {
  const file = given ? resolve(given) : s.apiKeyFile;
  if (!file) throw new Error("a Tailscale user API key file is needed: --tailscale-api-key-file PATH (make a key at https://login.tailscale.com/admin/settings/keys; an OAuth client can't make device invites)");
  const warn = keyFileWarning(file);
  return { file, key: readKeyFile(file), ...(warn ? { warn } : {}) };
}

/** Keep a new pending invite (and the key file's path), re-reading the state first: the service writes it too. */
export function recordInvite(dir: string, inv: PendingInvite, apiKeyFile: string): void {
  withStateLock(dir, () => {
    const s = readState(dir);
    writeState(dir, { ...s, apiKeyFile, invites: [...(s.invites ?? []).filter((i) => i.id !== inv.id), inv] });
  });
}

export function dropInvite(dir: string, id: string): boolean {
  return withStateLock(dir, () => {
    const s = readState(dir);
    const rest = (s.invites ?? []).filter((i) => i.id !== id);
    if (rest.length === (s.invites ?? []).length) return false;
    const { invites: _gone, ...others } = s;
    writeState(dir, { ...others, ...(rest.length ? { invites: rest } : {}) });
    return true;
  });
}

export const describeInvite = (i: PendingInvite): string =>
  `${i.id}\t${i.role}${i.email ? `\t${i.email}` : ""}${i.github ? `\tgithub ${i.github}` : ""}\tsent ${i.created.slice(0, 16).replace("T", " ") || "?"}${i.unknownSince ? `\tTailscale doesn't know this invite anymore (no longer checked after 7 days): ggd host invite revoke ${i.id} drops it` : ""}`;

/** Change one pending entry in place (re-reading the state first). */
function patchInvite(dir: string, id: string, f: (i: PendingInvite) => PendingInvite): void {
  withStateLock(dir, () => {
    const s = readState(dir);
    if (!s.invites?.some((i) => i.id === id)) return;
    writeState(dir, { ...s, invites: s.invites.map((i) => (i.id === id ? f(i) : i)) });
  });
}

// ---------- acceptance ----------

export interface CheckDeps {
  dir: string;
  fetch: Fetch;
  /** Put the people in the container's config and restart a running container (host.ts's applyPeople). */
  apply: (s: HostState) => Promise<unknown>;
  log: (line: string) => void;
  now?: () => number;
}

const printable = (s: string): boolean => !/[\x00-\x1f\x7f]/.test(s);

/** An invite Tailscale hasn't known for this long is no longer asked about (it stays listed until revoked). */
export const UNKNOWN_GIVE_UP_MS = 7 * 24 * 3600_000;

/**
 * Read each pending invite once. An accepted one adds its login with the invite's role (never lowering a role the person
 * has), drops the pending entry and applies it. A login that fails `validLogin` is refused (the entry is dropped, nobody
 * is added). API failures are one line each pass. Only when invites are pending and a key file is kept. Throws only when
 * the key file can't be read.
 */
export async function checkInvites(c: CheckDeps): Promise<{ checked: number; accepted: string[]; failed: boolean }> {
  const start = readState(c.dir);
  const out = { checked: 0, accepted: [] as string[], failed: false };
  if (!start.invites?.length || !start.apiKeyFile) return out;
  const api: Auth = { fetch: c.fetch, key: readKeyFile(start.apiKeyFile) };
  const errors: string[] = [];
  const now = (c.now ?? Date.now)();
  for (const inv of start.invites) {
    if (inv.unknownSince && now - Date.parse(inv.unknownSince) > UNKNOWN_GIVE_UP_MS) continue;
    out.checked++;
    let got: InviteView;
    try {
      got = await getDeviceInvite(api, inv.id);
    } catch (e) {
      errors.push(firstLine((e as Error).message));
      continue;
    }
    if (got.gone) {
      // A 404 may be a deleted accepted invite, a revoked one, or a key from another tailnet: look in the device's list, else keep it and say so once.
      let listed: InviteView | undefined;
      try {
        listed = inv.device ? await findListedInvite(api, inv.device, inv.id) : undefined;
      } catch {
        listed = undefined;
      }
      if (!listed) {
        if (!inv.unknownSince) {
          patchInvite(c.dir, inv.id, (i) => ({ ...i, unknownSince: new Date((c.now ?? Date.now)()).toISOString() }));
          c.log(`invites: Tailscale doesn't know invite ${inv.id} (${inv.role}) anymore: it may be revoked, or the key is for another tailnet. It stays pending: ggd host invite revoke ${inv.id} drops it`);
        }
        continue;
      }
      got = listed;
    }
    if (!got.accepted) {
      if (inv.unknownSince) patchInvite(c.dir, inv.id, ({ unknownSince: _u, ...i }) => i);
      continue;
    }
    // Accepted but Tailscale names nobody (yet): keep it and look again.
    if (got.loginName === undefined) continue;
    let login: string | undefined;
    try {
      login = validLogin(got.loginName);
      if (!printable(login)) throw new Error("unprintable");
    } catch {
      login = undefined;
    }
    // Read, changed and written with the state locked: a knock or a removal meanwhile isn't undone.
    const accepted = withStateLock(c.dir, () => {
      const s = readState(c.dir);
      const { invites: _all, ...others } = s;
      const rest = (s.invites ?? []).filter((i) => i.id !== inv.id);
      const keep = rest.length ? { invites: rest } : {};
      if (!login) {
        writeState(c.dir, { ...others, ...keep });
        return undefined;
      }
      const had = s.people[login];
      const people = { ...s.people, [login]: had && atLeast(had, inv.role) ? had : inv.role };
      const next: HostState = { ...others, people, ...keep, policyDue: true };
      writeState(c.dir, next);
      return { next, had, people };
    });
    if (!login || !accepted) {
      c.log(`invites: invite ${inv.id} was accepted by ${JSON.stringify((got.loginName ?? "").slice(0, 60))}, which isn't a login ggd can list: nobody was added (ggd host people add LOGIN ${inv.role})`);
      continue;
    }
    const { next, had, people } = accepted;
    out.accepted.push(login);
    c.log(`invites: ${login} accepted the invite and may join as ${people[login]}${had && people[login] === had && had !== inv.role ? ` (they already had ${had})` : ""}; the tailnet policy may need them: ggd host status prints the lines`);
    if (inv.email && inv.email.toLowerCase() !== login) c.log(`invites: warning: the invite was for ${inv.email} but ${login} accepted it (logins and emails can differ, but check that this is the right person; a forwarded link lets whoever holds it in)`);
    try {
      await c.apply(next);
    } catch (e) {
      c.log(`invites: ${login} is saved but not applied yet (${firstLine((e as Error).message)}): ggd host up applies it`);
    }
  }
  if (errors.length) {
    out.failed = true;
    c.log(`invites: couldn't read ${errors.length} pending invite${errors.length === 1 ? "" : "s"}: ${errors[0]}`);
  }
  return out;
}

export interface TickDeps extends CheckDeps {
  now: () => number;
  /** When it last looked, and the last complaint (the same one every two minutes is one line). */
  memo: { at?: number; note?: string };
}

/** The supervisor's look at the invites: only when some are pending and a key file is kept, at most every two minutes. Never throws. */
export async function inviteTick(d: TickDeps): Promise<void> {
  try {
    const s = readState(d.dir);
    if (!s.invites?.length || !s.apiKeyFile) return;
    if (d.memo.at !== undefined && d.now() - d.memo.at < INVITE_CHECK_MS) return;
    d.memo.at = d.now();
    let complained = false;
    const say = (l: string): void => {
      const complaint = /^invites: couldn't/.test(l);
      if (complaint && l === d.memo.note) return void (complained = true);
      if (complaint) (d.memo.note = l), (complained = true);
      d.log(l);
    };
    await checkInvites({ ...d, log: say });
    if (!complained) d.memo.note = undefined;
  } catch (e) {
    const line = `invites: check failed: ${firstLine((e as Error).message)}`;
    if (line !== d.memo.note) d.log(line);
    d.memo.note = line;
  }
}
