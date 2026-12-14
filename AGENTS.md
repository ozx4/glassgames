# AGENTS.md

Instructions for coding agents working on the GlassGames codebase (the repo `ozx4/glassgames`). GlassGames is the indie
game studio for coding agents: a terminal studio that small teams share over Tailscale, with an MCP server and the
`ggd` command. It is public and Apache-2.0. If you are using GlassGames rather than changing it, see
[Using GlassGames](#using-glassgames-instead) at the end.

## Layout

| Path | What is in it |
|---|---|
| `src/` | The `ggd` command and everything behind it: TypeScript that Node 24 runs directly (no build step). `cli.ts` is the entry (its header lists every command); `mcp.ts` the MCP server; `skill.ts` the `ggd skill show` guide; `host*.ts` hosting and invites; `setup*.ts` the resumable setup; `workspace/` the workspace panes and the agent selector; `project/` tasks and the Feature Dump; `core/` and `view/` the art loading and drawing; `studio/` the terminal studio |
| `test/` | The tests (`node:test` and `node:assert/strict`), one file per area, with `fixtures/` |
| `docker/`, `Dockerfile`, `docker-compose.yml` | The shared studio's container: SSH door, entrypoint, config |
| `packaging/` | Self-contained builds, installers and signing. `build.ts` bundles `ggd`; `install.sh` and `install.ps1` are the installers |
| `packaging/macos/` | GlassGames.app (SwiftUI): setup window, Manage window, disk image |
| `packaging/windows/` | The WiX installer and `app/`, the WinUI 3 Studio Manager (.NET 10) |
| `plugin/`, `.claude-plugin/` | The Claude Code plugin (the `/glassgames:setup` command and the MCP registration) and its marketplace entry |
| `assets/` | The mark (`emblem/`) and the starter files for a new game (`starter/`, including its `AGENTS.md` and `guides/`) |
| `docs/` | Hosting, joining, agents, the specs (`docs/spec/`) with JSON Schemas, and `media/` |
| `examples/`, `web/`, `bin/` | A work connector example, the web viewer's files, the `ggd` launcher |

## Build, test, typecheck

Node 24 or newer and git. In a fresh clone or worktree, install first (dev tools only; there are no runtime
dependencies):

```sh
npm ci
```

| What | Command |
|---|---|
| Typecheck (must print nothing) | `npm run check` (`tsc -p .`) |
| All tests | `npm test` (`node --test test/`) |
| One test file | `node --test test/join.test.ts` |
| Run from source | `node src/cli.ts help`, or `bin/ggd` |
| Build a binary for this computer | `npm run build` (writes `dist/`, not in git) |

`node --test` never exits if a test leaves a server or timer open, so run it under a time limit, for example
`timeout 600 npm test` (`gtimeout` from coreutils on macOS, or `perl -e 'alarm 600; exec @ARGV' npm test`). A hang is a
bug in the test: close what it opened. Run the whole suite and the typecheck before you commit.

Packaging checks, when you change them:

- **macOS app:** `npm run build`, then `packaging/macos/check-engine.sh` checks the setup window's engine against the
  real `ggd` in a throwaway folder (needs `swiftc`). `packaging/macos/build-app.sh` and `build-dmg.sh` build the app.
- **Windows app:** from `packaging/windows/app`, `dotnet run --project tests/GlassGames.Core.Tests` (a console runner,
  .NET 10 SDK, runs on any OS). `packaging/windows/app/README.md` has the rest, including building the app and MSI.
- `test/packaging.test.ts` and `test/installer.test.ts` cover the installers, the release files and `SHA256SUMS` from
  `npm test`; nothing in `packaging/` signs or publishes without `--apply`.

## Conventions

- **Code style.** [CONTRIBUTING.md](CONTRIBUTING.md) has it: TypeScript with `strict`, `erasableSyntaxOnly` and
  `verbatimModuleSyntax`; imports end in `.ts`; `node:` prefixes; two-space indent, double quotes, semicolons; no
  runtime dependencies (don't add a package without asking). A comment at the top of a file says what it is for and what
  it must never do.
- **Tests.** Every fix and every feature comes with a test that fails without it; a bug fix has a test that reproduces
  the bug. Tests use stand-ins for Docker, Tailscale and GitHub rather than the real ones.
- **Check input at the edge.** Anything from a person, a repo, a studio or a game is validated for type, size and
  characters. Programs the hub runs go through `src/run.ts`, never straight through a shell.
- **Nothing installs without a yes.** Setup and `ggd deps` put software on a person's computer only after they say yes (`--install-missing`, a click, or a terminal answer); `--yes` means "no prompts" and never installs. An agent never passes `--install-missing` before asking.
- **Docs travel with code.** A new command or tool is added to the header of `src/cli.ts` or to `src/mcp.ts`, and
  described in the README or `docs/`. `ggd skill show` is generated from the setup steps, so it can't drift.
- **Git.** Branch off `main`, an imperative commit subject ("Fix the claim key for viewers") with one or two sentences
  on why, and a DCO sign-off (`git commit -s`). Merge with a merge commit, never a squash, and never force-push a shared
  branch. Don't skip hooks.
- **GitHub access is never sent by an agent.** The MCP host tools (`make_invite`, `approve_join`) take no GitHub argument; only the CLI the person types (`ggd host invite|approve --github`) or the Studio Manager's confirmation sends a collaborator invite. A tool that could would let a prompt-injected agent give anyone push access.
- **Secrets and privacy.** Never commit a key, token, invite code, license key or private address, and never print one.
  Keys go in files the person makes (mode 600) and code takes the path. This repo is public: keep personal names,
  machine names and private network addresses out of code, tests, docs and commit messages.
- **Security-sensitive areas.** The shared studio's door, bridge, runner and firewall, and anything about invites,
  sign-in or licenses, get a closer read: say so in the pull request, and read [SECURITY.md](SECURITY.md) first.
- **Don't edit `.github/`, `CODE_OF_CONDUCT.md`, `LICENSE` or `TRADEMARKS.md`** unless asked to.
- US English in docs and strings.

## Using GlassGames instead

To install GlassGames, host or join a studio, or drive it from an agent, read
[docs/agents.md](docs/agents.md) or the site's copy: https://glassgames.dev/AGENTS.md. The site also publishes
https://glassgames.dev/llms.txt, https://glassgames.dev/llms-full.txt and a joining walkthrough at
https://glassgames.dev/ggd-agents-join ([docs/ggd-agents-join.md](docs/ggd-agents-join.md)). `ggd skill show` prints the
setup guide.
