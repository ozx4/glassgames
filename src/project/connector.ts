// A work connector as the project's work: an executable the hub's owner installs and trusts (docs/spec/work-connectors.md).
// The hub starts it once per job with one `start` line on its stdin and reads JSON lines back, as OpenConnectors
// do. There is no container here: it runs as the owner, so installing one is giving it the owner's
// access. What the hub does bound is the job: a minimal environment, no shell, a wall clock, a line cap, and every id
// and text that comes back checked before anyone sees it.
import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ConnectorSettings } from "../config.ts";
import { packaged } from "../self.ts";
import { externalId, isWorkId, itemOf, ITEM } from "./ids.ts";
import { cleanIon, loginName, REF, STATES, tidy, tree, Unavailable, type Ion, type State, type WorkProvider } from "./provider.ts";
import { COMMANDS, configErrors, DEFAULT_TIMEOUT_S, depthOf, encodeStart, FrameReader, MAX_DEPTH, MAX_LINE, MIN_SECRET, PROTOCOL, parseManifest, READ_ONLY, redact, redactEdges, redactValue, secretsOf, type Command, type ConnectorFrame, type Manifest, type ReadEvent, type StartFrame } from "./connector_protocol.ts";

/** A job that failed: what the connector said (or the hub saw), and whether trying a read again is worth it. */
export class ConnectorError extends Error {
  readonly retryable: boolean;
  readonly code?: string;
  constructor(message: string, opts: { retryable?: boolean; code?: string } = {}) {
    super(message);
    this.retryable = opts.retryable ?? false;
    if (opts.code) this.code = opts.code;
  }
}

export interface HostOptions {
  /** Between SIGTERM and SIGKILL. */
  graceMs?: number;
  /** Before the first retry of a read; it doubles. */
  retryBaseMs?: number;
  /** The most output (bytes) one job may write before it is stopped. */
  maxOutput?: number;
  /** Jobs at once; the rest wait. */
  maxRunning?: number;
}

const KEEP_LOG = 100;
const STDERR_WINDOW = 64 << 10;
const STDERR_KEEP = 600;
const RETRIES = 2;
/** After the connector exits, how long its output may take to close (something it left running can hold it open). */
const EXIT_GRACE_MS = 1000;
const BASE_PATH = ["/usr/local/bin", "/opt/homebrew/bin", "/usr/bin", "/bin"];
const MAX_MANIFEST = 64 << 10;
const MAX_CREDENTIAL = 4096;
const ISO = /^\d{4}-\d{2}-\d{2}T[\d:.]+(Z|[+-]\d{2}:\d{2})$/;

export class ConnectorHost {
  readonly manifest: Manifest;
  readonly dir: string;
  readonly log: { at: string; level: string; msg: string }[] = [];
  readonly #settings: ConnectorSettings;
  readonly #o: Required<HostOptions>;
  #running = 0;
  readonly #waiting: (() => void)[] = [];

