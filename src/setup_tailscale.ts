// The tailnet policy `ggd setup` can add for the shared studio: the merge (pure) and the Tailscale API calls.
//
// The merge only ever ADDS. For each person it adds one grant, or one acl when the policy has acls and no grants (their login to the studio's tag on tcp:22) and one SSH
// rule (their login to the tag as the user "studio"), and the tag's owner if the tag has none. An entry that is already
// covered (the same login, tag and port or user, in any rule of the owner's) is left alone, so running it again adds
// nothing. Nothing of the owner's is removed, changed or reordered. The "marker" is the entry's own shape (one login,
// the studio's tag, tcp:22 or the user "studio"): Tailscale's policy has no free-text field on a grant or an SSH rule
// to carry a label, and an entry in this exact shape is what a re-run recognizes.
//
// The API (docs: https://tailscale.com/api, section "Policy file"; the same text is api.md in github.com/tailscale/tailscale
// at v1.58.0; the Go client github.com/tailscale/tailscale-client-go-v2 policyfile.go does the same calls):
//   GET  /api/v2/tailnet/{tailnet}/acl            the policy; the ETag response header names this version.
//                                                  "Accept: application/hujson" returns the text as it is, comments and all.
//   POST /api/v2/tailnet/{tailnet}/acl/validate   a JSON object body is checked as a hypothetical new policy; the policy is
//                                                  not changed. 200 with an empty body (or one without "message") is fine.
//   POST /api/v2/tailnet/{tailnet}/acl            sets the policy; "If-Match: <ETag>" refuses (412) if someone changed it since.
// Auth: "Authorization: Bearer <key>" (the docs show the key as a Bearer token or as the Basic username). "-" as the
// tailnet means the key's own tailnet. The key comes from a file the person names; it is never an argument, never in the
// environment, never printed.
//
// Device share invites (POST /api/v2/device/{id}/device-invites and friends) are in host_invite.ts, which shares this
// file's Fetch and key-file helpers.
import fs from "node:fs";
import path from "node:path";

export const TAILSCALE_API = "https://api.tailscale.com/api/v2";
export const POLICY_PAGE = "https://login.tailscale.com/admin/acls";
export const SSH_USER = "studio";

export interface PolicyWant {
  /** The tag the studio's machine advertises: required, the rules name it. */
  tag: string;
  /** Who the rules let in: Tailscale logins, or the tags of devices that count as a person (policySources). */
  sources: string[];
}

type Policy = Record<string, unknown>;
export interface Added {
  section: "tagOwners" | "grants" | "acls" | "ssh" | "tests";
  entry: unknown;
}

const arr = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : typeof v === "string" ? [v] : []);
const has = (list: string[], want: string): boolean => list.some((x) => x.toLowerCase() === want.toLowerCase());
const rules = (p: Policy, key: string): Record<string, unknown>[] => (Array.isArray(p[key]) ? (p[key] as unknown[]).filter((r): r is Record<string, unknown> => !!r && typeof r === "object") : []);

/** A destination's port part (after the last colon) covers 22: "*", "22", "20-25", or a list with one of those. */
const portCovers22 = (spec: string): boolean =>
  spec.split(",").some((p) => {
    const t = p.trim();
    if (t === "*" || t === "22") return true;
    const m = /^(\d+)-(\d+)$/.exec(t);
    return !!m && Number(m[1]) <= 22 && 22 <= Number(m[2]);
  });

/** Is `dst` the tag with a port part that covers 22 (tag:x:22, tag:x:*, tag:x:20-25, tag:x:22,80)? */
const dstCovers22 = (dst: string, tag: string): boolean => {
  const d = dst.toLowerCase();
  const t = `${tag.toLowerCase()}:`;
  return d.startsWith(t) && portCovers22(d.slice(t.length));
};

/** A grant that already lets `src` (a login or a device tag) reach `tag` on tcp:22. */
const grantCovers = (p: Policy, src: string, tag: string): boolean =>
  rules(p, "grants").some((g) => has(arr(g.src), src) && has(arr(g.dst), tag) && (arr(g.ip).includes("tcp:22") || arr(g.ip).includes("*")) && g.app === undefined && g.srcPosture === undefined);

