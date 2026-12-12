# Work connectors, protocol 1

A work connector lets the hub use a tracker it doesn't ship (GitHub Issues, Jira, a spreadsheet, a shell script) as the
project's tasks and claims. The hub asks it to list work, claim it, release it, move it between states and open new
items; everything else in the hub (the studio, the web board, the bridge, the Feature Dump, the command line) works the
same whichever provider holds the work.

The protocol takes its shape from OpenConnectors v0 (Drycraf's convention for plugging a tool in as a separate
program): a `connector.json` manifest with a protocol number, a few named
commands, one process per job, and JSON lines on stdin and stdout. Work connectors have their own commands.

Machine-readable schemas for the manifest and the frames are in [`schemas/`](schemas/).

## Trust: read this first

**A work connector is not sandboxed.** In this version the hub runs it as an ordinary program, as the user the hub runs
as (the hub owner), with that user's files, network and sign-ins. Docker isolation, like OpenConnectors has, is optional
and out of scope for now; there is no container, no read-only file system, no network filter and no resource limit
beyond the time and line limits below.

What that means:

- **Install a connector only if you would run it yourself.** Putting one in `hub.json` gives it the owner's access.
  Read its code, as you would a shell script you were about to run.
- **The hub owner chooses the connector, not the project's people.** Nothing in a game repo, a task, an issue or an API
  request can name a connector to run. The only thing that starts one is the `work.connector` section of the owner's own
  `hub.json`.
