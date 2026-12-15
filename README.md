<p align="center">
  <a href="https://glassgames.dev"><img src="docs/media/glassgames-banner.png" width="100%" alt="GlassGames. Build. Model. Play. Never leave the terminal again. Brought to you by Drycraf, Inc."></a>
</p>

<p align="center">
  <a href="https://glassgames.dev"><b>glassgames.dev</b></a>&emsp;
  <a href="https://github.com/ozx4/glassgames/releases/latest">Download</a>&emsp;
  <a href="docs/hosting.md">Host a studio</a>&emsp;
  <a href="docs/joining.md">Join one</a>&emsp;
  <a href="docs/agents.md">For coding agents</a>&emsp;
  <a href="https://glassgames.dev/llms.txt">llms.txt</a>
</p>

# GlassGames: the indie game studio for coding agents

GlassGames is the de facto collaborative environment for indie game studios that build with coding agents. It's more
than an MCP slapped onto a game engine: it's a studio for teams building at scale with coding agents who don't have the
budget for an enterprise studio.

It is a terminal studio for collaborative game development. Open it and see the tasks and who holds them, the team's
ideas and bugs, and a running game, all in one place. Host one studio, and your co-devs join it over SSH on your
Tailscale network. Everyone sees the same thing at once, while each person's coding agent (Claude Code, Codex, Gemini
CLI, OpenCode and others) works on their own computer, with an [MCP server](docs/agents.md) built in. The game can live
on GitHub, or stay on your computer and be shared through the studio.