/** An acl that already lets `src` reach `tag` on port 22 over TCP: action accept, proto absent or tcp, no posture condition. */
const aclCovers = (p: Policy, src: string, tag: string): boolean =>
  rules(p, "acls").some((r) => {
    const proto = r.proto === undefined ? "tcp" : String(r.proto).toLowerCase();
    return r.action === "accept" && (proto === "tcp" || proto === "6") && r.srcPosture === undefined && has(arr(r.src), src) && arr(r.dst).some((d) => dstCovers22(d, tag));
  });

/** An SSH rule that already lets `src` in to `tag` as the studio user. A "check" rule counts: the owner chose to re-authenticate, and that stands. */
const sshCovers = (p: Policy, src: string, tag: string): boolean => rules(p, "ssh").some((r) => (r.action === "accept" || r.action === "check") && has(arr(r.src), src) && has(arr(r.dst), tag) && arr(r.users).includes(SSH_USER));

/** A policy test that already expects `src` to reach `tag` on port 22. */
const testCovers = (p: Policy, src: string, tag: string): boolean => rules(p, "tests").some((t) => typeof t.src === "string" && t.src.toLowerCase() === src.toLowerCase() && has(arr(t.accept), `${tag}:22`));

/** The policy with what is missing added; never mutates the input, never removes anything. */
export function mergePolicy(policy: Policy, want: PolicyWant): { next: Policy; added: Added[] } {
  if (!/^tag:[a-z][a-z0-9-]{0,62}$/.test(want.tag)) throw new Error("the policy can only be merged for a tagged machine (hosting.tags in hub.json, or --tags tag:glassgames)");
  const next = JSON.parse(JSON.stringify(policy)) as Policy;
  const added: Added[] = [];
  const useAcls = Array.isArray(policy.acls) && !Array.isArray(policy.grants);
  const owners = next.tagOwners && typeof next.tagOwners === "object" && !Array.isArray(next.tagOwners) ? (next.tagOwners as Record<string, unknown>) : undefined;
  if (!owners || !Object.hasOwn(owners, want.tag)) {
    const entry = { [want.tag]: ["autogroup:admin"] };
    next.tagOwners = { ...(owners ?? {}), ...entry };
    added.push({ section: "tagOwners", entry });
  }
  for (const src of want.sources) {
    if (!grantCovers(policy, src, want.tag) && !aclCovers(policy, src, want.tag)) {
      // Match the policy's style: a policy of acls (and no grants) gets an acl, one with grants keeps getting grants.
      if (useAcls) {
        const entry = { action: "accept", src: [src], dst: [`${want.tag}:22`] };
        next.acls = [...rules(next, "acls"), entry];
        added.push({ section: "acls", entry });
      } else {
        const entry = { src: [src], dst: [want.tag], ip: ["tcp:22"] };
        next.grants = [...rules(next, "grants"), entry];
        added.push({ section: "grants", entry });
      }
      // A top-level "tests" array: saving the policy then fails if a later edit takes the access away.
      if (Array.isArray(next.tests) && !testCovers(next, src, want.tag)) {
        const entry = { src, accept: [`${want.tag}:22`] };
        next.tests = [...(next.tests as unknown[]), entry];
        added.push({ section: "tests", entry });
      }
    }
    if (!sshCovers(policy, src, want.tag)) {
      const entry = { action: "accept", src: [src], dst: [want.tag], users: [SSH_USER] };
      next.ssh = [...rules(next, "ssh"), entry];
      added.push({ section: "ssh", entry });
    }
  }
  return { next, added };
}

/** What the merge adds, as the lines of a diff. */
export const diffLines = (added: Added[]): string[] => added.map((a) => `+ ${a.section}: ${JSON.stringify(a.entry)}`);

// ---------- the API ----------

export type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => Promise<{ status: number; text: () => Promise<string>; headers: { get: (k: string) => string | null } }>;

/** The real network, with a time limit: a Tailscale API call that hangs must not hang a command or the service. */
export const realFetch: Fetch = (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(20_000) });

export interface Api {
  fetch: Fetch;
  /** The API key, as read from its file. */
  key: string;
  /** "-" is the key's own tailnet. */
  tailnet: string;
}

