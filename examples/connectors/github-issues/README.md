# GitHub Issues connector

A [work connector](../../../docs/spec/work-connectors.md) that shows a GitHub repo's issues as the hub's tasks, through
the [`gh`](https://cli.github.com) CLI. No dependencies beyond Node and `gh`.

**Trust.** Like every work connector it runs as the user the hub runs as, with that user's files and `gh` sign-in. Read
`connector.mjs` (about 150 lines) before you install it.

## How issues map to tasks

| Hub | GitHub |
|---|---|
| task id | the issue number (`github-issues:42`) |
| title | the issue title |
| next action | the first non-empty line of the issue body |
| state | a `state:active`, `state:ready`, `state:blocked`, `state:backlog` or `state:dropped` label; an open issue with none is `ready`; a closed one is `done` (or `dropped` with that label) |
| claim | assign the signed-in user (`--add-assignee @me`); release unassigns |
| holders | the issue's assignees |
| refs | labels that look like refs (`repo:example-game`, `kind:feature`, `phase:1`), plus the `implicit_refs` setting |
| sub-task | a `parent:<number>` label |

Moving a task sets exactly one `state:*` label (making it if the repo lacks it) and closes or reopens the issue. A
next action given on a move has nowhere to live on an issue, so it is posted as a comment (`Next: …`); the first line of
the body stays what it was. Refs that are longer than GitHub's 50-character label limit are skipped, with a warning in
the connector's log.

**Claims don't expire.** GitHub assignments have no end, so the hub's `minutes` is ignored, and a claim is made as the
signed-in `gh` user, whoever at the studio asked. On a shared hub every claim therefore shows as the hub owner's.

## Setup

1. `gh auth login` as the user the hub runs as (or give the connector a token, below).
2. In `hub.json`:

```json
"work": {
  "kind": "connector",
  "refs": ["repo:example-game"],
  "connector": {
    "dir": "examples/connectors/github-issues",
    "config": { "repo": "example-org/example-game", "implicit_refs": ["repo:example-game"] },
    "pathDirs": ["/opt/homebrew/bin"]
  }
}
```

`pathDirs` is where `gh` lives if it isn't in `/usr/local/bin`, `/opt/homebrew/bin`, `/usr/bin` or `/bin`: the connector
runs with almost no environment, and the hub doesn't search your own `PATH` for it.

3. Check it: `ggd task status` says whether the connector can read the repo and who it acts as.

### Settings

| Setting | |
|---|---|
| `repo` | Required. `owner/name`. |
| `implicit_refs` | Refs every issue of the repo carries, so the project's refs (`repo:example-game`) find them without labels. Without it only issues you labeled with a ref are tasks. |
| `only_label` | When set, only issues with this label are tasks, and tasks made from the hub get it. Use it to keep bug reports out of the board. |

### A token instead of `gh`'s sign-in

Bind the `token` credential in `hub.json`; the hub passes it to the connector in its start frame only, and the connector
gives it to `gh` as `GH_TOKEN` for that job:

```json
"credentials": { "token": { "env": "GITHUB_TOKEN" } }
```

or `{ "file": "/path/to/a/chmod-600/file" }`. Use a fine-grained token with Issues read and write on that one repo.

## What it asks of gh

`gh api user`, `gh repo view`, `gh label create --force`, `gh issue list|view|create|edit|close|reopen|comment`. Text
from people (titles, bodies, labels) is always passed as `--flag=value` in an argument list, never through a shell, so it
can't add flags or run anything. `gh` runs with `GH_PROMPT_DISABLED`, `NO_COLOR` and `HOME`, `PATH`, `LANG`, and
`GH_TOKEN` only when a credential was given.

## Tests

`test/github_connector.test.ts` runs it through the real host against a fake `gh` (`test/fixtures/fake-gh/`) that keeps
issues in a file and logs the arguments it receives, so no GitHub account is needed.
