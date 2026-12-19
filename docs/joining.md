# Joining a shared studio

Your team lives in one shared terminal studio, hosted by someone on the team. Everyone works in it at once: tasks and
who holds them, the Feature Dump, and, if the game has them, bugs and pull requests and the game's art and world. Your own coding agent works on
your own computer, in your own clone of the game, right beside it.

If you want to host the studio instead, read [hosting.md](hosting.md).

## What you need

- **Tailscale**, signed in, with the studio's machine (`glassgames`) reachable on your tailnet. That is the case when
  you are on the same tailnet as the studio, or when the host shares the machine with you in Tailscale (accept the
  share when the invitation arrives).
- **GitHub access** to the game's repo, if the game is on GitHub: accept the invitation the host sends. You don't need
  it when the host's line says `--repo studio:NAME`; the game is then shared through the studio.
- A terminal. Any terminal reaches the studio (`ssh studio@glassgames`); where it can't draw pictures, the art is
  drawn in text. The workspace (your agent and the studio's panes laid out side by side, below) uses
  [Rex](https://www.superlogical.com/rex), a terminal app by Superlogical that can hold the panes. Rex is optional: in
  another terminal, `ggd open` runs the studio right there and prints the agent pane's command, to run in a second
  terminal.
- **git**. (Node 24 or newer only if you run GlassGames from a source checkout; the installer's `ggd` carries its own.)
- A coding agent, if you want one in your workspace (Claude Code, Codex and others; see
  [README](../README.md#optional-integrations)).
- Whatever your game needs to build and test on your own computer.

## Join with an invite code

If your host sent you a code like `K7QM-2DXR-9PFA-3HWE`:

```sh
ggd join K7QM-2DXR-9PFA-3HWE
```

If you don't have GlassGames yet, this installs it and joins in one go: `curl -fsSL https://glassgames.dev/install.sh |
sh -s -- --code K7QM-2DXR-9PFA-3HWE`. On Windows, in PowerShell:
`& ([scriptblock]::Create((irm https://glassgames.dev/install.ps1))) --code K7QM-2DXR-9PFA-3HWE`.

In the GlassGames app (Mac or Windows), choose to join a studio and type the code on the Your invite page. The code is
all you need: the app shows the studio, the game and the role it carries (`ggd join CODE --peek` shows the same in a
terminal, and does nothing else), then sets everything up and waits for your host's yes. Terminal setup takes the code
too: when `ggd setup` asks where to join, type the code.

You can also ask your coding agent: "Join my GlassGames studio: follow https://glassgames.dev/ggd-agents-join with
invite code K7QM-2DXR-9PFA-3HWE". That walkthrough is [ggd-agents-join.md](ggd-agents-join.md).

Here's what `ggd join` does:

1. Looks up the code.
2. Shows a Tailscale link to accept, if the studio is on another tailnet.
3. Clones the game.
4. Asks your host to let you in, and shows a four-character check value: read it to your host if they ask.
5. Waits for your host to approve you. The code works once and expires (usually after a day); if it's used or expired,
   ask for a new one.

## One-time setup: `ggd setup`

The host sends you one line. Run it, and answer setup:

```sh
curl -fsSL https://glassgames.dev/install.sh | sh -s -- --join glassgames --repo owner/name
```

(That is the shape of the line, with placeholders. Paste your host's, not this one.)

If the host made you an invite link, the line carries it, and setup opens it for you so you can accept the share
(there is no email to wait for):

```sh
curl -fsSL https://glassgames.dev/install.sh | sh -s -- --join glassgames --repo owner/name --invite https://login.tailscale.com/admin/invite/CODE
```

Setup accepts only Tailscale's own invite links (`https://login.tailscale.com/admin/invite/...`). In a terminal it opens
the link and waits for you to press Enter, then checks that the studio is on your tailnet; a coding agent shows you the
link instead. (Windows, in PowerShell: `& ([scriptblock]::Create((irm https://glassgames.dev/install.ps1))) --join glassgames --repo owner/name --invite URL`. Or, with GlassGames already installed: `ggd setup --join glassgames --repo owner/name`.
In Claude Code, `/glassgames:setup` does it with you; `ggd skill show` is the guide for any agent.)

Setup checks that Tailscale is installed and signed in, that the studio's machine is on your tailnet (if it isn't, accept
the share the host sent), clones the game's repo with `gh` if you don't have it, saves the workspace settings for the shared
studio, and checks that `ssh studio@HOST` reaches it. It ends by offering `ggd workspace open --remote studio@HOST --repo PATH`. Run it
again any time: it skips what is done.

A game without GitHub: your host's line says `--repo studio:NAME`. Setup clones the game from the studio itself
(over the same SSH door, no keys) into `~/GlassGames/NAME`. From then on, `ggd sync` in that folder brings in
everyone's saves and shares yours; `ggd save` keeps your changes in between.

### By hand

Get the game. If it is on GitHub:

```sh
git clone https://github.com/OWNER/GAME.git           # your game's repo (the host tells you which)
```

If the host's line says `--repo studio:NAME`, the game has no GitHub repo, and setup clones it from the studio over
SSH (no keys) once the studio is reachable on your tailnet. With ggd installed, the equivalent of the host's line is:

```sh
ggd setup --join glassgames --repo studio:NAME          # clones into ~/GlassGames/NAME, and does the rest of setup
```

To get ggd from source (do this before the `ggd setup` line above), if it isn't installed:

```sh
git clone https://github.com/ozx4/glassgames.git
mkdir -p ~/.local/bin && ln -s "$PWD/glassgames/bin/ggd" ~/.local/bin/ggd   # ~/.local/bin must be on your PATH
```

Check that you can reach the studio. The studio asks Tailscale who you are, so there are no keys:

```sh
ssh studio@glassgames
```

You land in the studio as yourself, with your name at the top and whoever else is in. `q` leaves. If it says you're
not on the studio's list, send the host your Tailscale login (the email Tailscale shows you, like `alex@example.com`).

## Every day: your workspace

From your clone of the game, `ggd open` opens your workspace. The longer form:

```sh
cd mygame
ggd workspace open --remote studio@glassgames --repo "$PWD"
```

In another terminal than Rex this opens the studio in that terminal and prints the command for your agent pane, to run
in a second terminal. In Rex, the first time, a popup asks how you want it. Pick a layout:

- **Minimal**: your agent and the studio.
- **Standard**: plus the activity feed.
- **Verbose**: tasks, timeline, features and the world too.

Then pick **50/50** beside the terminal you're in, or a **full window**. `ggd workspace open --setup` asks again. In
the studio, `:layout verbose full` changes it and reopens the workspace.

The middle pane is your agent. Pick one (Claude Code, Codex, Gemini and others if you have them), tick **bypass
permissions** if you want it to work without asking, and **make this the default** to start it straight away next
time. When it exits you're back at the picker. The other panes are views of the shared studio, each opened with
`ssh studio@glassgames pane VIEW`. The remote and repo are saved, so later runs need no flags. `--local` goes back to
a local studio.

## How work flows

- **Tasks** (Claims): pick one, `c` claims it so everyone sees it's yours, `>` moves it on (ready, in progress,
  done). `n` adds a sub-task. Devs claim and move; viewers look.
- **Your agent works in your clone**, on a branch, and opens a pull request. Your game's own agent instructions
  say how. In the studio, `w` on a task, idea or bug copies a ready command with the task's brief, to paste into your
  agent pane.
- **Ideas** go in the Feature Dump: `n` adds one (devs), `l` and `d` like or dislike, `c` comments.
- **Bugs** go to GitHub through the studio: `:bug what's wrong | how to make it happen`. The GitHub tab shows open
  bugs and pull requests with their checks. Both need a game on GitHub; with a game kept in the studio they're off.
- **The art** (if the host set up an art source): Assets and Scenes show what the game's art code draws,
  rebuilt as the repo changes.
- `?` in the studio lists every key. Tab moves between tabs.

## What the studio won't do

It is a shared room, so it has no shell, no editor and no way to type a file path or reach another machine. Your
editor and your agent are on your own computer. Things that go out under the host's GitHub sign-in (bugs and comments
on pull requests) say who wrote them. Commenting on GitHub needs the dev role.

## When something is off

- "You're not on this studio's list": the host adds your Tailscale login to the studio's people.
- Pictures drawn as blocks of text: your terminal doesn't show images. Rex does.
- Held keys in the World stutter: Rex reports key releases. Other terminals move one step per key press.
- `ssh` can't connect or times out: Tailscale isn't running, or the studio's machine isn't reachable on your tailnet yet (accept the share, if the host sent one).
- `ssh` runs nothing else: that is on purpose. The studio's SSH login starts the studio and nothing more, whatever you ask for.
