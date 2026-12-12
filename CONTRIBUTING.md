# Contributing to GlassGames

Thanks for helping. GlassGames is small on purpose: plain TypeScript, no runtime dependencies. This page says how
to send a change.

By taking part you agree to follow the [Code of Conduct](CODE_OF_CONDUCT.md). To report a security problem, use
[SECURITY.md](SECURITY.md), not an issue.

## Before you start

Open an issue first for anything bigger than a small fix, so we can agree on the idea before you spend time on it.
If it touches the shared studio's door, bridge, runner or firewall (see the
[threat model](SECURITY.md#threat-model-of-the-shared-studio)), say so in the issue: those changes get a closer read
and may need a second reviewer.

A short glossary for those terms, with a diagram in [docs/hosting.md](docs/hosting.md#how-it-fits-together): the
**door** is the studio's SSH login (user `studio`), which starts the studio and nothing else. The **bridge** is the
service on the host's own computer that the container asks for tasks, GitHub and the repo. The **runner** is the
container's root helper that runs git and the game's art command for the studio, as the **builder**, an unprivileged
user with no network access to the host.

## Sign off your commits (DCO)

We use the [Developer Certificate of Origin](https://developercertificate.org/). Add a sign-off to every commit:

```sh
git commit -s -m "Fix the claim key for viewers"
```

That adds a `Signed-off-by: Your Name <you@example.com>` line, and it says you wrote the change or have the right to
send it under the project's license (Apache-2.0, see [LICENSE](LICENSE)). A commit without it can't be merged. To fix
the last commit: `git commit --amend -s --no-edit`.

## Merging

Every merge needs a maintainer's approval. Open a pull request against `main`. We merge with a merge commit, not a
squash, and we don't force-push to shared branches.

## Run the checks

A public CI will come later. For now, run both checks yourself before you open a pull request:

```sh
npm install          # dev tools only: TypeScript and Node's types
npx tsc -p .         # type check; must print nothing
node --test test/    # the tests; all must pass
```

A change should come with a test that fails without it. A bug fix should have a test that reproduces the bug. The
tests are in `test/` and use `node:test` and `node:assert/strict`. Tests that need a real Docker, Tailscale or your
tools aren't in there: the bridge, the runner and the door are tested with stand-ins you can read in
`test/shared.test.ts`, `test/runner.test.ts` and `test/identity.test.ts`.

## Code style

There is no formatter config. Match the code around you. What the existing code does:

- TypeScript run directly by Node (no build step). Imports end in `.ts`. The `tsconfig.json` has `strict`,
  `erasableSyntaxOnly` (no enums or namespaces) and `verbatimModuleSyntax` (use `import type`).
- ES modules. Built-in modules come with the `node:` prefix (`node:fs`, `node:path`).
- No runtime dependencies. Dev dependencies are only TypeScript and Node's types. Don't add a package without
  discussing it first.
- Two-space indent, double quotes, semicolons, trailing commas in multi-line lists. Lines may be long; keep related
  things on one line when it reads well.
- A comment at the top of a file says what the file is for and what it must never do. Comments explain why, in plain
  words. Doc comments (`/** */`) go on exported things.
- Check input at the edge. Every value that comes from a person, a repo or a game is validated for type, size and
  characters before use. Errors say what's wrong in a sentence a person can read.
- Programs run for the hub go through `src/run.ts` (bare environment, a time limit, an output cap), never straight
  through a shell.
- Never log or print secrets. Never put a person's name or a private project's name in code, docs or tests: use
  `alex@example.com` and generic game names.
- User-facing text is US English, plain words, short sentences.

## Propose a connector or an asset adapter

An **asset adapter** is a program that prints a game's art as a [`glassgames/assets@1`](docs/spec/assets-1.md)
manifest. [`examples/sample-art/`](examples/sample-art/) is a small one to start from. To propose one:

1. Open an issue titled "Adapter: ENGINE or GAME" with what it exports from, the command a source would run
   (`"command": ["..."]` in `hub.json`), and a sample manifest.
2. Make sure the sample passes the validator (`validateManifest` in `src/manifest.ts`) and the JSON Schema in
   `docs/spec/schemas/`.
3. Keep the adapter in `examples/` or in the game's own repo, with no network use and no writes outside its output. Remember it runs as code from
   a repo: it must work with a bare environment.
4. Add a test like the sample art's in `test/tools.test.ts`.

A **connector** plugs another system into the studio: a task tool, an issue tracker, an estimate source. Work
connectors speak the protocol in [docs/spec/work-connectors.md](docs/spec/work-connectors.md); a GitHub Issues one is in
[examples/connectors](examples/connectors/github-issues/). For another kind, open an issue titled "Connector: NAME"
first that says what it reads and writes, who it acts as, what credentials it needs and where they live, and how it
fails. A connector must be optional, must never require its service to run the rest of
the studio, and must not reduce the security properties in [SECURITY.md](SECURITY.md).

A game engine's **live stream** sender follows [`glassgames/live@1`](docs/spec/live-1.md). Send a sample capture with
the issue.

## Pull requests

- One focused change per pull request. Explain why in a sentence or two.
- Commit messages: an imperative subject (`Add`, `Fix`, `Cap`), then one or two sentences on why.
- Update docs when behavior changes. If you change a format, change its spec and its schema together.
