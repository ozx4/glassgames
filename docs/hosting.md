# Hosting a shared studio

A shared studio is one GlassGames terminal studio that everyone on your team uses at once. It runs in a container
(on a free, open-source engine by default) that is its own Tailscale machine, with its own SSH door. Co-devs join with `ssh studio@glassgames` and see the same tasks, ideas,
bugs, art and live game, with a line at the top saying who else is in.

This page is for the host (the studio's owner). Co-devs read [joining.md](joining.md). Before you host, read the
[threat model](../SECURITY.md#threat-model-of-the-shared-studio): it says what you are trusting.

The host can be a Mac (the bridge runs as a launchd service and listens on loopback) or Linux (a systemd user service
listening on a Unix socket the container mounts) or a Windows PC (a scheduled task; see [On Windows](#on-windows)).
The steps are the same except where a step says "On Linux" or "On Windows".

**On Linux, enable linger.** The bridge is a systemd user service, and a user service stops when you log out unless
your account lingers. Run `loginctl enable-linger $USER` once, so the studio keeps running after you log out and
starts at boot. `ggd setup` reminds you when your account doesn't linger, and `ggd setup status` notes it.

Two terms below. The **bridge** is the small service on your own computer that the container asks for tasks, GitHub
and the repo. The **runner** is the container's root helper that starts git and the game's art command as an
unprivileged user (the **builder**).

## How it fits together

```
 co-dev's computer                      your computer (the host)
 ┌───────────────┐   SSH over the       ┌──────────────────────────────┐
 │ ssh studio@   ├─► tailnet ────────►  │ Docker container "glassgames"│
 │   glassgames  │                      │  - tailscaled + sshd (the    │
 └───────────────┘                      │    studio's own door)        │
                                        │  - studio sessions (user     │
                                        │    "studio", login shell =   │
                                        │    the studio, nothing else) │
                                        │  - runner (root) ─► builder  │
                                        └──────────────┬───────────────┘
                                                       │ HTTP + token: one port (Mac)
                                        ┌──────────────▼───────────────┐ or one socket (Linux)
                                        │ bridge on 127.0.0.1:8791     │
                                        │  - your task list            │
                                        │  - GitHub through your gh    │
                                        │  - a read-only repo mirror   │
                                        └──────────────────────────────┘
```

- The container is the only thing of yours a co-dev reaches on your tailnet. Your own computer is never shared.
- The door is OpenSSH inside the container, not Tailscale SSH: see [How people get in](#how-people-get-in).
- The bridge is the only way the container reaches what lives on your computer: your tasks, your GitHub sign-in,
  the game repo, and, if you use it, BuildTime estimates (see Optional integrations, below). It listens on loopback only (or a socket only you can open, on Linux) and wants a
  token that only the container holds.
- Code from the game's repo (the exporter that draws the art) runs in the container as an unprivileged user with no
  access to your computer or local network.

## What you need

- A computer that stays on while the team works: a Mac, Linux or Windows PC. A Mac needs nothing else for the container (macOS 13 or newer):
  GlassGames sets up its own free container engine (see [The container engine](#the-container-engine)), with no Docker
  Desktop, no Homebrew and no admin rights. Windows does the same with Podman on WSL, with one Windows prompt to
  install WSL if the PC lacks it (see [On Windows](#on-windows)). Linux uses Docker Engine.
- A Tailscale account. The studio's machine signs in with a link you approve in your browser; an auth key is optional.
  You need no admin rights and no changes to your tailnet's policy.
- git. (Node 24 or newer only if you run GlassGames from a source checkout; the installer's `ggd` carries its own.)
- `gh`, signed in, if you want GitHub bugs and pull requests in the studio, and a game repo on GitHub. Both are
  optional: see [Without GitHub](#without-github).
- Optional: a game repo with an art exporter that prints a [`glassgames/assets@1`](spec/assets-1.md) manifest, passed
  as `--asset-command`. Without one the studio opens with no art; with one, the art tabs (Assets, Scenes, Code, Palette, Checks, Diff) light up. The
  task list and the rest of the studio work either way.

## Set it up: `ggd setup`

Run the setup. It is interactive in a terminal and resumable (its progress is in `~/.config/glassgames/setup.json`):

```sh
ggd setup --host
```

It asks one thing about the game: a local game by name, or a GitHub repo.

- **A local game:** `ggd setup --host --new-workspace --name NAME` makes `~/GlassGames/NAME` (see
  [Without GitHub](#without-github)).
- **A GitHub repo you have:** `ggd setup --host --github OWNER/NAME` clones it to `~/GlassGames/NAME` (with `gh` if
  you are signed in, else with git over https).
- **A new GitHub repo:** `ggd setup --host --new-github OWNER/NAME` starts the game in `~/GlassGames/NAME`, then makes
  `OWNER/NAME` on GitHub with `gh` and pushes the game to it (private; `--public` for a public repo). In a terminal,
  typing an `owner/name` GitHub doesn't have offers the same. The Mac app has it as New repo, under Connect GitHub.
- **Run in a game's git folder,** setup offers that folder. `--repo PATH` names a checkout you already have.

A new game (a local one, or a new repo) starts with a README, a `.gitignore` and a brief for your coding agent:
`AGENTS.md`, which Claude Code reads through `CLAUDE.md`. Until the game is stood up, the studio's agent pane starts
Claude Code or Codex on that brief, and the Mac app opens the agent when setup finishes. The agent asks what you want
to make and which engine, makes the project with one small playable thing in it, saves it for the team, and then
replaces the brief with the game's own notes.

Setup asks nothing about tasks, art or people: tasks live in the built-in list, the studio opens with no art unless you
pass `--asset-command`, and you are the studio's owner (setup reads your login from this computer's Tailscale). Add
co-devs later with `ggd host people add LOGIN ROLE`, or with Invite in the Mac app. If this computer is tagged on your
tailnet, setup offers to claim it for you (see Tagged devices; an agent passes `--claim-devices` after asking you), so
you can join from it. If nobody will join from this computer (a tagged server, say), answer no, or pass
`--done devices`. `ggd setup --claim-devices` claims it later.

Setup then installs the background service and runs `ggd host up`. The studio's machine joins your tailnet as an
ordinary machine of whoever approves its sign-in: setup shows the sign-in link and opens it, and approving it in your
browser is the only Tailscale step. There is no tag, no tailnet policy to edit and no API key. Setup invites no one and
sends nothing about people: a studio of one is done at the sign-in. It ends with `ggd host status` and a short summary
(the studio is ready, with its name and address). Bring people in afterward, from the Studio Manager's Invites page or by
asking your coding agent (see Invite a co-dev, below); for a game on GitHub, give their GitHub username there and the
GitHub invite goes with it (push for a dev, pull for a viewer), after your confirmation. Connecting your coding agent
(adding the MCP server to Claude Code) is optional too: setup completes without it, and the Studio Manager's
"Connect your coding agent" card adds it when you click. `ggd setup status --json` still carries the installer line as
`joinLine`.

A coding agent drives the same thing with flags and no prompts: `ggd setup --yes --host --new-workspace --name NAME`
(or `--github OWNER/NAME`, `--new-github OWNER/NAME`, or `--repo PATH`). Anything that reaches outside this computer
runs only with its own flag (`--new-github`, `--add-claude-mcp`). The old `--invite-github` and `--github-users` flags do
nothing now (setup says where invites live). `ggd setup status --json` lists each step (done, needed, blocked) and the
exact command that does it; `ggd skill show` prints the agent's guide. Keys are only ever files
(`--tailscale-api-key-file`, `--auth-key-file`), never a flag's value.

## On Windows

A Windows 10 or 11 PC hosts the way a Mac does: GlassGames runs the studio's Linux container on its own free engine,
Podman in a small WSL 2 machine, and a small background service on your PC (the bridge) answers it. No Docker Desktop.

**What you need:** nothing to install by hand. Tailscale and git as above (and `gh` if you use GitHub). **Only a host
ever needs more, and only once:** if the PC has no WSL, `ggd host up` asks to install it, and Windows shows **one
permission prompt** (the GlassGames window shows "Allow GlassGames to install WSL" first). Everything after that
(Podman, its machine, the container, updates) runs as you, with no administrator rights. People who join a studio need
neither WSL nor administrator rights: nothing here runs for them.

**`ggd host up` on Windows:**

- **WSL, if missing, once.** `ggd host up` asks first (a yes at the terminal, or `--allow-wsl` for scripts and the app's
  Allow button). It then downloads Microsoft's own WSL installer (`wsl.3.0.5.0.x64.msi`, about 350 MB, signed by
  Microsoft) and checks its SHA-256 against the one pinned in `src/tools.ts` **before** the prompt appears. The one
  elevated process holds the file open (so it can't change), checks the hash again, runs
  `msiexec /i wsl.msi /qn /norestart`, and turns on the Windows *Virtual Machine Platform* feature in the same prompt if it
  is off. Nothing else is ever elevated. If Windows says a restart is needed (a PC with the platform off usually does),
  `ggd host up` says so plainly, remembers it until Windows has restarted, and does not prompt again; restart and run it
  again. A PC that already has WSL (even one set up by hand) shows no prompt at all. Say no to the prompt and nothing is
  installed.
- **Podman, no installer.** GlassGames fetches Podman's own Windows release zip once (`podman.exe` with `gvproxy.exe` and
  `win-sshproxy.exe` beside it, pinned by SHA-256) into `%USERPROFILE%\.glassgames\tools\podman\6.2.1`. It adds nothing to
  the registry or your PATH, and never touches a Podman you installed yourself: every call names GlassGames' own machine
  (`--connection glassgames`).
- **The machine.** `podman machine init glassgames --user-mode-networking` the first time (it fetches Fedora's machine
  image, a few minutes), then `podman machine start`; a machine that is already running is fine. A WSL machine's size is
  set by WSL itself, not by Podman: by default every core, up to half your RAM, and a disk that grows as needed. To cap
  it, use `%USERPROFILE%\.wslconfig` (`[wsl2]`, `memory=8GB`), which applies to all your WSL machines.
- **The bridge address.** `ggd` writes a small `containers.conf` inside the machine (by base64 over `podman machine ssh`,
  then checks that Podman accepts it before restarting the machine) that makes the container's `host.docker.internal`
  the address that reaches your PC's loopback (`192.168.127.254`, which only user-mode networking has), so the studio's
  settings are the same as on a Mac.
- builds and runs the container as on a Mac (a Linux container). Folders and files go in as bind mounts from your drive
  (`C:\Users\you\...`), through WSL's `/mnt/c`;
- installs the bridge as a **scheduled task** named `GlassGames Bridge`, and opens the sign-in link in your browser.

**Docker Desktop is still there.** `ggd host up --engine docker` uses Docker Desktop (and starts it if it isn't
running), as before. A studio made on Docker Desktop stays on it.

**The task.** It starts when you log on and runs as you (by your account's SID) with limited rights, never elevated. It
runs the bridge through `conhost.exe --headless`, so there is no console window at all, and every Windows tool ggd
uses (`schtasks`, `icacls`, `whoami`, PowerShell) is run from `%SystemRoot%\System32` by full path. Its log is
`%LOCALAPPDATA%\glassgames\bridge.log` (older lines move to `bridge.log.1` past 5 MB), and a crash is logged there with
its stack before the bridge exits. **Kept running two ways:** the task restarts a minute after a failure (the faster
path), and a trigger every 5 minutes, forever, starts it again if it isn't running (the backstop, which doesn't depend
on how the exit code reaches Task Scheduler; a repeat while it runs does nothing). `ggd host up` checks what the task
really runs, not only the file it saved, and puts it right if it differs or its `ggd.exe` has moved. As on a Mac, the bridge is also the
service that keeps the container running while `ggd host up` has asked for it. Because it starts at *logon*, the
studio is up while you are signed in to Windows (a locked screen is fine; a restart with nobody signed in is not). At each
logon, and on the 5-minute repeat, the service starts the Podman machine if it isn't running (a machine that is already
running is fine) and then starts the container if it is stopped: a Podman machine doesn't bring containers back by itself,
so GlassGames does. Signing out ends your session and the machine with it; the studio is back about a minute after you
sign in.

**How the container reaches the bridge.** Through `host.docker.internal`, as on a Mac. The bridge listens on
`127.0.0.1` only; nothing listens on your network, and Windows Firewall has nothing to ask about. Podman's user-mode
networking (gvproxy) makes the connection from your PC itself, so it arrives on loopback. A token (a file only your account can
read) is needed on every call, and the container mounts it read-only.

**A shared PC.** The bridge listens on `127.0.0.1:8791`, a port every user on the PC can reach. If another user's
program holds that port first, the bridge can't start, and `ggd host status` says `port 8791 is in use by another
program (it isn't the bridge)`: it tells our bridge by a header only it sends, not by any answer on the port. Free the
port (`netstat -ano | findstr 8791` shows the process id), then `ggd bridge install`. Another user can't use *your*
bridge: every call needs the token, which only your account can read.

**Secret files.** Windows has no `chmod`: the host's folder, `hub.json`, the bridge token, the state file and a saved
auth key are locked to your account with `icacls` (inheritance removed, full control for you alone) when they are made; their folders are locked first, so a file never exists open to others, not even for a moment.
The bridge checks its token file the same way at every start.

**Stop it:**

- `ggd host down` stops the container and tells the service to leave it stopped. The task stays (your own studio uses
  the same bridge).
- `ggd bridge uninstall` removes the task (and `ggd host remove` removes the container and the host's files). You can
  also use Task Scheduler (`taskschd.msc`) or `schtasks /End /TN "GlassGames Bridge"` followed by
  `schtasks /Delete /TN "GlassGames Bridge" /F`.

**Status.** `ggd host status` shows `service  running (scheduled task "GlassGames Bridge"), answering on 127.0.0.1:8791`,
then the engine, the container and Tailscale as on a Mac. A join request shows a Windows notification ("Join request: ...");
approve it with `ggd host approve ID`, your agent, or `ggd manage`.

## How people get in

**The door.** Co-devs reach the studio through its own SSH server, OpenSSH in the container (`docker/sshd_config`),
not Tailscale SSH. It is limited on purpose:

- Reachable only over the tailnet. The container's firewall refuses port 22 on every other interface, and refuses it
  on loopback too, so nothing on the studio's machine can open the door to itself.
- Only the `studio` user. Its password is locked, and its login shell starts the studio, one view of it
  (`ssh studio@glassgames pane VIEW`), or git for the shared repo, and nothing else.
- No forwarding of any kind, no subsystems such as sftp, no environment from the client, no user rc files.
- At most 16 connections at once from one address (where the kernel supports it).

**Who is connecting.** The door asks Tailscale whose address the connection came from (`tailscale whois`) and looks
that login up in the studio's people. Anyone not in the people is turned away. The studio machine's own tailnet
addresses are never anyone: the machine belongs to whoever signed it in, so a program running there would otherwise
look like its owner. See the [threat model](../SECURITY.md#threat-model-of-the-shared-studio).

**What the studio reaches.** The studio opens no connection to the tailnet's other machines, except the ports of live
game streams on other machines that you list in `hub.json` `shared.live`. Its SSH host keys are kept with the
machine's Tailscale state, so they survive restarts and rebuilds.

**Who can reach the machine.** The studio's machine is an ordinary machine of the person who approved its sign-in, so
a co-dev on the same tailnet reaches it directly. A co-dev on another tailnet needs the machine shared with them in Tailscale (the invite
link below does that).

**Which tailnet.** The studio's machine joins the tailnet of whichever account approves its sign-in: the account the
browser was signed in to at the time, which may not be the tailnet your own computer is on. When the two differ,
`ggd host status` says so ("the studio is on A, this computer on B"), and devices on your computer's tailnet can't
reach the studio. To move it, run `ggd host tailscale move` (or press **Move to another tailnet…** on the Studio
Manager's Studio tab) and approve the new sign-in with the right account; `--auth-key-file F` signs it in with an auth
key from that tailnet instead. Moving keeps the game, its mirror and its people, and drops what only meant something on
the old tailnet: machines let in by their node ID, and open invite codes (make new ones).

**Who is on the studio's tailnet.** `ggd host tailnet` lists everyone the studio's machine can see: each person once,
with their devices, and each tagged machine on its own. Being on the tailnet lets nobody in: everyone starts at Deny.

```sh
ggd host tailnet                                   # who is there, and Allow or Deny for each
ggd host tailnet allow sam@example.com --role dev  # let them in as dev (or viewer)
ggd host tailnet deny sam@example.com              # take them out, and remember the Deny
ggd host tailnet allow sam@example.com --role dev --after-deny   # undo a Deny: a second yes
```

A person is allowed by their login, so any device signed in as them comes in; a tagged machine is allowed by its own
node ID, never by its tags. Allow gives viewer or dev; owners are changed with `ggd host people`. Undoing a Deny you set
takes `--after-deny`, and the Studio Manager asks twice. A join request from someone you denied isn't approved until you
allow them here. The Studio Manager's Studio tab shows the same list with Allow and Deny for each row; no MCP tool can
allow anyone.

### By hand

The same steps without `ggd setup`. One command does the core, and it is safe to run again: `ggd host up` makes sure everything is running.

1. **Get the code and a config.** `hub.json` is your own config for your own computer (`name`, `sources`, `project`
   and, if the game is on GitHub, `github`; see [hub.json](#hubjson) below). It names people, so it is kept out of git.

   ```sh
   git clone https://github.com/ozx4/glassgames.git
   cd glassgames
   cp hub.example.json hub.json     # edit it; a shared studio needs "project"; "github" is optional
   ```

2. **Run `ggd host up`.**

   ```sh
   ggd host up --people you@github=owner,friend@github=dev
   ```

   It asks only what it can't work out (who may join, if you didn't say), and each answer has a flag, so scripts need
   no prompts. It then:

   - gets the container engine ready. On Windows that is GlassGames' own Podman (see [On Windows](#on-windows)). On a Mac that is GlassGames' own Colima: the first time it downloads three
     pinned programs (checked by SHA-256) and a Linux image, which takes a few minutes, and shows progress; later it just
     starts the VM if it isn't running. A host that already runs on Docker Desktop or OrbStack keeps using it (see
     below). On Linux it says how to start Docker Engine;
   - installs the background service if it isn't (the bridge, a launchd agent or a systemd user service; the same
     one `ggd bridge install` makes);
   - writes the container's config into `~/.config/glassgames/host/` (mode 700, files 600) from your `hub.json`
     and the people list (below);
   - builds the image (`docker build`), and runs the container (`docker run`, with the flags
     `docker-compose.yml` has). When the image or the settings change, it makes the container again; the volumes stay;
   - watches the container's log for Tailscale's sign-in link, prints it, and opens it if you are at a terminal.
     Approve the machine in your browser. Or give it an auth key instead: `--auth-key-file PATH` (it keeps a copy,
     mode 600, never prints it, and mounts it as a file only root in the container can read);
   - prints `ggd host status`.

   The build context is the source tree, or, for a packaged `ggd`, the files the Dockerfile needs, which are embedded in
   the executable and extracted to `~/.cache/glassgames/context/<hash>` (`$XDG_CACHE_HOME` when set; mode 700). So a
   packaged `ggd` hosts the studio with no checkout, no registry and no published image. The image is labelled with
   that hash. When the code in `ggd` is newer than the code in the running studio, `ggd host status` says "the studio
   runs older GlassGames code: ggd host up updates it", and so does `ggd setup` (its `host-up` step is needed again):
   re-running setup, or the installer, updates the studio. `ggd update` does it without a reinstall: it replaces ggd, then rebuilds the
   studio (docs/updates.md).

3. **Invite co-devs** with `ggd host invite` (see Invite a co-dev, below), or to the game repo on GitHub and send them [joining.md](joining.md).

### In the background

The service (the bridge) is also the GlassGames service: while `ggd host up` has asked for the studio to be up, it
checks every minute that Docker is reachable and the container runs. A stopped container is started; a missing one is
made again from the saved settings. Each action is one line in the service's log. `ggd host down` turns this off.
After a restart (or if the engine stops), the service starts GlassGames' own engine itself, then the container
comes back: nothing to turn on at sign-in. A host that runs on Docker Desktop still depends on Docker Desktop's own
"Start Docker Desktop when you sign in" setting.

### The container engine

`ggd host up --engine colima|podman|docker` chooses it for a new host; `ggd host status` names the one in use.

| Engine | Where | What it is |
|---|---|---|
| `colima` (the Mac default) | macOS | A GlassGames-owned [Colima](https://github.com/abiosoft/colima) profile (`glassgames`, vz virtual machine, docker runtime) with its own [Lima](https://github.com/lima-vm/lima) and docker CLI. Free and open source (MIT, Apache 2.0); no separate Docker install, Homebrew or admin rights. |
| `podman` (the Windows default) | Windows | A GlassGames-owned [Podman](https://github.com/containers/podman) machine (`glassgames`, a WSL 2 distro with user-mode networking), driven by its own `podman.exe`. Free and open source (Apache 2.0); no Docker Desktop. A host needs WSL, installed once with one Windows prompt if missing; everything else runs without administrator rights. |
| `docker` | Mac, Linux, Windows | The docker the computer already has: Docker Desktop (paid for companies over 250 people or $10M revenue), OrbStack, or Docker Engine on Linux. |

How the managed engine behaves:

- **Its own folders.** The programs are under `~/.glassgames/tools/<name>/<version>/` (license texts in `LICENSES/`),
  the VM and its disk under `~/.glassgames/engine/vm` (`GLASSGAMES_TOOLS_HOME` and `GLASSGAMES_ENGINE_HOME` move them).
  `ggd` reaches the engine by its own socket (`DOCKER_HOST`) and its own docker config, so it never reads or changes
  your current docker context, never starts, stops or edits your own Colima profiles (`~/.colima`), and never touches
  `~/.ssh/config`.
- **Pinned downloads.** Colima, Lima and the docker CLI (on Windows, Podman and, only if WSL is missing, Microsoft's WSL
  installer) are fetched once from their projects' release pages; each file is checked against a SHA-256 pinned in
  `src/tools.ts` before anything is unpacked or run.
- **Folders the VM shares.** Only the folders the studio's container binds, read-only: the host state folder
  (`~/.config/glassgames/host`, with the generated config and any auth key), the bridge's data folder (the token) and the
  repo mirror, wherever they are. The VM runs your co-devs' build commands, so it does not see the rest of your home
  folder (`~/.ssh`, `~/.aws` and the like are not in it). If the VM was started sharing different folders (a new
  place for the mirror, say), `ggd host up` restarts it with the right ones. A folder the VM can't see would show up
  empty inside the container, so `up` (and the service, when it makes the container again) checks every bound path
  inside the VM and stops with a message instead. A single file whose folder would share a whole volume or your home
  folder, and a folder too broad to share (`/`, `/Users`), are refused: keep the studio's files in a folder of their own.
- **One start at a time.** Starting, stopping and deleting the VM take a lock shared by `ggd host up`, the service and a
  second `ggd`; `up` also switches the service's supervisor off while it works and back on after. A `colima start` that
  hangs is ended after 15 minutes. `ggd host down` and `ggd host remove` stop the VM (it holds 4 to 6 GiB while it runs);
  `up` starts it again.
- **Same folders everywhere.** The engine's folder, the tools folder and the bridge's port the host was made with are
  kept in the host state, so setup, the app, the service and its supervisor find the same VM, tools and port without any
  environment variable (`GLASSGAMES_ENGINE_HOME`, `GLASSGAMES_TOOLS_HOME` and `GLASSGAMES_BRIDGE_PORT`, a whole number
  from 1024 to 65535, only choose them for a new host).
- **Resources.** Half your cores (2 to 4), 6 GiB of memory on a 16 GiB Mac or more (4 below), a 100 GiB sparse disk.
- **Existing hosts.** A studio made before engines were recorded (0.2.x, on Docker Desktop) stays on Docker, with its
  volumes: `ggd host up` records `docker` and the engine your shell points at (`DOCKER_CONTEXT`, else a local
  `DOCKER_HOST` socket, else the docker context current then, so a later `docker context use` doesn't move it; a remote
  `DOCKER_HOST` is refused) and starts no VM. To move a studio to the managed engine, `ggd host remove --purge` and run `ggd host up`
  again: its data and Tailscale sign-in live in the engine's volumes, so a move starts them afresh, and `--engine` on
  an existing host is refused rather than done silently.
- **Removing it.** `ggd host remove --purge` also deletes the VM and its disk. The downloaded programs stay in
  `~/.glassgames/tools`.

### Commands

| Command | What it does |
|---|---|
| `ggd host up [--engine colima\|podman\|docker] [--allow-wsl]` | Make sure everything is up (see above). Safe to run again. `--engine` chooses the container engine of a new host; `--allow-wsl` lets a Windows host's PC have WSL installed (the one Windows prompt) without asking. |
| `ggd host status [--json]` | One line each: the service, the engine, the container (and its uptime and image), Tailscale (online, its name, or sign-in needed), the mirror's last commit, how many people may join. Then ok, or what to do. |
| `ggd host people add LOGIN ROLE` | Let a person in (viewer, dev or owner). Restarts the container to apply it, which ends every session. |
| `ggd host people remove LOGIN` | The same, the other way (their claimed devices too). Also unshare the machine. |
| `ggd host invite [ROLE] [--hours N] [--github USER]` | An invite code for one person (see Invite a co-dev, below). `invite list` shows what is waiting; `invite revoke ID` takes one back. `--link` makes the older Tailscale link instead. |
| `ggd host requests`, `ggd host approve ID [--role R] [--github USER]`, `ggd host deny ID` | Who is waiting with a code, and your answer. |
| `ggd manage [--popout]` | The Studio Manager in a terminal: tabs 1 Games (`↵` open, `d` open by default, `a` add, `x` remove, `s` settings), 2 Engine (`i` install, `c` connect, `b` buy, `p` paste a license), 3 Invites, 4 Join requests, 5 People, 6 Studio, 7 Settings. A computer that doesn't host a studio shows Engine, Studio and Settings (1-3). Same tabs as the apps: `docs/studio-manager.md`. |
| `ggd host devices add TAG LOGIN` | Devices tagged `TAG` count as that person (see Tagged devices, below). `remove TAG`, `list`. |
| `ggd host logs [--follow]` | The container's log. |
| `ggd host context` | Prints the folder the image is built from (a packaged `ggd` extracts its embedded context there first). |
| `ggd host down` | Stop the container. The service, the studio's data and the Tailscale sign-in stay. |
| `ggd host remove [--purge]` | Remove the container and the host state. `--purge` also removes the volumes (the data and the sign-in). It never uninstalls the bridge service, which your own studio uses. |

### Without `ggd host up`

`ggd host up` does what these steps do. Use them if you want Docker Compose to own the container instead. The people in
`docker/hub.json` decide who is let in, as above; no tailnet policy is involved.

1. `ggd bridge install` (a launchd or systemd user service; makes `data/bridge.token`). On Linux the bridge listens on
   `$XDG_RUNTIME_DIR/glassgames/bridge.sock`; run `loginctl enable-linger $USER` so it outlives your login.
2. Copy `docker/hub.example.json` to `docker/hub.json` and edit it: `people`, `sources`, `project`, `github`, and
   `shared` (`"bridge": "http://host.docker.internal:8791"` on a Mac, `"unix:/run/bridge/bridge.sock"` on Linux).
3. Put a Tailscale auth key in `docker/secrets/ts-authkey` (mode 600, never committed), or leave it out and sign in
   with the link in the container's log.
4. `docker compose up -d --build`. On Linux: `export STUDIO_UID=$(id -u)` and add
   `-f docker/compose.linux.yml` (it mounts the bridge's socket folder).

To try the container before anyone joins, run it with `HUB_TAILSCALE=0` and open a session from inside it:

```sh
docker exec -it -u studio <container> node /app/src/studio/app.ts --as someone@example.com --role dev
```

With Tailscale off nobody can be identified, so only this local test works.

## Without GitHub

A host can keep everything on its own computer. For a local game, `ggd setup --host --new-workspace --name NAME` (or a
name typed when setup asks) starts one: `~/GlassGames/NAME`, a git repo with a README and a first commit. Without
`--name` the folder is `~/GlassGames/workspace-ID`. Setup then makes the team's shared repo beside it,
`~/GlassGames/NAME.git`, and points the folder at it. Run again, setup reuses a folder it made. hub.json names both (the project's `repo` and `shared`) and has no `github`; the studio's
GitHub tab stays off and setup leaves the GitHub invites out.

The shared repo is where everyone's work meets, the way GitHub would hold it:

- **Co-devs reach it through the studio**, over the same SSH door as the studio itself (no keys, no accounts). The
  line setup gives you for them carries `--repo studio:NAME`, so their setup clones it into their own
  `~/GlassGames/NAME`.
- **Devs and owners share changes; viewers can fetch but not share.** Nothing is ever deleted or moved backward:
  every push moves a branch forward from what the pusher last had, or is refused.
- **The studio never writes your files.** A fetch is served from a read-only copy the bridge keeps in the mirror
  folder; a push is handed to the bridge on your computer, which checks the person's role and applies it. The studio
  builds what has been shared.

Nobody needs git for any of it (`ggd save`, `ggd sync`, `ggd changes`, `ggd history`; see the README), and coding
agents still find an ordinary git repo in every folder.

## hub.json

`hub.json` is your settings. With `ggd host up`, the container's config is made from it: the project's name, refs and
phases and `github` go in (they turn the studio's project and GitHub tabs on; what those show comes through the bridge),
and `work`, the project's `repo` and its BuildTime settings stay on your computer. The people come from `ggd host people`.
By hand, `docker/hub.json` is the container's. The fields the shared studio uses:

| Field | What it does |
|---|---|
| `name` | The studio's name. Default `GlassGames`. |
| `hostnames` | The names the studio answers to. Anything else is refused. |
| `people` | Tailscale logins and their roles. See below. |
| `devices` | Tagged devices that count as a person: `{ "tag:owner-mac": "you@example.com" }`. See Tagged devices, below. `ggd host devices` keeps its own copy once used. |
| `sources` | Game repos plus the command that prints their art manifest. Each has an `id` (lowercase letters, digits, dashes), a `repo` path, a `command` list (`{repo}` becomes the repo path) and optional `paths`. |
| `project` | The project: its `name`, the `refs` that mark its tasks, its `phases`, and (optional) BuildTime settings. |
| `games` | More than one game: a list of `{ "id", "name", "project", "github", "sources" }`, the first being the file's own `project` and `github`. `ggd games add` writes it. Every game's repo is mirrored; the shared studio shows each game's art, tasks and ideas (the bridge answers for the game a request names), and only the first game's shared repo goes through its door. A co-dev opens a game with `ssh studio@HOST game ID` (or `pane VIEW ID`). |
| `github` | `owner/repo`. Bugs and pull requests in the studio. Optional: without it the studio mirrors the project's `repo` folder (see Without GitHub). |
| `shared` | `bridge` (where the container reaches the bridge: `http://host.docker.internal:8791` on a Mac, `unix:/run/bridge/bridge.sock` on Linux), `tokenFile` (absolute path), `live` (allowed `host:port` streams). |
| `hosting` | Read only by `ggd host up`. `sources`: a source's command as the container runs it, by source id (default: the source's own, with a host path in the first word cut to its name, so `/Users/x/.dotnet/dotnet` becomes `dotnet`). `toolchains`: `["dotnet"]` adds the .NET SDK to the image. `hostname`: the machine's name on the tailnet (default `glassgames`). `tags`: Tailscale tags, like `["tag:glassgames"]`; none by default (see [A tagged studio](#a-tagged-studio)). |
| `localOwner` | Must be `false` for a shared studio. The config loader refuses `shared` together with `localOwner`. |

Environment settings read by the container's entrypoint: `TS_HOSTNAME` (the machine's name, default `glassgames`),
`HUB_SYNC` (which mirror folders to check out, space separated), `HUB_WEB` (`1` also serves the web viewers on 8790,
off by default), `HUB_TAILSCALE` (`0` turns Tailscale off, for trying it) and `BRIDGE_PORT` (the one host port the
firewall opens, default 8791).

### Roles

`people` maps a Tailscale login to a role. Logins are compared without regard to case, and listing one twice is an
error. A login not on the list can't join; a tagged device can't join either (no person is behind it), unless it is
claimed (below).

| Role | In the studio |
|---|---|
| `viewer` | Looks at everything. Likes and comments on ideas. Files bugs. |
| `dev` | Also claims, releases and moves tasks, adds tasks and ideas, plans ideas, comments on GitHub, rebuilds art, builds old commits (and asks BuildTime, if you use it). |
| `owner` | Everything `dev` can. Roles are ordered viewer, dev, owner. |

The container copies its config when it starts (so builds can't read it), and a studio session keeps its role until it ends.
A change to the people restarts the container, which ends every session.

### Tagged devices

Some tailnets tag their people's computers (`tag:owner-mac`, say) so that a login alone, on an untagged device, gets
nothing. A tagged device has no login: Tailscale names it by its tags, so the studio can't tell whose it is. Claim it
for the person:

```sh
ggd host devices add tag:owner-mac you@example.com
```

If nobody joins from a tagged computer, leave it out. A tagged server the team never signs in from needs no claim:
answer no when setup asks, or pass `--done devices`. The computer then counts as nobody, and (for a tagged studio) the policy lines never name
its tag. `ggd setup --claim-devices` claims it later.

A tagged device then gets in as a person only when every tag it carries is claimed for that same person (a device
tagged `tag:owner-mac` and `tag:server` stays out unless both are claimed for them). A person with claimed devices is
known only on them: their login on an untagged device is refused, as such a tailnet intends. A tagged studio's policy
lines then name the tag instead of the login. `ggd setup` says so when the computer it runs
on is tagged and unclaimed. The studio's own tag (`hosting.tags`) can't be claimed.

A claim trusts the tag: whoever may put that tag on a machine (its `tagOwners` in your tailnet policy) can make a
device that counts as that person. Claim only tags that admins alone own, like `"tag:owner-mac": ["autogroup:admin"]`.

## A tagged studio

By default the studio's machine is untagged. A tailnet whose policy names a tag can have a tagged studio instead:
`"hosting": { "tags": ["tag:glassgames"] }` in `hub.json` (or `ggd host up --tags tag:glassgames`). These are the facts:

- Tailscale refuses a tagged machine's sign-in until the policy has a `tagOwners` entry for its tag.
- With a tag, `ggd host up`, `ggd host status` and `ggd setup` print policy lines, and setup's `tailscale-policy` step
  is needed (untagged, it is skipped). The lines are the `tagOwners` entry, a grant from the people to the tag on `tcp:22`, and an SSH
  rule for the user `studio`. The studio's door is OpenSSH, not Tailscale SSH, so the SSH rule is not needed for
  co-devs to get in; the grant is what lets them reach port 22.
- Setup shows the lines, copies them and opens the admin console's policy page. With `--tailscale-api-key-file PATH
  --apply-tailscale-policy` it merges them for you: it adds only what is missing, never removes or reorders anything,
  has Tailscale validate the result, shows the diff and writes only after your yes. A
  policy with comments keeps every byte, and setup leaves a policy it can't merge safely to you, printing the lines.
  `--done tailscale-policy` records lines you added by hand.
- Co-devs still reach the studio through its own SSH door, and the door still decides who they are by whois and the
  studio's people. A tagged device is nobody until claimed (see Tagged devices).

## Optional integrations

None of these is needed to host. GlassWitness and BuildTime are separate Drycraf tools that aren't public yet.
BuildTime gives the studio time estimates for tasks and phases, asked through the bridge, and GlassWitness can hold the
project's tasks (`work.kind: "glasswitness-local"`). Without them the studio keeps its own task list and shows no
estimates. Rex, a terminal app by Superlogical, can hold the workspace's panes; without it `ggd open` runs the studio in
the current terminal and prints the agent pane's command. See the
[README](../README.md#optional-integrations).

## Invite a co-dev

### With an invite code

```sh
ggd host invite            # a dev; ggd host invite viewer for a viewer
```

This prints a code like `K7QM-2DXR-9PFA-3HWE`, the line the co-dev runs (`ggd join CODE`), and a line to paste
into their coding agent, which points it at [ggd-agents-join.md](ggd-agents-join.md). Your coding agent can make one
too, with the glassgames MCP server's `make_invite` tool.

**A code lets someone ask to join, and nothing more.** When they run `ggd join CODE`, the studio's door asks Tailscale
who they are, then records a join request for you. Nobody comes in until you approve that exact request:

- **Who is waiting:** `ggd host requests` shows each request: who it is (a Tailscale login, or a machine's name and
  tags), the role it asks for, and a four-character check value that the joiner also sees. Ask them to read theirs if
  you aren't sure the request is theirs.
- **Answer:** `ggd host approve ID` lets them in (`--role viewer` gives another role). `ggd host deny ID` turns them
  down.
- **The same from anywhere:**
  - your coding agent: the `join_requests`, `approve_join` and `deny_join` tools, which it should only use on your word;
  - `ggd manage`, a screen with games, the engine, invites, requests, people, the studio and settings (`--popout` floats it in Rex);
  - the Mac app's Manage studio window.
  - A Mac or a Windows PC also shows a notification when someone knocks.
- **Approving applies at once,** to the running studio, without ending anyone's session.
- **A tagged machine,** such as a build server with no person's login, is approved as that one machine, by its
  Tailscale node ID. Another machine with the same tags stays out. `ggd host people remove machine:NAME` takes it out
  again.

What keeps a code safe:

- **One use, and short-lived.** Approving one request uses the code up. It expires after 24 hours (`--hours N` for
  longer, up to a week). `ggd host invite revoke ID` withdraws it.
- **Nothing readable is stored.** The code's first six characters are its id. The rest never leaves your computer and
  theirs. glassgames.dev keeps only a sealed box under the id, which can't be opened without the whole code, and
  deletes it once the code is used or revoked. Your computer keeps the id and a hash of the join token, never the code.
- **A leaked code buys a stranger a request.** You see who they are and turn them down.
- **Joiners on another tailnet.** By default a code works for someone on your tailnet. For someone on another one, make
  it with `--tailscale-api-key-file KEYFILE`. The code then carries a one-use Tailscale share link that lets them reach
  the studio's door, and the door still asks you.

### With a Tailscale link (older)

`ggd host invite ROLE --link` is the earlier way. Whoever accepts the link is let in, with no request for you to
approve, so prefer codes.

By hand you share the machine in the admin console and must know the co-dev's exact Tailscale login. An invite link does
both in one command, and learns the login for you:

```sh
ggd host invite dev --link --github alex-dev --tailscale-api-key-file ~/.config/ts-api-key
```

Running it is your explicit consent to what it does: it makes a single-use Tailscale share invite for the studio's
machine (`POST /api/v2/device/{id}/device-invites`) and, with `--github`, sends the GitHub invite to the game's repo
(`gh`: push for a dev, pull for a viewer, none for an owner). `--email ADDR` has Tailscale email the invite as well;
without it nothing is sent and you pass the line on yourself. It prints one line for the co-dev (and its Windows form):

```sh
curl -fsSL https://glassgames.dev/install.sh | sh -s -- --join glassgames --repo owner/name --invite https://login.tailscale.com/admin/invite/CODE
```

- **The key.** A Tailscale *user* API key, in a file only you can read (mode 600; ggd warns if others can). An OAuth
  client's token can't make device invites, and Tailscale then refuses with a 403. ggd keeps the file's *path* in the host
  state (never the key) and reuses it, so later commands need no flag.
- **The studio must be up** and its Tailscale signed in: the invite is for the studio's own node.
- **Acceptance.** The invite is kept as pending (`ggd host invite list`). When the co-dev accepts it, their exact Tailscale
  login is added to the people with the invite's role and applied the way `ggd host people add` applies it. ggd looks at
  pending invites in `ggd host status`, in `invite list`, and (every two minutes at most, one read per pending invite)
  in the background service, which logs what it did. It applies to the running studio without ending anyone's session.
  A login that isn't a valid one is refused, and nobody is added.
- **Whoever holds the link gets in.** An invite is a bearer link: if it is forwarded, whoever accepts it joins with that
  role. Send it only to the person it is for. `invite owner` warns, because an owner can do everything; use `dev` unless
  you mean it. With `--email`, ggd warns (output or service log) when the login that accepted differs from that address
  (logins and emails can legitimately differ, so it is a warning, not a refusal).
- **If Tailscale stops knowing an invite** (a 404: revoked, deleted once accepted, or a key from another tailnet), ggd
  first looks in the studio's own invite list, and otherwise keeps the entry, says so once and shows it in `invite list`;
  `ggd host invite revoke ID` drops it. An invite accepted with no login named stays pending until one shows.
- **No policy edit.** An invite shares the machine and adds the person; it doesn't touch your tailnet's policy. (A
  tagged studio is different: see [A tagged studio](#a-tagged-studio).)
- `ggd host invite revoke ID` revokes an invite that hasn't been accepted.

`ggd setup --host` points its share step at this command, with Tailscale's admin console (Machines, Share) as the fallback, and lists pending
invites when it finishes.

## Day to day

- Add a person: `ggd host invite`, send them the code, and approve their request (`ggd host requests`, then
  `ggd host approve ID`). Or `ggd host people add LOGIN ROLE` if you know their login (and, if they are on another
  tailnet, share the machine; invite them on GitHub). The Mac app's Manage studio window does the same.
- Remove a person: `ggd host people remove LOGIN`, and unshare the machine. Their next connection is refused.
- Is it up? `ggd host status`. Look at the container's log: `ggd host logs --follow`.
- The bridge's log: `~/Library/Logs/glassgames-bridge.log` on a Mac, `journalctl --user -u glassgames-bridge` on Linux, `%LOCALAPPDATA%\glassgames\bridge.log` on Windows. It
  also holds the service's own lines about the container (`host: ...`). The tools' own errors, which can name paths on
  your computer, are logged there and never sent to the container; the studio sees only a reference number.
- Stop hosting: `ggd host down`, or `ggd host remove`. Remove the bridge: `ggd bridge uninstall`.
