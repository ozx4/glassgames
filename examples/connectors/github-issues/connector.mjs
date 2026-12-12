// GitHub Issues as a work connector (protocol 1, see docs/spec/work-connectors.md), through the gh CLI.
//
//   task            an issue; its id is the issue number
//   state           a state:active|ready|blocked|backlog|dropped label; closed means done (or dropped, with that label)
//   claim / release assign / unassign the signed-in user (GitHub assignments have no end, so `minutes` is ignored)
//   refs            labels that look like refs (repo:example-game); `implicit_refs` in the config are on every issue
//   sub-task        a parent:<number> label
//   next action     the first line of the issue's body
//
// gh runs with no shell and the arguments as a list; text from people always goes in as --flag=value.
import { execFile } from "node:child_process";

const STATES = ["active", "ready", "blocked", "backlog", "done", "dropped"];
const OPEN_STATES = ["active", "ready", "blocked", "backlog"];
const REF = /^[a-z]+:[\w./:@-]{1,120}$/;
const NUMBER = /^[1-9]\d{0,9}$/;
const REPO = /^[\w.-]{1,100}\/[\w.-]{1,100}$/;

const send = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
const log = (msg, level = "info") => send({ t: "log", level, msg });

let buf = "";
for await (const chunk of process.stdin) buf += chunk;
const { command, config, credentials, input } = JSON.parse(buf.split("\n")[0]);

class Failure extends Error {
  constructor(message, retryable = false) {
    super(message);
    this.retryable = retryable;
  }
}

if (!REPO.test(config.repo ?? "") || config.repo.split("/").some((p) => p === "." || p === "..")) {
  send({ t: "error", code: "bad_config", message: "repo must be owner/name" });
  process.exit(0);
}
const repo = config.repo;
const implicit = (Array.isArray(config.implicit_refs) ? config.implicit_refs : []).filter((r) => typeof r === "string" && REF.test(r));
const only = typeof config.only_label === "string" && config.only_label ? config.only_label : undefined;