const TAILNET = /^(-|[A-Za-z0-9][A-Za-z0-9._@-]{0,100})$/;
const url = (a: Api, ...rest: string[]): string => {
  if (!TAILNET.test(a.tailnet)) throw new Error(`the tailnet name looks wrong: "${a.tailnet.slice(0, 40)}" (it is "-" for the key's own tailnet, or a name like example.com)`);
  return [`${TAILSCALE_API}/tailnet/${encodeURIComponent(a.tailnet)}`, ...rest].join("/");
};
const auth = (a: Api): Record<string, string> => ({ Authorization: `Bearer ${a.key}` });

/** Read a key from its file: the first line, trimmed. The file's contents are never shown, and an unreadable or empty one says only that. */
export function readKeyFile(file: string): string {
  let text: string;
  try {
    text = fs.readFileSync(path.resolve(file), "utf8");
  } catch {
    throw new Error(`can't read the Tailscale API key file ${file}`);
  }
  const key = (text.split("\n")[0] ?? "").trim();
  if (!key) throw new Error(`the Tailscale API key file ${file} is empty`);
  return key;
}

/** The mode bits of a key file looser than the owner's: a warning to show, or undefined. */
export function keyFileWarning(file: string, platform: NodeJS.Platform = process.platform): string | undefined {
  // Windows has no mode bits to read (every file reports 0666), so there is nothing true to say; ggd's own copies of a
  // key (host state) are locked to the user's account with icacls (private.ts).
  if (platform === "win32") return undefined;
  try {
    return fs.statSync(path.resolve(file)).mode & 0o077 ? `${file} can be read by other users: chmod 600 it` : undefined;
  } catch {
    return undefined;
  }
}

/** The policy as the API has it: its text and its ETag. */
export async function getPolicy(a: Api): Promise<{ text: string; etag: string }> {
  const r = await a.fetch(url(a, "acl"), { method: "GET", headers: { ...auth(a), Accept: "application/hujson" } });
  const text = await r.text();
  if (r.status !== 200) throw new Error(`Tailscale refused the policy read (HTTP ${r.status}${r.status === 401 || r.status === 403 ? ": the key may lack the policy_file scope, or have expired" : ""})`);
  const etag = r.headers.get("etag");
  if (!etag) throw new Error("Tailscale sent no ETag for the policy, so a safe update isn't possible");
  return { text, etag };
}

/** The policy text as an object, or undefined when it has comments or trailing commas (HuJSON): ggd would drop them on a write. */
export function parseStrictPolicy(text: string): Policy | undefined {
  try {
    const v = JSON.parse(text) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Policy) : undefined;
  } catch {
    return undefined;
  }
}

/** A policy body: an object goes as JSON, text (HuJSON, comments kept) goes as it is with its own content type. */
const bodyOf = (p: Policy | string): string => (typeof p === "string" ? p : JSON.stringify(p));
const contentType = (p: Policy | string): string => (typeof p === "string" ? "application/hujson" : "application/json");

/** Ask Tailscale to check a new policy without changing anything: undefined when it is fine, else its message. */
export async function validatePolicy(a: Api, next: Policy | string): Promise<string | undefined> {
  const r = await a.fetch(url(a, "acl", "validate"), { method: "POST", headers: { ...auth(a), "Content-Type": contentType(next) }, body: bodyOf(next) });
  const body = (await r.text()).trim();
  if (r.status !== 200) return `HTTP ${r.status}`;
  if (!body) return undefined;
  try {
    const j = JSON.parse(body) as { message?: unknown; data?: unknown };
    return typeof j.message === "string" && j.message ? `${j.message}${j.data ? ` ${JSON.stringify(j.data).slice(0, 400)}` : ""}` : undefined;
  } catch {
    return "an answer that isn't JSON";
  }
}

/** Set the policy, only if it is still the version `etag` names. */
export async function setPolicy(a: Api, next: Policy | string, etag: string): Promise<{ ok: boolean; message: string }> {
  const r = await a.fetch(url(a, "acl"), { method: "POST", headers: { ...auth(a), "Content-Type": contentType(next), Accept: "application/json", "If-Match": `"${etag.replace(/^W\//, "").replace(/"/g, "")}"` }, body: bodyOf(next) });
  await r.text();
  if (r.status === 200) return { ok: true, message: "set" };
  if (r.status === 412) return { ok: false, message: "the policy changed since it was read (someone else edited it): run setup again" };
  return { ok: false, message: `Tailscale refused it (HTTP ${r.status})` };
}
