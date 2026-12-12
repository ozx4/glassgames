// Work item ids: the same shape whatever provider holds the item. An id reaches CLIs, terminal escape strings, file
// names and URLs, so one strict check lives here and every consumer uses it.
//
//   task:<ULID>            an item in the hub's own task list (src/project/local.ts)
//   ion:<26 characters>    an Ion in GlassWitness (src/project/provider.ts)
//   <connector>:<item>     an item from a work connector (src/project/connector.ts): the connector's id from its
//                          manifest, then the item's own id, lowercase letters, digits, "." "_" "-"
//
// The hub puts a connector's name in front of its items' ids itself, so a connector can never hand out an id in
// another provider's namespace ("task:", "ion:"), and ids from two connectors never meet.
import crypto from "node:crypto";

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const TASK = /^task:[0-9A-HJKMNP-TV-Z]{26}$/;
const ION = /^ion:[0-9A-Z]{26}$/;
const EXTERNAL = /^([a-z][a-z0-9-]{1,23}):[a-z0-9][a-z0-9._-]{0,62}$/;
/** A connector's own id for an item. */
export const ITEM = /^[a-z0-9][a-z0-9._-]{0,62}$/;
/** A connector's id, as its manifest names it. */
export const CONNECTOR_ID = /^[a-z][a-z0-9-]{1,23}$/;
/** Names that already mean something in an id or a ref, so a connector can't take them. */
const RESERVED = new Set(["task", "ion", "repo", "phase", "parent", "kind", "by", "file", "card", "note", "host", "session"]);

/** True when `id` is a work item id of any provider. */
export function isWorkId(id: unknown): id is string {
  if (typeof id !== "string" || id.length > 100) return false;
  if (TASK.test(id) || ION.test(id)) return true;
  const m = EXTERNAL.exec(id);
  return !!m && !RESERVED.has(m[1]);
}

/** True for a GlassWitness Ion id. */
export const isIonId = (id: unknown): id is string => typeof id === "string" && ION.test(id);
/** True for an id in the hub's own task list. */
export const isTaskId = (id: unknown): id is string => typeof id === "string" && TASK.test(id);
/** True for a name a connector may be called. */
export const isConnectorId = (id: unknown): id is string => typeof id === "string" && CONNECTOR_ID.test(id) && !RESERVED.has(id);

/** A connector's item id as the hub knows it. */
export function externalId(connector: string, item: string): string {
  if (!isConnectorId(connector) || !ITEM.test(item)) throw new Error("not a connector item id");
  return `${connector}:${item}`;
}

/** The item's own id, to send back to the connector that holds it; undefined when `id` isn't that connector's. */
export function itemOf(connector: string, id: string): string | undefined {
  return id.startsWith(`${connector}:`) && isWorkId(id) ? id.slice(connector.length + 1) : undefined;
}

/**
 * A file name for an id: only letters, digits and "._-", the same id always the same name and two ids never one.
 * (An Ion keeps the bare name it has always had: its 26 characters can't contain "_".)
 */
export function workIdFile(id: string): string {
  if (!isWorkId(id)) throw new Error("not a work item id");
  return id.startsWith("ion:") ? id.slice(4) : id.replace(":", "_");
}

/** The tail of an id, for naming an item by its last few characters. */
export const idTail = (id: string): string => id.slice(id.indexOf(":") + 1);

let lastTime = 0;
let lastRandom = Buffer.alloc(10);
/** A new ULID: 48 bits of milliseconds, then 80 random bits, in Crockford's base32; ids made in one millisecond still sort in order. */
export function ulid(now = Date.now()): string {
  if (now <= lastTime) {
    now = lastTime;
    // Add one to the 80-bit number, carrying (a Buffer wraps at 256, so look at the stored byte).
    for (let i = 9; i >= 0; i--) {
      lastRandom[i] = (lastRandom[i] + 1) & 255;
      if (lastRandom[i] !== 0) break;
    }
  } else {
    lastTime = now;
    lastRandom = crypto.randomBytes(10);
  }
  let out = "";
  for (let i = 9; i >= 0; i--) out += CROCKFORD[Math.floor(now / 32 ** i) % 32];
  let bits = 0n;
  for (const b of lastRandom) bits = (bits << 8n) | BigInt(b);
  for (let i = 15; i >= 0; i--) out += CROCKFORD[Number((bits >> BigInt(i * 5)) & 31n)];
  return out;
}

export const newTaskId = (): string => `task:${ulid()}`;
