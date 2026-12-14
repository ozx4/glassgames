// Who is asking. The hub never believes anything the request says about who sent it: no header, cookie or query
// names a person. It asks Tailscale who owns the address the connection came from (`tailscale whois`), and looks
// that login up in hub.json. A tagged device has no login of its own: it is refused unless hub.json's devices claims
// every tag it carries for one person, and a person who claims devices is known only on them.
import { execFile, execFileSync } from "node:child_process";
import net from "node:net";
import type { HubConfig, Role } from "./config.ts";

export interface Person {
  login: string;
  name: string;
  role: Role;
  via: "local" | "tailscale";
}

export interface WhoisAnswer {
  login?: string;
  name?: string;
  tags?: string[];
  /** The machine's Tailscale node ID (StableID), its name and its OS: what a join request shows and approves. */
  nodeId?: string;
  machine?: string;
  os?: string;
}

export type Whois = (addr: string) => Promise<WhoisAnswer | undefined>;
export type Identify = (remoteAddress: string | undefined) => Promise<Person | undefined>;

/** Ask the local tailscaled who owns an address. */
export function tailscaleWhois(bin = process.env.TAILSCALE_BIN ?? "tailscale"): Whois {
  return (addr) =>
    new Promise((resolve) => {
      execFile(bin, ["whois", "--json", addr], { timeout: 3000, maxBuffer: 1 << 20 }, (err, stdout) => {
        if (err) return resolve(undefined);
        try {
          const d = JSON.parse(stdout) as { UserProfile?: { LoginName?: string; DisplayName?: string }; Node?: { Tags?: string[]; StableID?: string; ComputedName?: string; Name?: string; Hostinfo?: { OS?: string; Hostname?: string } } };
          const n = d.Node;
          const machine = n?.ComputedName || n?.Hostinfo?.Hostname || n?.Name?.split(".")[0];
          resolve({ login: d.UserProfile?.LoginName, name: d.UserProfile?.DisplayName, tags: n?.Tags ?? [], ...(n?.StableID ? { nodeId: n.StableID } : {}), ...(machine ? { machine } : {}), ...(n?.Hostinfo?.OS ? { os: n.Hostinfo.OS } : {}) });
        } catch {
          resolve(undefined);
        }
      });
    });
}

const LOOPBACK = new Set(["127.0.0.1", "::1"]);

/** The plain IP of a socket's remote address (`::ffff:1.2.3.4` becomes `1.2.3.4`), or undefined. */
export function plainAddress(addr: string | undefined): string | undefined {
  if (!addr) return undefined;
  const a = addr.startsWith("::ffff:") && net.isIPv4(addr.slice(7)) ? addr.slice(7) : addr;
  return net.isIP(a) ? a : undefined;
}

const CACHE_MAX = 1000;

export interface IdentifyOptions {
  now?: () => number;
  /** This machine's own tailnet addresses. A connection from one of them is a program here, not a person. */
  selfAddresses?: ReadonlySet<string>;
}

export function makeIdentify(cfg: Pick<HubConfig, "localOwner" | "people" | "devices" | "machines">, whois: Whois, opts: IdentifyOptions = {}): Identify & { cacheSize(): number } {
  const now = opts.now ?? Date.now;
  const self = opts.selfAddresses ?? new Set<string>();
  const devices = cfg.devices ?? {};
  // The people who claim devices: their login alone, on an untagged device, doesn't let them in.
  const onDevicesOnly = new Set(Object.values(devices));
  // One answer per address, shared by concurrent requests, so a burst never starts more than one whois.
  const cache = new Map<string, { until: number; person: Promise<Person | undefined> }>();
  const sweep = () => {
    const t = now();
    for (const [k, v] of cache) if (v.until <= t) cache.delete(k);
    // Still full: drop the oldest, leaving room for the one about to be added.
    for (const k of cache.keys()) {
      if (cache.size < CACHE_MAX) break;
      cache.delete(k);
    }
  };
  const lookup = async (addr: string): Promise<Person | undefined> => {
    const who = await whois(addr);
    if (!who) return undefined;
    const tags = (who.tags ?? []).map((t) => t.toLowerCase());
    // A machine the host approved by itself (its join request): this node, whatever its tags say.
    const machineKey = who.nodeId && cfg.machines && Object.hasOwn(cfg.machines, who.nodeId) ? cfg.machines[who.nodeId] : undefined;
    if (machineKey && Object.hasOwn(cfg.people, machineKey)) return { login: machineKey, name: who.machine || machineKey, role: cfg.people[machineKey], via: "tailscale" };
    if (tags.length > 0) {
      // Every tag claimed, all by the same person: a tag nobody claims (tag:server) means a device that isn't theirs alone.
      const owners = new Set(tags.map((t) => (Object.hasOwn(devices, t) ? devices[t] : "")));
      const [key] = owners;
      if (owners.size !== 1 || !key || !Object.hasOwn(cfg.people, key)) return undefined;
      return { login: key, name: key, role: cfg.people[key], via: "tailscale" };
    }
    if (!who.login) return undefined;
    const key = who.login.toLowerCase();
    if (!Object.hasOwn(cfg.people, key) || onDevicesOnly.has(key)) return undefined;
    const role = cfg.people[key];
    return { login: who.login, name: who.name || who.login, role, via: "tailscale" };
  };
  const identify: Identify = async (remoteAddress) => {
    const addr = plainAddress(remoteAddress);
    if (!addr) return undefined;
    if (LOOPBACK.has(addr) || addr.startsWith("127.")) {
      return cfg.localOwner ? { login: "local", name: "This computer", role: "owner", via: "local" } : undefined;
    }
    if (self.has(addr)) return undefined;
    const hit = cache.get(addr);
    if (hit && hit.until > now()) return hit.person;
    if (cache.size >= CACHE_MAX) sweep();
    const person = lookup(addr);
    // Known people for a minute, refusals for ten seconds, so a newly added person gets in quickly.
    const entry = { until: now() + 10_000, person };
    cache.set(addr, entry);
    person.then(
      (p) => p && (entry.until = now() + 60_000),
      () => cache.get(addr) === entry && cache.delete(addr),
    );
    return person;
  };
  return Object.assign(identify, { cacheSize: () => cache.size });
}

/**
 * This machine's own tailnet addresses (`tailscale ip`). A connection from one of them is a program on this machine, not
 * a person: the shared studio's machine belongs to whoever signed it in, so Tailscale names its own addresses as them.
 * Empty when they can't be learned: callers fail closed then.
 */
export function tailnetSelf(): Set<string> {
  try {
    const out = execFileSync(process.env.TAILSCALE_BIN ?? "tailscale", ["ip"], { timeout: 3000, encoding: "utf8" });
    return new Set(out.split(/\s+/).map((a) => plainAddress(a)).filter((a): a is string => !!a));
  } catch {
    return new Set();
  }
}
