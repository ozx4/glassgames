// A tiny work connector for the host's tests: items in a JSON file, the whole protocol, and one chosen way to break it.
import { spawn } from "node:child_process";
import fs from "node:fs";

const send = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);

// The hub sends one line, then closes our input.
let buf = "";
for await (const chunk of process.stdin) buf += chunk;
const start = JSON.parse(buf.split("\n")[0]);
const { command, config, credentials, input } = start;
const token = credentials.token ?? "";
if (config.calls) fs.appendFileSync(config.calls, `${command}\n`);

const load = () => {
  try {
    return JSON.parse(fs.readFileSync(config.file, "utf8"));
  } catch {
    return { next: 1, items: [] };
  }
};
const save = (db) => fs.writeFileSync(config.file, JSON.stringify(db));
const item = (db, id) => db.items.find((i) => i.id === id) ?? (send({ t: "error", message: `no item ${id}` }), process.exit(0));

switch (config.misbehave) {
  case "oversize":
    process.stdout.write(`${"x".repeat(2 << 20)}\n`);
    break;
  case "deep":
    // Fits the line cap, parses, and nests far past any stack a recursive walk has.
    // (Exit once it's written: output to a pipe is asynchronous, and exiting first would cut it off.)
    process.stdout.write(`{"t":"result","items":${"[".repeat(200_000)}${"]".repeat(200_000)}}\n`, () => process.exit(0));
    await new Promise(() => {});
    break;
  case "escaped": {
    // Answers, then leaves a process in a session of its own holding our output open, and exits.
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: ["ignore", "inherit", "inherit"], detached: true });
    fs.writeFileSync(config.pids, String(child.pid));
    child.unref();
    send({ t: "result", items: [], self: "tester" });
    process.exit(0);
    break;
  }
  case "garbage":
    process.stdout.write("this is not json\n{\"t\":\"nope\"}\n{\"t\":\"log\"}\n[1,2]\n");
    process.exit(0);
    break;
  case "hang":
    setInterval(() => {}, 1000);
    await new Promise(() => {});
    break;
  case "stubborn":
    process.on("SIGTERM", () => {});
    setInterval(() => {}, 1000);
    await new Promise(() => {});
    break;
  case "grandchild": {
    // Leaves a process running, then hangs: stopping the job must stop that too.
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
    fs.writeFileSync(config.pids, String(child.pid));
    setInterval(() => {}, 1000);
    await new Promise(() => {});
    break;
  }
  case "leak":
    send({ t: "log", msg: `the token is ${token}` });
    console.error(`stderr has ${token} and then some`);
    send({ t: "result", items: [{ id: "1", title: `title ${token}`, next: `n ${token}`, state: "ready" }], self: "tester", [`key ${token}`]: 1 });
    process.exit(0);
    break;
  case "two-results":
    send({ t: "result", items: [] });
    send({ t: "result", items: [] });
    process.exit(0);
    break;
  case "exit-1":
    send({ t: "result", items: [] });
    process.exit(1);
    break;
  case "no-result":
    process.exit(0);
    break;
  case "error":
    send({ t: "error", code: "rate_limited", message: `slow down ${token}`, retryable: true });
    process.exit(0);
    break;
}

const db = load();
switch (command) {
  case "spec":
    send({ t: "result", manifest: JSON.parse(fs.readFileSync(new URL("connector.json", import.meta.url), "utf8")) });
    break;
  case "check":
    // What the connector can see of the hub, for the tests that check it sees almost nothing.
    send({ t: "result", ok: true, self: "tester", message: "fine", env: Object.keys(process.env).sort(), cwd: process.cwd(), argv: process.argv.slice(2), hasToken: token.length > 0 });
    break;
  case "list": {
    const refs = input.refs ?? [];
    const items = db.items.filter((i) => !refs.length || i.refs.some((r) => refs.includes(r)));
    const bad = { "bad-id": "../etc/passwd", "bad-parent": "ok-1", "duplicate": "dup", "no-title": "t1" }[config.misbehave];
    if (config.misbehave === "bad-id") items.push({ id: bad, title: "x", state: "ready", refs: [] });
    if (config.misbehave === "bad-parent") items.push({ id: "p1", title: "x", state: "ready", refs: [], parent: "../x" });
    if (config.misbehave === "duplicate") items.push({ id: "dup", title: "a", state: "ready", refs: [] }, { id: "dup", title: "b", state: "ready", refs: [] });
    if (config.misbehave === "no-title") items.push({ id: "t1", state: "ready", refs: [] });
    if (config.misbehave === "too-many") for (let n = 0; n < 501; n++) items.push({ id: `m${n}`, title: "m", state: "ready", refs: [] });
    send({ t: "log", msg: `listing ${items.length}` });
    send({ t: "result", items, self: "tester" });
    break;
  }
  case "open": {
    const id = config.misbehave === "bad-open-id" ? "Task:1" : `i${db.next++}`;
    db.items.push({ id, title: input.title, state: input.state, next: input.next ?? "", refs: input.refs, ...(input.parent ? { parent: input.parent } : {}), holders: [] });
    save(db);
    send({ t: "result", id });
    break;
  }
  case "claim": {
    const it = item(db, input.id);
    it.holders = [{ holder: "tester", until: new Date(Date.now() + input.minutes * 60_000).toISOString() }];
    save(db);
    send({ t: "result" });
    break;
  }
  case "release": {
    item(db, input.id).holders = [];
    save(db);
    send({ t: "result" });
    break;
  }
  case "move": {
    const it = item(db, input.id);
    it.state = input.state;
    if (input.next !== undefined) it.next = input.next;
    save(db);
    send({ t: "result" });
    break;
  }
}