Art is optional. A game that already exists is imported automatically: `ggd games import` reads its repo and fills the
studio with its name, commands, images, fonts, audio and 3D models, and its checklists, roadmap and GitHub issues as tasks
and phases, without overwriting anything you set. Give the studio your own art with `--asset-command` (a command in
your game's repo that prints its art) and the art tabs show the art as the game's own code draws it.

GlassGames is published by Drycraf, Inc. under the Apache-2.0 license. Site: glassgames.dev. Command: `ggd`.
Status: an early release, 0.3.0.

<p align="center">
  <img src="docs/media/studio-workspace.png" width="100%" alt="The GlassGames workspace: a coding agent on the left making the grunts flinch when hit, the shared studio on the right showing that task held by its owner with an estimate, and the team's activity and ideas below">
  <br><sub>Your agent works in your clone on the left. The studio your team shares is on the right, and its activity below.</sub>
</p>

## For coding agents

GlassGames is built to be driven by a coding agent, not only used next to one. If you are an agent, or you work for
someone who runs one, start here.

- **Install and set up.** `curl -fsSL https://glassgames.dev/install.sh | sh -s -- --no-setup` installs `ggd` (on
  Windows, the PowerShell installer under [Install and set up](#install-and-set-up)). Then `ggd skill show` prints the
  full guide for setting up and using GlassGames, and `ggd setup status --json` lists each step and the command that
  does it.
- **Claude Code plugin.** `/plugin marketplace add ozx4/glassgames`, then `/plugin install glassgames@glassgames`, then
  `/glassgames:setup`. The plugin adds the setup command and registers the MCP server.
- **MCP server.** `claude mcp add glassgames -- ggd mcp` (any MCP client can run `ggd mcp` over stdio). It lists
  assets, shows a frame or animation as an image, runs the asset checks, diffs the art between commits, and reads and
  adds to the Feature Dump. On a host it also has the tools to make an invite and to approve or deny a join request,
  and those only act on what the person says.
- **Join a studio by code.** `ggd join CODE --yes`. [The walkthrough for agents](docs/ggd-agents-join.md) is also at
  [glassgames.dev/ggd-agents-join](https://glassgames.dev/ggd-agents-join).
- **Agents the workspace starts.** The workspace's agent selector offers Claude Code, Codex, Gemini CLI, OpenCode,
  Antigravity and Hermes, whichever are installed, and remembers a default.
- **Machine-readable commands.** `ggd task list --json`, `ggd check --json`, `ggd diff --json`, `ggd host status --json`
  and `ggd setup status --json`.

Everything is in [docs/agents.md](docs/agents.md). For agents working on this codebase itself, read
[AGENTS.md](AGENTS.md). The site publishes the same for agents:
[llms.txt](https://glassgames.dev/llms.txt), [llms-full.txt](https://glassgames.dev/llms-full.txt),
[AGENTS.md](https://glassgames.dev/AGENTS.md) and [ggd-agents-join](https://glassgames.dev/ggd-agents-join).

## What you need

- **To host:** a Mac, a Linux computer or a Windows 10 or 11 PC that stays on while the team works, git, and a
  Tailscale account. No Docker Desktop: on a Mac and on Windows the studio runs on GlassGames' own free container engine
  (Colima on a Mac; Podman in WSL 2 on Windows, where setup asks once to install WSL if it's missing). On Linux it uses
  Docker Engine, which setup installs if it's missing.
- **To join:** Tailscale, signed in, git, and the line your host sends you.

Optional: a coding agent, a GitHub account for the game, and [Rex](#optional-integrations). See
[Optional integrations](#optional-integrations).

## You and a friend

1. **You host.** Run `ggd setup --host`. Name a local game, or give a GitHub repo (`owner/name`): one you have, or a
   new one setup makes for you. Run inside a game's git folder, it offers that folder. When setup shows a Tailscale
   sign-in link, approve the studio's machine in your browser. A new game starts empty, with a brief for your coding
   agent: open the studio, and the agent builds the game with you.
2. **Invite your co-devs after setup.** Setup invites no one. Use the Studio Manager's Invites page, or ask your coding
   agent, or run `ggd host invite dev` (add `--github USER` for a game on GitHub).
3. **They run it**, and both of you run `ggd open`.

Every step can be run again safely: setup skips what is done.

## What GlassGames does for a game studio

- **Shows the art the way the game draws it (optional).** A source is a game repo plus a command that prints its art as a
  [`glassgames/assets@1`](docs/spec/assets-1.md) manifest. Sprites, animations and scenes are rebuilt when the repo
  changes, at any commit.
- **Runs the team's work.** Tasks with owners, phases, and a Feature Dump where anyone drops, likes and comments on
  ideas.
- **Joins people.** One shared studio on a host machine; co-devs join with `ssh studio@glassgames`. No keys to hand
  out.
- **Watches a running game.** A dev build streams frames in [`glassgames/live@1`](docs/spec/live-1.md).
- **Works with your agents.** A command line and an MCP server let a coding agent list assets, look at a frame, check
  the art and add ideas.

## A tour of the studio

The studio has fourteen tabs. The art tabs (Assets, Scenes, Code, Palette, Checks and Diff) need an art source; the
World walks the game's own character when there is one. Tab and Shift-Tab move between them. `1` to `9` and `0` jump to the first ten. `?`
lists every key, `:` opens a command line and `/` filters a list.

<p align="center">
  <img src="docs/media/studio-overview-assets.png" width="100%" alt="Two studio tabs: the Overview, with the tasks by state as a ring chart, each phase's progress and the time to finish; and Assets, with a pixel-art trooper's idle animation as the game's code draws it">
  <br><sub>The Overview tab, and the Assets tab with a game's own art.</sub>
</p>

| Tab | What it shows |
|---|---|
| Overview | Charts of the project's tasks by state, whole and per phase, and the time to finish |
| Phases | Each phase's tasks, who holds them, and its estimate |
| Claims | The task tree. Claim a task so the team sees it's yours, move it along, add sub-tasks |
| Features | The Feature Dump: ideas, most liked first. Like, comment, add, plan |
| Activity | A timeline of commits, task changes, ideas and GitHub, newest first |
| GitHub | The game repo's open bugs and pull requests with their checks |
| Assets | Every animation playing, or as a contact sheet, with its checks and the code that draws it |
| Scenes | Scenes on a timeline with named moments, a guided tour, and a free camera |
| World | An isometric arena to walk the game's character through |
| Code | The source repo's modules: outline, highlighted text, search |
| Palette | The color ramps, and which assets use a color |
| Checks | The asset checks; each one opens the frames it names |
| Diff | What changed in the art between two commits, or in your uncommitted copy |
| Live | A running game's stream |

In a terminal that draws images (Rex, Ghostty, Kitty, WezTerm) the art is real pixels. Elsewhere it is drawn in
text.

There is also a multi-pane **workspace**: your coding agent in the middle, and the studio's views around it. In
[Rex](#optional-integrations), `ggd workspace open` lays the panes out. In any other terminal it opens the studio right
there and prints the command for the agent pane.

A workspace window of its own (the Mac app opens one in Rex or tmux when setup is done) keeps out the sidecars other
tools open by themselves when your agent starts: a pane another program started is closed within a few seconds and the
layout is put back. Your own command prompts are yours: open or split as many as you like, and they stay. When the guard
can't tell how a pane was started, it leaves it alone. Set `"ownWindows": false` in `~/.config/glassgames/workspace.json`
to keep every pane.

## Your games

One studio holds as many games as you work on. Each game keeps its own tasks and ideas, art sources, mirror (or shared
repo) and live build; the team sees the games they are on, and switching the game in your own studio moves nobody
else's. The Mac app's **Games** page (the first section of Manage) shows a card for each: a thumbnail of the game's hero
resource (an asset or scene from its art; by default its first scene, else its first animation's first frame, else the
game's initials on graphite), its name, repo and last activity, **Open in studio**, and a settings button.

**Game Settings** are yours alone, per game, kept on your computer (`~/.config/glassgames/games/ID.json`) and apart from
the studio's own settings in `hub.json`: terminal layout (minimal, standard, verbose) and window (half or full), the
tab the studio opens on, its color theme (Slate, Midnight, Ember or Moss), your default coding agent with bypass and
start-by-default, and the hero resource. Anything you leave unset follows your workspace's settings. In the studio,
`:game` lists the games and `:game NAME` (or Ctrl-G for the next one) switches, starting the studio again on it.

```sh
ggd games                                    # list them: name, repo, last activity, thumbnail
ggd games add --folder ~/GlassGames/moon     # or --github OWNER/NAME, --new-github OWNER/NAME (makes the repo), or --new [--name NAME]
ggd games open moon                          # the workspace on that game, with your settings for it
ggd games settings moon set theme ember      # layout, window, tab, theme, agent, bypass, default, hero
ggd games hero moon scene/dome               # the thumbnail's picture (none: back to the default)
ggd games thumb --refresh                    # draw the thumbnails again (they redraw by themselves when the art changes)
```

A studio from before this is a list of one game and works as it did. `hub.json` gains a `games` list when you add a
second; its first game stays the file's own `project` and `github`. Hosting mirrors every game; the shared studio shows
each game's art, tasks and ideas through the bridge, which keeps the games apart (a co-dev opens one with
`ggd workspace launch --game ID`). Only the first game's shared repo (a game without GitHub) goes through the studio's door.

## Install and set up

The whole setup is one command, `ggd setup`: it asks whether you host a studio for your team or join one, and does the
rest. It is resumable (run it again and it picks up where it stopped). `ggd open` is setup that ends in the studio: it
sets up first when the computer isn't yet, else opens the studio at once.

**Hosting a studio?** On a Mac or Linux, run the first line below. On Windows, use GlassGames Setup or the PowerShell
installer (below) and choose host.

**Joining one?** Your host sent you your own line (it has your invite in it): run that instead.

**With the installer:**

```sh
curl -fsSL https://glassgames.dev/install.sh | sh        # host: macOS and Linux; installs ggd, then runs ggd setup
```

The line setup prints for each co-dev has this shape. It is an example with placeholders, not something to paste:

```sh
curl -fsSL https://glassgames.dev/install.sh | sh -s -- --join glassgames --repo owner/name --invite URL
```

For a game kept without GitHub, `--repo` is `studio:NAME` instead of `owner/name`. Windows co-devs run the PowerShell
installer the same way:
`& ([scriptblock]::Create((irm https://glassgames.dev/install.ps1))) --join glassgames --repo owner/name`. A Windows
host runs it with `--host` instead. Signed builds
are on the [releases page](https://github.com/ozx4/glassgames/releases). The installer checks a signature, the
binary's checksum and (on a Mac) its code signature before it installs anything
([packaging/README.md](packaging/README.md)).

**On a Mac, with the app:** the macOS download (`ggd-darwin-arm64.dmg` for Apple silicon, `ggd-darwin-x64.dmg` for
Intel) holds GlassGames.app. Drag it to Applications and open it: it installs ggd and walks you through the same setup
in a window, hosting or joining, and asks before anything that reaches outside your Mac. The last page has an "Open
when installed" switch, on by default: when setup finishes, the studio opens in a Terminal window. The first time, that
means joining a studio first ([packaging/macos](packaging/macos)).

**On Windows, with the installer:** `ggd-win-x64-setup.exe` is GlassGames Setup, signed by Drycraf, Inc. It
installs ggd for you (no administrator prompt), carries git, and adds GlassGames to the Start menu, which opens the
studio. Its last page has an "Open when installed" switch, on by default: when setup finishes, the studio opens. The
first time, setup asks whether you host a studio or join one. A Windows PC hosts on GlassGames' own engine (Podman in
WSL 2) and asks once to install WSL if it's missing ([docs/hosting.md](docs/hosting.md#on-windows)). `ggd-win-x64.msi`
is the same installer as a bare MSI, for tools that deploy MSIs.

**Working on the game, no git needed.** In your game's folder:

```sh
ggd save "New boss fight"   # keep what you changed
ggd sync                    # bring in everyone's saves and share yours (through the studio, or GitHub)
ggd changes                 # what changed since your last save, and what isn't shared yet
ggd history                 # the last saves: when, whose, what
```

Underneath it's an ordinary git repo, so your coding agent works with it as it always does. A game without GitHub
shares through the studio: see [Without GitHub](docs/hosting.md#without-github).

**With your coding agent** (Claude Code): add this repo as a plugin marketplace, install the plugin, and run its command.
Claude asks you the questions, runs the steps, shows you each link to open, and asks before anything that reaches
outside your computer (GitHub invites, Tailscale invites).

```
/plugin marketplace add ozx4/glassgames
/plugin install glassgames@glassgames
/glassgames:setup
```

Any other agent can run `ggd skill show`, which prints the same guide, and drive `ggd setup --yes ...` with flags
(`ggd setup status --json` lists each step and the command that does it).

**From source.** You need Node 24 or newer and git.

```sh
git clone https://github.com/ozx4/glassgames.git
cd glassgames
npm install                                          # dev tools only; GlassGames has no runtime dependencies
mkdir -p ~/.local/bin && ln -s "$PWD/bin/ggd" ~/.local/bin/ggd   # ~/.local/bin must be on your PATH
ggd setup
```

`npm run build` makes a self-contained binary for your own computer (see [packaging/README.md](packaging/README.md)).

## Quick start (by hand)

What setup does for a host, step by step. Hosting itself is in [docs/hosting.md](docs/hosting.md). `ggd setup` writes
`hub.json` with or without an art source. `ggd init` is the by-hand way for a game that has one, so it needs
`--asset-command`: a command in the game's repo that prints its art as a manifest.

```sh
ggd init --game ../my-game --asset-command "node {repo}/tools/art.mjs"   # writes hub.json
ggd doctor                       # what this computer has, what each optional tool adds, what to fix
```

`ggd init` writes `hub.json` beside a source checkout, or `~/.config/glassgames/hub.json` for an installed `ggd`
(`--config FILE` picks another). In a checkout you can also start from the template: `cp hub.example.json hub.json`
(it is git-ignored because it names people).

For a game with no art source, run `ggd setup` instead: the studio runs, and its art tabs stay empty. Then:

```sh
ggd studio                       # open the studio
ggd sources                      # with an art source: lists the sources it found
ggd list                         # with an art source: every asset, with frames and timing
```

The project tabs (overview, phases, claims) and the Feature Dump need a `project` section in `hub.json` (`ggd setup`
writes one; by hand: `"project": { "name": "My Game", "refs": ["repo:my-game"], "phases": [] }`). Its tasks live in the
studio's own task list unless `hub.json` names another source:

```sh
ggd task add "Slime hop animation" --next "Squash on landing"
ggd task claim G6XN              # an id's last 4+ characters will do; in the studio, N adds a task and c claims one
ggd task list
```

A [work connector](docs/spec/work-connectors.md) (a GitHub Issues one is in
[examples/connectors](examples/connectors/github-issues/)) can hold the tasks instead: set `work.kind` in `hub.json`.

Useful commands:

```sh
ggd shot hero/run --strip       # (art source) a PNG of a whole animation
ggd check                       # (art source) asset checks; exit 1 on an error
ggd diff HEAD~3 HEAD            # (art source) what changed in the art
ggd export -o out/              # (art source) sprite sheet: atlas.png + atlas.json
ggd features                    # the Feature Dump
ggd feature add "A crafting system" --pitch "Parts from the world, combined at a bench"
```

The art commands need an art source. `--at REF` builds the art as any branch, tag or commit drew it, without touching your working copy. `ggd help` lists
every command.

## Host a shared studio, or join one

One person hosts: a Docker container that is its own Tailscale machine, with its own SSH door, plus a small service
(the bridge) on the host's own computer that serves the tasks, GitHub and the repo to it. Everyone else joins with SSH.

- [docs/hosting.md](docs/hosting.md): set up and run a shared studio.
- [docs/joining.md](docs/joining.md): join one, with your own agent beside it.
- [SECURITY.md](SECURITY.md): what the shared studio protects, and what it does not. Read it before you host.

The host can be a Mac, Linux or a Windows 10 or 11 PC. `ggd setup` does all of this (and the invites); `ggd host up` is
its core. On a Mac and on Windows it starts GlassGames' own container engine (Colima, or Podman in WSL 2; a studio made
on Docker Desktop stays on it); on Linux it says how to start the Docker engine. It then
installs the background service, builds and runs the container, and shows you the Tailscale sign-in link, which you approve in your browser. After that
the service keeps the container up, and `ggd host status` says how it is. The container stays the isolation boundary.

## Optional integrations

None of these is required. Each one adds something, and the studio works without it.

| Integration | What it adds |
|---|---|
| **Work connectors** | Any tracker as the task source, through a small program that speaks [the work connector protocol](docs/spec/work-connectors.md). |
| **Rex** | A terminal app by Superlogical that can hold the workspace's panes. In it you get real pictures for the art, key-release reporting for smooth movement in the World, and the multi-pane workspace layout. Without it, `ggd open` runs the studio in the current terminal and prints the agent pane's command; the art is drawn in text unless your terminal draws images. |
| **GitHub, through `gh`** | The GitHub tab and `:bug`, using the GitHub CLI signed in on the host. GlassGames stores no token. Set `"github": "owner/repo"` in `hub.json`. |
| **GlassWitness and BuildTime** | Two separate Drycraf tools that aren't public yet. GlassWitness can hold the project's tasks (`work.kind: "glasswitness-local"`) beside what earlier agent sessions decided. BuildTime adds time estimates for tasks and phases. Without them the studio keeps its own task list and shows no estimates. |
| **Claude Code and other coding agents** | The workspace's agent pane starts Claude Code, Codex, Gemini CLI, OpenCode, Antigravity and Hermes if installed. `ggd mcp` is an MCP server, so an agent can list assets, see a frame, check the art, compare commits and use the Feature Dump: `claude mcp add glassgames -- ggd mcp`. |

## Specs

- [Asset manifest, `glassgames/assets@1`](docs/spec/assets-1.md), with a [JSON Schema](docs/spec/schemas/assets-1.schema.json).
  Your engine's exporter prints this.
- [Live stream, `glassgames/live@1`](docs/spec/live-1.md), with a [JSON Schema](docs/spec/schemas/live-1.schema.json).
  Your game's dev build serves this.
- [Work connectors](docs/spec/work-connectors.md), with [JSON Schemas](docs/spec/schemas/): how a task tool plugs into the studio.

## Also in the box

- A web viewer (`ggd serve`) with sprite, animation, scene and diff viewers. It is off in the shared studio unless you
  set `HUB_WEB=1`.
- The Feature Dump's HTTP API for tools and agents.

## Contributing, conduct, license

- [AGENTS.md](AGENTS.md): for coding agents working on this codebase.
- [CONTRIBUTING.md](CONTRIBUTING.md): sign-off, checks, code style, how to propose a connector or adapter.
- [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)
- [SECURITY.md](SECURITY.md): report a vulnerability, and the threat model.
- [LICENSE](LICENSE): Apache-2.0. [NOTICE](NOTICE). [TRADEMARKS.md](TRADEMARKS.md): the name and mark are not
  covered by the license.

<br>
<p align="center">
  <a href="https://drycraf.com"><img src="docs/media/glassgames-tile.png" width="66" alt="The GlassGames hat"></a>
  <br><sub>GlassGames is made by <a href="https://drycraf.com">Drycraf, Inc.</a>, copyright 2026.</sub>
</p>