- **What the hub does bound is the job**, so a buggy or hostile connector can be contained but not stopped from doing what
  its user could do: no shell (the manifest's `entry` is an argument list, never parsed by a shell), a minimal
  environment, a wall-clock limit enforced with SIGTERM then SIGKILL on the whole process group, a 1 MiB cap on every
  line it writes, and strict checks on everything it returns (ids, text, sizes) before any person, terminal, file name or
  URL sees it.
- **Credentials are the one thing the hub hands over, and only in the start frame** (see below). A connector can of
  course send a credential somewhere itself; the hub only guarantees it doesn't come back through the hub.

## Setting one up

A connector is a folder holding `connector.json` and whatever it runs. Point `hub.json` at the folder:

```json
"work": {
  "kind": "connector",
  "refs": ["repo:example-game"],
  "connector": {
    "dir": "examples/connectors/github-issues",
    "config": { "repo": "example-org/example-game", "implicit_refs": ["repo:example-game"] },
    "credentials": { "token": { "env": "GITHUB_TOKEN" } },
    "pathDirs": ["/opt/homebrew/bin"]
  }
}
```

- `dir`: the connector's folder (relative to `hub.json`).
- `config`: its settings, checked against the manifest's `config_schema` when the hub starts.
- `credentials`: where each credential the manifest names comes from: `{"env": "NAME"}` (an environment variable of the
  hub's own process) or `{"file": "/absolute/path"}` (a plain file only its owner can read, `chmod 600`). Read at each
  job, never kept.
- `pathDirs`: absolute folders added to the front of the connector's `PATH`.

A connector that can't be set up (a missing folder, a manifest that doesn't check out, a config that doesn't fit) never
stops the hub: the work source answers every call with one plain line saying why, and the studio shows it where the tasks
would be.

## The manifest: `connector.json`

```json
{
  "protocol": 1,
  "name": "github-issues",
  "version": "1.0.0",
  "title": "GitHub Issues",
  "description": "A repo's issues as tasks, through the gh CLI.",
  "entry": ["node", "connector.mjs"],
  "commands": { "check": { "timeout_s": 30 }, "list": { "timeout_s": 60 }, "claim": {}, "release": {}, "move": {}, "open": {} },
  "config_schema": {
    "type": "object",
    "required": ["repo"],
    "properties": { "repo": { "type": "string", "description": "owner/name" } }
  },
  "credentials": [{ "name": "token", "description": "A GitHub token." }]
}
```

| Field | Meaning |
|---|---|
| `protocol` | `1`. Its meaning never changes; a new protocol gets a new number, and the hub refuses a manifest whose number it doesn't speak. |
| `name` | The connector's id: 2 to 24 lowercase letters, digits and dashes, starting with a letter. It becomes the namespace of every item id (`github-issues:42`). Not `task`, `ion`, or a ref kind (`repo`, `phase`, `parent`, `kind`, `by`, `file`, `card`, `note`, `host`, `session`). |
| `version` | Semver. |
| `entry` | What to run, as an argument list, from the connector's folder. The first element is `node` or a file inside the folder (no `..`, no absolute path; a link out of the folder is refused). `node` is the hub's own Node when it runs from source; a packaged `ggd` is not a Node, so then it is the first `node` in `pathDirs` or the system folders, and the connector can't start without one. No other PATH lookup, no shell. |
| `commands` | The work commands it implements, each with an optional `timeout_s` (1 to 300, default 30). `list` is required; leave out what it can't do (a read-only tracker leaves out `claim`, `release`, `move` and `open`, and the hub says so when someone tries). `spec` is always there. |
| `config_schema` | A small subset of JSON Schema for its settings: `type: object`, `required`, `additionalProperties` (default false), and per property `type` (`string`, `number`, `integer`, `boolean`, `array`, `object`), `enum`, `maxLength`. |
| `credentials` | The secrets it takes, by name (lowercase letters, digits, `_`), each with `required` and `description`. `hub.json` binds each name to a source. |

## Commands

One process per job. The hub starts the connector, writes one `start` line to its stdin and closes stdin, then reads
stdout until the process ends.

| Command | `input` | `result` |
|---|---|---|
| `spec` | none | `{ "manifest": {…} }`: the manifest. (The hub reads `connector.json` itself; `spec` lets tooling check that what runs is what the file says.) |
| `check` | none | `{ "ok": true, "self": "login", "message": "…" }`: is it set up, and who does it act as. |
| `list` | `{ "refs": ["repo:example-game"], "limit": 500 }` | `{ "items": [Item…], "self": "login" }` |
| `claim` | `{ "id", "holder", "minutes" }` | `{}` |
| `release` | `{ "id", "holder" }` | `{}` |
| `move` | `{ "id", "state", "next"? }` | `{}` |
| `open` | `{ "title", "state", "next"?, "refs": […], "parent"? }` | `{ "id": "…" }` |

**Ids.** A connector uses its own ids and never writes its name into them: `id`, `parent` and the `open` result are the
item's own id, matching `^[a-z0-9][a-z0-9._-]{0,62}$` (lowercase letters, digits, `.`, `_`, `-`). The hub puts the
connector's `name` and a colon in front (`github-issues:42`) and strips it again before a command, so a connector can't
hand out an id in another provider's namespace and ids from two sources never meet. A connector whose ids aren't of that
shape encodes them (hex, lowercase base32). Only ids the hub has shown come back as `id`, and only this connector's.

**Item** (an element of `list`'s `items`; see `schemas/item.schema.json`):

| Field | Meaning |
|---|---|
| `id` | Required. The item's own id. |
| `title` | Required. Text. |
| `state` | One of `active`, `ready`, `blocked`, `backlog`, `done`, `dropped`. Anything else is shown as `backlog`. |
| `next` | The next action, text. |
| `updated_at` | ISO 8601 time. |
| `refs` | Strings like `repo:example-game`, `phase:1`, `kind:feature`, `file:src/a.ts`. They are how the hub picks the project's items. A ref that doesn't look like one is dropped; `parent:` refs are ignored (use `parent`). |
| `parent` | The own id of the item this is a sub-task of. |
| `holders` | Who has claimed it: `[{ "holder": "name", "until": "ISO time" }]`. `until` is optional: leave it out when the tracker has no lease that ends. |

**`list`.** Return the items carrying *any* of `refs` (an empty list means all of them), at most `limit` (500). The answer
must fit in one line of at most 1 MiB. Return `self`, the name the connector's own claims carry (a login), and the studio
marks claims by that name as the user's own.

**Claims.** `claim` takes the item for `holder` for `minutes`; `holder` is the hub's name for the person at the keys
(`person:alex`). A tracker with real leases stores it; one without (GitHub's assignment) may ignore `minutes`, and may
act as its own signed-in user and ignore `holder`, as the GitHub example does. Say so in the connector's README.

**Writes are not repeated.** The hub runs a failed read again (see Retries); it never runs `claim`, `release`, `move` or
`open` twice, because the first may have gone through.

## The wire: JSON lines

One JSON object per line, UTF-8, at most **1 MiB** per line, on stdin (hub to connector) and stdout (connector to hub).
stderr is free text for logging: the hub keeps the last part of it, redacted, to say why a job failed. A stdout line that
is not a valid frame is treated as a log line, so a stray `print` can't break a job.

### Hub to connector: `start`

The first and only line, then the hub closes stdin.

```json
{"t":"start","protocol":1,"command":"list","job_id":"j-1f3a9c0b2d4e","deadline":"2026-12-10T14:00:30.000Z","config":{"repo":"example-org/example-game"},"credentials":{"token":"…"},"input":{"refs":["repo:example-game"],"limit":500}}
```

`deadline` is when the hub gives up and stops the process. `credentials` holds the secrets the manifest names that
`hub.json` binds (and nothing else), as strings.

### Connector to hub

```json
{"t":"log","level":"info","msg":"listing 12 issues"}
{"t":"result","items":[{"id":"42","title":"Draw the slime","state":"ready","refs":["repo:example-game"]}],"self":"octocat"}
{"t":"error","code":"rate_limited","message":"GitHub says slow down","retryable":true}
```

- `log`: `msg` is required; `level` is `debug`, `info`, `warn` or `error`. The hub keeps the last 100 (redacted, cleaned).
- `result`: the job's answer. Its fields are the command's result (above).
- `error`: the job failed. `message` is required and may be shown to people (keep paths and secrets out of it); `code` is
  short and machine-readable; `retryable` says whether trying again might work.

**A job is done when the process exits.** It succeeded if it sent exactly one `result` frame, no `error` frame, and exited
with code 0. Anything else failed:

- an `error` frame (and the process's exit code is then ignored): failed with that message;
- no final frame: "ended without a result" (retryable);
- more than one final frame (`result` or `error`): a protocol violation, never retried;
- a `result` but a non-zero exit code: failed ("exited with code N");
- exit code 75 with no frame: retryable, as in `sysexits`.

## Limits, retries and stopping

- **Wall clock.** Each command has a time limit (`timeout_s`, default 30 s, at most 300 s). At the limit the hub sends
  SIGTERM to the connector's process group; if anything is still running 5 seconds later, SIGKILL. When the main process
  exits, anything it left running in its group is killed too.
- **Line cap.** A line over 1 MiB ends the job at once (the rest of the line is dropped, the process stopped), and the job
  is not retried. A job may write at most 16 MiB in all.
- **Retries.** `spec`, `check` and `list` that fail with a retryable error (a timeout, `retryable: true`, exit 75, no
  result) are run again twice more, after 0.5 s and 1 s. Writes never are.
- **Concurrency.** At most 4 jobs run at once; the rest wait.

## The environment it gets

Nothing of the hub's environment but this:

| Variable | Value |
|---|---|
| `PATH` | `pathDirs` from `hub.json`, then the hub's own Node's folder (from source only), then `/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin` |
| `HOME` | The hub user's home, for tools that sign in on their own (`gh`, `git`). |
| `LANG` | `C.UTF-8` |
| `TMPDIR` | The system temp folder. |

It runs in its own folder. Its arguments are the manifest's `entry` after the first element, and nothing else. (The
operating system may add its own variables, such as macOS's `__CF_USER_TEXT_ENCODING`.) **Credentials are never in the
environment, an argument or a file the hub writes**: only in the `start` line. A connector that needs one in a child's
environment (as the GitHub example does for `gh`) puts it there itself.

## Credentials and redaction

- They come from the owner's `hub.json` bindings, are read at each job and passed only in the `start` frame.
- A credential must be 6 to 4096 plain characters (no control characters). A shorter one would turn up in ordinary words,
  so the hub refuses it. A `file` credential must be a small regular file readable by its owner only.
- Everything that comes back from the job is cleaned of every credential's exact text before the hub uses it: log
  messages, noise lines, every string in a `result` (member names too), the `error` message and `code`, and the stderr
  tail used in a failure message. Redaction happens after parsing, so a credential written with JSON escapes is caught.
  Text cut out of the stderr tail has any leftover part of a credential (three characters or more at either end) hidden.
- Redaction is by exact text. A connector that transforms a credential (base64, hashing, splitting it across fields)
  defeats it. Don't.

## What the hub checks of what comes back

Before any of it reaches a person, a terminal, a file name or a URL:

- Ids (`id`, `parent`, the `open` result) must match `^[a-z0-9][a-z0-9._-]{0,62}$`; the hub then namespaces them. A bad id
  fails the whole answer (better one clear error than half a board). Two items with one id fail it too.
- Titles, next actions and holder names have control and invisible formatting characters replaced by spaces and are cut
  to length (300, 800 and 80 characters).
- `state` outside the six names becomes `backlog`; `refs` must look like refs; `until` must be an ISO time or it is
  dropped; at most 500 items.
- The error text shown to people is the `error` message with control characters (newlines too) turned into spaces and cut to 300 characters.

An item's id reaches file names (Feature Dump feedback logs, as `<connector>_<item>.jsonl`), URLs and CLI arguments; that is
why the shape is so narrow.

## Writing one

- Read the one `start` line from stdin until it ends; stdin then closes.
- Write only frames to stdout. Log to stderr or with `log` frames.
- Send exactly one `result` or `error`, then exit 0.
- Keep messages free of secrets and of paths.
- Make `list` filter by `refs`, return at most `limit` items, and keep ids stable.

[`examples/connectors/github-issues/`](../../examples/connectors/github-issues/) is a complete connector (about 150 lines
of Node, no dependencies). `test/fixtures/file-connector/` is the smallest one, which the hub's tests also use to break
the protocol on purpose.

## Not in this version

Docker isolation (as in OpenConnectors), signatures or digests for connector code, per-connector network allow-lists,
connector-to-hub requests (`req` frames), progress and state frames, pagination past one 1 MiB `list`, and pushing
changes from the tracker to the hub (the hub polls).