  /** Reads and checks the manifest and the config now, so a wrong setup fails when the hub starts, with a clear line. */
  constructor(settings: ConnectorSettings, opts: HostOptions = {}) {
    this.#settings = settings;
    this.#o = { graceMs: 5_000, retryBaseMs: 500, maxOutput: 16 << 20, maxRunning: 4, ...opts };
    try {
      this.dir = fs.realpathSync(settings.dir);
    } catch {
      throw new Unavailable("the work connector's folder (work.connector.dir) isn't there");
    }
    const file = path.join(this.dir, "connector.json");
    try {
      if (fs.statSync(file).size > MAX_MANIFEST) throw new Error("connector.json is too large");
      this.manifest = parseManifest(fs.readFileSync(file, "utf8"));
    } catch (e) {
      // Said without the folder's path: this line can be shown to people on the hub.
      const code = (e as NodeJS.ErrnoException).code;
      throw new Unavailable(`the work connector has no usable connector.json: ${code ? `can't read it (${code})` : (e as Error).message}`.slice(0, 400));
    }
    const bad = configErrors(this.manifest.config_schema, settings.config);
    if (bad.length) throw new Unavailable(`work.connector.config for ${this.manifest.name}: ${bad.join("; ")}`);
    const declared = new Set((this.manifest.credentials ?? []).map((c) => c.name));
    for (const name of Object.keys(settings.credentials)) if (!declared.has(name)) throw new Unavailable(`work.connector.credentials.${name}: ${this.manifest.name} doesn't take a credential by that name`);
    // Fails now if the entry point isn't a file inside the connector's folder.
    this.#launch();
  }

  /** Whether the connector implements `command`. */
  has(command: Command): boolean {
    return command === "spec" || this.manifest.commands[command] !== undefined;
  }

  /** Run one command; resolves with the result frame's fields. A read that failed in a way worth repeating is run again. */
  async run(command: Command, input: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    if (!(COMMANDS as readonly string[]).includes(command) || !this.has(command)) throw new ConnectorError(`${this.manifest.name} doesn't do "${command}"`);
    let delay = this.#o.retryBaseMs;
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.#slot(() => this.#once(command, input));
      } catch (e) {
        // Writes are never run twice: the first may have gone through.
        if (!(e instanceof ConnectorError) || !e.retryable || !READ_ONLY.has(command) || attempt >= RETRIES) throw e;
        await new Promise((r) => setTimeout(r, delay));
        delay *= 2;
      }
    }
  }

  async #slot<T>(fn: () => Promise<T>): Promise<T> {
    // A freed slot is handed straight to the next waiter (still counted), so a newcomer can't slip in between.
    if (this.#running >= this.#o.maxRunning) await new Promise<void>((r) => this.#waiting.push(r));
    else this.#running++;
    try {
      return await fn();
    } finally {
      const next = this.#waiting.shift();
      if (next) next();
      else this.#running--;
    }
  }

  /**
   * What to start: Node, or a file inside the connector's folder. Never a shell. Node is the hub's own when it runs from
   * source; a packaged hub is a single executable, not a Node, so then it's the first `node` in the owner's
   * pathDirs or the system's folders.
   */
  #launch(): { cmd: string; args: string[] } {
    const [first, ...args] = this.manifest.entry;
    if (first === "node") {
      if (!packaged) return { cmd: process.execPath, args };
      const node = [...this.#settings.pathDirs, ...BASE_PATH].map((d) => path.join(d, "node")).find(isProgram);
      if (!node) throw new Unavailable("this work connector runs on Node: install Node, or add its folder to work.connector.pathDirs");
      return { cmd: node, args };
    }
    const file = path.resolve(this.dir, first);
    let real: string;
    try {
      real = fs.realpathSync(file);
      if (!fs.statSync(real).isFile()) throw new Error("not a file");
    } catch {
      throw new Unavailable(`the work connector's entry ${first} isn't a file in its folder`);
    }
    if (!real.startsWith(this.dir + path.sep)) throw new Unavailable(`the work connector's entry ${first} leaves its folder`);
    return { cmd: real, args };
  }

  /** Almost nothing: where to find programs, a home (for tools that sign in on their own), a language and a temp folder. */
  #env(): NodeJS.ProcessEnv {
    return {
      // The owner's folders first (they chose them), then the hub's own node, then the system's.
      PATH: [...this.#settings.pathDirs, ...(packaged ? [] : [path.dirname(process.execPath)]), ...BASE_PATH].join(path.delimiter),
      HOME: os.homedir(),
      LANG: "C.UTF-8",
      TMPDIR: os.tmpdir(),
    };
  }

  /** The credentials the manifest names and hub.json binds, read now: from the hub's environment or a file only its owner reads. */
  #credentials(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const c of this.manifest.credentials ?? []) {
      const src = this.#settings.credentials[c.name];
      let v: string | undefined;
      if (src && "env" in src) v = process.env[src.env];
      else if (src) v = readSecret(src.file);
      if (v === undefined || v === "") {
        if (c.required) throw new ConnectorError(`credential ${c.name} isn't set (work.connector.credentials.${c.name})`);
        continue;
      }
      if (v.length < MIN_SECRET || v.length > MAX_CREDENTIAL || /[\p{Cc}]/u.test(v)) throw new ConnectorError(`credential ${c.name} must be ${MIN_SECRET} to ${MAX_CREDENTIAL} plain characters`);
      out[c.name] = v;
    }
    return out;
  }

  #note(level: string, msg: string, secrets: string[]): void {
    this.log.push({ at: new Date().toISOString(), level, msg: tidy(redact(msg, secrets), 500) });
    if (this.log.length > KEEP_LOG) this.log.shift();
  }

  #once(command: Command, input: Record<string, unknown>): Promise<Record<string, unknown>> {
    const credentials = this.#credentials();
    const secrets = secretsOf(credentials);
    const limit = command === "spec" ? DEFAULT_TIMEOUT_S : (this.manifest.commands[command]?.timeout_s ?? DEFAULT_TIMEOUT_S);
    const { cmd, args } = this.#launch();
    const start: StartFrame = { t: "start", protocol: PROTOCOL, command, job_id: `j-${crypto.randomBytes(6).toString("hex")}`, deadline: new Date(Date.now() + limit * 1000).toISOString(), config: this.#settings.config, credentials, input };

    return new Promise((resolve, reject) => {
      let child: ChildProcess;
      try {
        // No shell, a bare environment, its own process group (so a stop reaches what it started), the connector's folder.
        child = spawn(cmd, args, { cwd: this.dir, env: this.#env(), shell: false, detached: true, stdio: ["pipe", "pipe", "pipe"] });
      } catch (e) {
        return reject(new Unavailable(`can't start the work connector: ${(e as Error).message}`.slice(0, 200)));
      }
      const reader = new FrameReader(MAX_LINE);
      const timers: NodeJS.Timeout[] = [];
      let result: Record<string, unknown> | undefined;
      let reported: ConnectorError | undefined;
      let stopped: ConnectorError | undefined;
      let stderr = "";
      let out = 0;
      let done = false;

      const signal = (sig: NodeJS.Signals) => {
        try {
          process.kill(-child.pid!, sig);
        } catch {
          try {
            child.kill(sig);
          } catch {
            // Already gone.
          }
        }
      };
      // Stop it: SIGTERM, then SIGKILL if it hasn't gone after the grace period. The first reason is the one reported.
      const stop = (why: string, retryable: boolean) => {
        stopped ??= new ConnectorError(why, { retryable });
        signal("SIGTERM");
        timers.push(setTimeout(() => signal("SIGKILL"), this.#o.graceMs));
      };
      timers.push(setTimeout(() => stop(`ran past its ${limit} s limit`, true), limit * 1000));

      const final = (what: string) => {
        if (result || reported) stop(`sent more than one final frame (${what})`, false);
      };
      const handle = (ev: ReadEvent) => {
        if (ev.kind === "oversize") return stop(`wrote a line past ${MAX_LINE >> 10} KiB`, false);
        if (ev.kind === "noise") return this.#note("noise", ev.line, secrets);
        const f: ConnectorFrame = ev.frame;
        if (f.t === "log") return this.#note(f.level ?? "info", f.msg, secrets);
        final(f.t);
        if (f.t === "result") {
          const { t: _t, ...rest } = f;
          if (depthOf(rest) > MAX_DEPTH) return stop(`sent a result nested deeper than ${MAX_DEPTH}`, false);
          result ??= redactValue(rest, secrets);
        } else reported ??= new ConnectorError(tidy(redact(f.message, secrets), 300), { retryable: f.retryable === true, ...(f.code ? { code: tidy(redact(f.code, secrets), 40) } : {}) });
      };

      // What a connector writes can't take the hub down: a frame it can't handle stops this job.
      const handleSafely = (ev: ReadEvent) => {
        try {
          handle(ev);
        } catch {
          stop("sent a frame the hub can't handle", false);
        }
      };
      child.stdout!.on("data", (b: Buffer) => {
        if (stopped) return;
        out += b.length;
        if (out > this.#o.maxOutput) return stop("wrote more than it may", false);
        for (const ev of reader.push(b)) handleSafely(ev);
      });
      child.stderr!.on("data", (b: Buffer) => {
        stderr = (stderr + b.toString("utf8")).slice(-STDERR_WINDOW);
      });
      child.stdin!.on("error", () => undefined);
      // The one frame the hub sends; then the connector sees the end of its input.
      child.stdin!.end(encodeStart(start));
      // Whatever it started and left running goes with it. Something that left the group (setsid) can still hold the
      // output open, so the job ends a moment after the connector does, whether or not its output closes.
      child.on("exit", (code) => {
        signal("SIGKILL");
        timers.push(
          setTimeout(() => {
            child.stdout!.destroy();
            child.stderr!.destroy();
            finish(code);
          }, EXIT_GRACE_MS),
        );
      });

      const finish = (code: number | null, why?: string) => {
        if (done) return;
        done = true;
        for (const t of timers) clearTimeout(t);
        for (const ev of reader.end()) handleSafely(ev);
        if (stopped) return reject(stopped);
        if (why) return reject(new Unavailable(why));
        const tail = tidy(redactEdges(stderr.trim().split("\n").pop() ?? "", secrets), STDERR_KEEP).trim();
        if (reported) return reject(reported);
        if (code !== 0) return reject(new ConnectorError(`exited with code ${code}${tail ? `: ${tail}`.slice(0, 200) : ""}`, { retryable: code === 75 }));
        if (!result) return reject(new ConnectorError("ended without a result", { retryable: true }));
        resolve(result);
      };
      child.on("error", (e) => finish(null, `can't start the work connector: ${(e as NodeJS.ErrnoException).code ?? "failed"}`));
      child.on("close", (code) => finish(code));
    });
  }
}

/** An executable file (not a folder). */
function isProgram(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/** A credential file: a plain file, absolute path, readable by its owner only. */
function readSecret(file: string): string | undefined {
  let st: fs.Stats;
  try {
    st = fs.statSync(file);
  } catch {
    return undefined;
  }
  if (!st.isFile() || st.size > MAX_CREDENTIAL + 2) throw new ConnectorError("a credential file must be a small plain file");
  if (st.mode & 0o077) throw new ConnectorError("a credential file must be readable by its owner only (chmod 600)");
  return fs.readFileSync(file, "utf8").trim();
}

// ---------- the provider ----------

const LIMIT = 500;
const MAX_REFS = 12;

export class ConnectorWork implements WorkProvider {
  readonly label: string;
  readonly #host: ConnectorHost;
  readonly #ns: string;
  readonly #person: string;
  #self: string | undefined;
  #cache: { at: number; key: string; value: Ion[] } | undefined;

  /** `who` is the login that acts; a connector acts with its own sign-in, so this is only said to it, never trusted. */
  constructor(host: ConnectorHost, who = os.userInfo().username) {
    this.#host = host;
    this.#ns = host.manifest.name;
    this.label = `connector ${this.#ns}`;
    // The same name every other provider gives this person, so "is it mine?" agrees everywhere.
    this.#person = `person:${loginName(who)}`;
  }

  /** The name the connector's own claims carry (the signed-in login), once it has said; before that, this person's. */
  get holder(): string {
    return this.#self ?? this.#person;
  }

  get host(): ConnectorHost {
    return this.#host;
  }

  /** The connector's own id for an item, or an error when the id is another source's. */
  #item(id: string): string {
    const item = isWorkId(id) ? itemOf(this.#ns, id) : undefined;
    if (!item || !ITEM.test(item)) throw new Error(`not an item of ${this.#ns}`);
    return item;
  }

  async list(refs: string[]): Promise<Ion[]> {
    for (const r of refs) if (!REF.test(r)) throw new Error(`not a ref: ${r}`);
    const key = JSON.stringify(refs);
    if (this.#cache && this.#cache.key === key && Date.now() - this.#cache.at < 3_000) return this.#cache.value;
    const res = await this.#host.run("list", { refs, limit: LIMIT });
    if (typeof res.self === "string" && /^[\w.@+:-]{1,80}$/.test(res.self)) this.#self = res.self;
    const value = tree(this.#items(res.items));
    this.#cache = { at: Date.now(), key, value };
    return value;
  }

  /** The items a connector returned, as the hub holds them. One bad item fails the whole answer: better said than half a board. */
  #items(raw: unknown): Ion[] {
    if (!Array.isArray(raw) || raw.length > LIMIT) throw new ConnectorError(`${this.#ns} must answer list with at most ${LIMIT} items`);
    const seen = new Set<string>();
    return raw.map((r, n) => {
      const o = (typeof r === "object" && r !== null && !Array.isArray(r) ? r : {}) as Record<string, unknown>;
      if (typeof o.id !== "string" || !ITEM.test(o.id)) throw new ConnectorError(`${this.#ns} returned item ${n + 1} with a bad id`);
      const id = externalId(this.#ns, o.id);
      if (seen.has(id)) throw new ConnectorError(`${this.#ns} returned an id twice`);
      seen.add(id);
      let parent: string | undefined;
      if (o.parent !== undefined) {
        if (typeof o.parent !== "string" || !ITEM.test(o.parent)) throw new ConnectorError(`${this.#ns} returned item ${n + 1} with a bad parent`);
        parent = externalId(this.#ns, o.parent);
      }
      // Refs are text to show and filter by; the parent comes from the field above, never from a ref the connector wrote.
      const refs = (Array.isArray(o.refs) ? o.refs : []).filter((x): x is string => typeof x === "string" && REF.test(x) && !x.startsWith("parent:")).slice(0, 40);
      const holders = (Array.isArray(o.holders) ? o.holders : []).slice(0, 10).map((h) => {
        const x = (typeof h === "object" && h !== null ? h : {}) as Record<string, unknown>;
        const until = typeof x.until === "string" && ISO.test(x.until) ? x.until : "";
        return { holder: typeof x.holder === "string" ? x.holder : "", until, session: "" };
      });
      const ion = cleanIon({ id, title: o.title, state: o.state, nextAction: o.next, updatedAt: o.updated_at, refs: [...refs, ...(parent ? [`parent:${parent}`] : [])], holders });
      if (!ion) throw new ConnectorError(`${this.#ns} returned item ${n + 1} without a title`);
      return ion;
    });
  }

  async claim(id: string, minutes = 120): Promise<void> {
    await this.#write("claim", { id: this.#item(id), holder: this.#person, minutes: Math.min(24 * 60, Math.max(1, Math.round(minutes))) });
  }

  async release(id: string): Promise<void> {
    await this.#write("release", { id: this.#item(id), holder: this.#person });
  }

  async move(id: string, state: State, next?: string): Promise<void> {
    if (!(STATES as readonly string[]).includes(state)) throw new Error("not a state");
    await this.#write("move", { id: this.#item(id), state, ...(next !== undefined ? { next: tidy(next, 800) } : {}) });
  }

  async open(title: string, refs: string[], state: State = "ready", next?: string): Promise<string> {
    const clean = tidy(title, 200).trim();
    if (!clean) throw new Error("a task needs a title");
    if (!(STATES as readonly string[]).includes(state)) throw new Error("not a state");
    const uniq = [...new Set(refs)];
    if (uniq.length > MAX_REFS || !uniq.every((r) => REF.test(r))) throw new Error("refs must be a few like repo:example-game");
    const parents = uniq.filter((r) => r.startsWith("parent:"));
    if (parents.length > 1) throw new Error("a task has one parent at most");
    const res = await this.#write("open", { title: clean, state, ...(next ? { next: tidy(next, 800) } : {}), refs: uniq.filter((r) => !r.startsWith("parent:")), ...(parents[0] ? { parent: this.#item(parents[0].slice("parent:".length)) } : {}) });
    if (typeof res.id !== "string" || !ITEM.test(res.id)) throw new ConnectorError(`${this.#ns} didn't return a good id for the new item`);
    return externalId(this.#ns, res.id);
  }

  async #write(command: Command, input: Record<string, unknown>): Promise<Record<string, unknown>> {
    this.#cache = undefined;
    const res = await this.#host.run(command, input);
    this.#cache = undefined;
    return res;
  }

  /** The connector's own words on whether it is set up (the `check` command), as one line. */
  async check(): Promise<string> {
    const res = this.#host.has("check") ? await this.#host.run("check") : {};
    if (typeof res.self === "string" && /^[\w.@+:-]{1,80}$/.test(res.self)) this.#self = res.self;
    return `${this.#ns} ${this.#host.manifest.version}: ${res.ok === false ? "not ready" : "ready"}${this.#self ? ` as ${this.#self}` : ""}${typeof res.message === "string" ? ` (${tidy(res.message, 200)})` : ""}`;
  }
}