// gh gets what it needs to find its own sign-in, and the token only when the hub gave one.
const env = { PATH: process.env.PATH, HOME: process.env.HOME, LANG: "C.UTF-8", NO_COLOR: "1", GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", ...(credentials.token ? { GH_TOKEN: credentials.token } : {}) };

function gh(args) {
  return new Promise((resolve, reject) =>
    execFile("gh", args, { env, timeout: 25_000, maxBuffer: 8 << 20, encoding: "utf8" }, (err, stdout, stderr) => {
      if (!err) return resolve(stdout);
      const text = (stderr || err.message).trim().split("\n")[0].slice(0, 200);
      reject(new Failure(err.code === "ENOENT" ? "the gh CLI isn't installed (https://cli.github.com)" : text, /rate limit|timed out|timeout|50[234]|ECONN|EAI_AGAIN/i.test(text) || err.killed === true));
    }),
  );
}

const number = (id) => (NUMBER.test(String(id)) ? String(id) : (() => { throw new Failure("not an issue number"); })());

/** An issue as the protocol's item. */
function item(i) {
  const labels = (i.labels ?? []).map((l) => l.name);
  const stateLabel = labels.find((l) => l.startsWith("state:"))?.slice(6);
  const closed = String(i.state).toUpperCase() === "CLOSED";
  const state = closed ? (stateLabel === "dropped" ? "dropped" : "done") : OPEN_STATES.includes(stateLabel) ? stateLabel : "ready";
  const parent = labels.find((l) => /^parent:[1-9]\d{0,9}$/.test(l))?.slice(7);
  return {
    id: String(i.number),
    title: i.title,
    state,
    next: String(i.body ?? "").split("\n").find((l) => l.trim())?.slice(0, 300) ?? "",
    updated_at: i.updatedAt,
    refs: [...new Set([...implicit, ...labels.filter((l) => REF.test(l) && !l.startsWith("state:") && !l.startsWith("parent:"))])],
    ...(parent ? { parent } : {}),
    holders: (i.assignees ?? []).map((a) => ({ holder: a.login })),
  };
}

const whoami = async () => (await gh(["api", "user", "--jq", ".login"])).trim();

/** A label the repo doesn't have yet is made, so adding it can't fail on that. */
async function ensureLabels(names) {
  for (const n of names) await gh(["label", "create", n, `--repo=${repo}`, "--force"]);
}

async function setState(n, state) {
  const labels = state === "done" ? [] : [`state:${state}`];
  await ensureLabels(labels);
  // Only the state labels the issue has now come off (gh refuses to remove one it doesn't have).
  const has = (JSON.parse(await gh(["issue", "view", n, `--repo=${repo}`, "--json=labels"])).labels ?? []).map((l) => l.name);
  const drop = has.filter((l) => l.startsWith("state:") && !labels.includes(l));
  if (labels.length || drop.length) await gh(["issue", "edit", n, `--repo=${repo}`, ...(labels.length ? [`--add-label=${labels.join(",")}`] : []), ...(drop.length ? [`--remove-label=${drop.join(",")}`] : [])]);
  if (state === "done") await gh(["issue", "close", n, `--repo=${repo}`]);
  else if (state === "dropped") await gh(["issue", "close", n, `--repo=${repo}`, "--reason=not planned"]);
  else await gh(["issue", "reopen", n, `--repo=${repo}`]).catch(() => undefined); // already open
}

async function run() {
  switch (command) {
    case "spec":
      return { manifest: JSON.parse((await import("node:fs")).readFileSync(new URL("connector.json", import.meta.url), "utf8")) };
    case "check": {
      const self = await whoami();
      await gh(["repo", "view", repo, "--json=name"]);
      return { ok: true, self, message: `can read ${repo}` };
    }
    case "list": {
      const wanted = Array.isArray(input.refs) ? input.refs : [];
      const limit = Math.min(500, Math.max(1, Number(input.limit) || 500));
      const [raw, self] = await Promise.all([gh(["issue", "list", `--repo=${repo}`, "--state=all", `--limit=${limit}`, ...(only ? [`--label=${only}`] : []), "--json=number,title,state,labels,assignees,body,updatedAt"]), whoami().catch(() => undefined)]);
      const items = JSON.parse(raw).map(item).filter((i) => !wanted.length || i.refs.some((r) => wanted.includes(r)));
      return { items, ...(self ? { self } : {}) };
    }
    case "claim":
      await gh(["issue", "edit", number(input.id), `--repo=${repo}`, "--add-assignee=@me"]);
      return {};
    case "release":
      await gh(["issue", "edit", number(input.id), `--repo=${repo}`, "--remove-assignee=@me"]);
      return {};
    case "move": {
      const n = number(input.id);
      if (!STATES.includes(input.state)) throw new Failure("not a state");
      await setState(n, input.state);
      // There is no field for a next action on an issue: it goes in as a comment, and the first line of the body stays.
      if (typeof input.next === "string" && input.next) await gh(["issue", "comment", n, `--repo=${repo}`, `--body=Next: ${input.next}`]);
      return {};
    }
    case "open": {
      const labels = [...new Set([...(only ? [only] : []), ...(input.parent ? [`parent:${number(input.parent)}`] : []), ...(input.state && input.state !== "done" ? [`state:${input.state}`] : []), ...input.refs.filter((r) => REF.test(r) && !implicit.includes(r))])].filter((l) => {
        if (l.length <= 50) return true;
        log(`skipped the label ${l.slice(0, 20)}…: GitHub labels are at most 50 characters`, "warn");
        return false;
      });
      await ensureLabels(labels);
      const url = (await gh(["issue", "create", `--repo=${repo}`, `--title=${input.title}`, `--body=${input.next ?? ""}`, ...(labels.length ? [`--label=${labels.join(",")}`] : [])])).trim();
      const n = /\/issues\/([1-9]\d*)$/.exec(url)?.[1];
      if (!n) throw new Failure("gh didn't print the new issue's address");
      if (input.state === "done" || input.state === "dropped") await setState(n, input.state);
      return { id: n };
    }
  }
  throw new Failure(`no such command ${command}`);
}

try {
  send({ t: "result", ...(await run()) });
} catch (e) {
  send({ t: "error", message: e.message.slice(0, 300), retryable: e.retryable === true });
}
