# Security

## Reporting a vulnerability

Please report security problems privately. Do not open a public issue.

- **Preferred:** use GitHub's private vulnerability reporting on this repository (the "Security" tab, then "Report a
  vulnerability"): https://github.com/ozx4/glassgames/security/advisories/new
- **Or write to:** founders@drycraf.com

Tell us what you found, the version or commit, and how to reproduce it. We will acknowledge your report and keep you
told as we work on it: we answer within 24 hours. Please give us a fair chance to fix it before
you share it.

## Supported versions

GlassGames is before 1.0. Only the latest release, and the `main` branch, get security fixes.

## Threat model of the shared studio

This section describes what the shared studio does today, taken from its code. It is the part of GlassGames where
other people connect to your machine, so it is where the care went. Files are named so you can check each claim.

### What it is

A Docker container (`Dockerfile`, `docker-compose.yml`, `docker/entrypoint.sh`) that is its own Tailscale machine.
Co-devs connect over the tailnet to the studio's own SSH server (OpenSSH in the container, `docker/sshd_config`) as
the user `studio`, and land in the terminal studio. It is not Tailscale SSH, and it needs no tailnet policy. The
studio's machine joins the tailnet as an ordinary machine of whoever approved its sign-in, with no tag and no API key.
What lives only on the
host (tasks, GitHub sign-in, the repo, and optionally BuildTime) comes through a small HTTP service, the bridge (`src/bridge.ts`),
on the host's loopback. Setup is in [docs/hosting.md](docs/hosting.md).
The image is built locally, never pulled: from the source tree, or, for a packaged `ggd`, from the build context embedded in
the signed executable (`src/host_context.ts`), extracted to a user-only cache folder. No registry or published image is trusted.

### What is protected, and how

**Who you are: the tailnet identity** (`src/identity.ts`, `src/studio/session.ts`).
- The door does not believe anything the client sends. It takes the address the SSH connection came from
  (`SSH_CLIENT`) and asks the local `tailscaled` who owns it (`tailscale whois --json`). The login it gets is looked
  up in `hub.json`'s `people`. Logins are compared without case, and a login listed twice is a config error.
- A login not on the list is refused. A tagged device is refused (no person is behind it) unless `devices` claims
  every tag it carries for one person on the list; a person with claimed devices is then known only on them, never on
  an untagged device signed in as them. Only the host's owner writes `devices`. A claim trusts whoever may apply the
  tag (the tailnet policy's `tagOwners`), so claim only tags that admins alone own. A connection from the
  container's own loopback is refused in a shared studio (`localOwner` must be off). If `whois` fails, nobody gets in.
- The studio machine's own tailnet addresses (`tailscale ip`) are never anyone. The machine belongs to whoever signed
  it in, so Tailscale would name its own addresses as that person, and a program running there (the builder, say)
  could otherwise pass as the owner. If the machine's addresses can't be learned, nobody gets in.
- The studio is told who is at the keys through `STUDIO_PERSON`, `STUDIO_NAME` and `STUDIO_ROLE`, set by the door.
  No argument or key in the studio can change them. The display name is cut to characters that can't carry terminal
  escapes.

**The door: OpenSSH in the container** (`docker/sshd_config`, `docker/pam-sshd`, `docker/entrypoint.sh`).
- Tailnet only. The firewall's input rules accept port 22 on `tailscale0` and refuse it on every other interface,
  including loopback (a connection to the machine's own tailnet address arrives on loopback, and nothing there has a
  reason to open the door to itself). At most 16 connections at once from one address, where the kernel supports it.
- Only the `studio` user (`AllowUsers studio`, no root login). Its password is locked, and the PAM stack lets that one
  user through with no password and refuses everyone else, so nothing inside the machine can `su` to it. SSH itself
  asks nothing: who is connecting is decided by the identity check above, for every connection.
- No forwarding of any kind (`DisableForwarding`, no tunnels), no subsystems such as sftp, no environment from the
  client (`PermitUserEnvironment no`), no user rc files, two authentication tries, four sessions per connection, and
  a 20-second login grace time.
- The host keys are made once and kept with the machine's Tailscale state (root's alone), so they survive restarts and
  rebuilds.

**The login-shell whitelist** (`bin/studio-shell`).
- The `studio` user's login shell is `bin/studio-shell`. Whatever the client asks for (a shell, a command, file
  transfer) is ignored, with one exception: the exact commands `pane tasks`, `pane timeline`, `pane activity`,
  `pane features`, `pane github`, `pane world`, `pane assets`, `pane scenes`, `pane overview`, `pane phases` and
  `pane code`. Each opens one view of the studio. Any other text is dropped and you get the whole studio.
- The script runs Node under `env -i`: the environment is cleared first and rebuilt with only `PATH`, `HOME`, `LANG`,
  the terminal's type, `SSH_CLIENT`, the chosen view and two fixed paths. So `NODE_OPTIONS`, `LD_PRELOAD` or a made-up
  `STUDIO_PERSON` sent by a client never reach the studio. `session.ts` filters the environment a second time.
- The studio itself has no shell, no editor, no way to type a file path, and can only watch the game streams listed in
  `shared.live`. The door takes no environment from the client at all.

**Roles** (`src/config.ts`, `src/studio/app.ts`).
- Three roles, in order: viewer, dev, owner. A person with the dev role can claim, release and move tasks, add tasks
  and ideas, comment on GitHub, rebuild art, build old commits and (if BuildTime is used) ask it for estimates. Viewers look, like, comment on ideas
  and file bugs. Anything else a viewer tries says which role it needs.
- Roles are checked inside the studio process. The bridge does not check them (see "What it does NOT protect
  against").

**The bridge: a token, loopback, and narrow routes** (`src/bridge.ts`, `src/bridge_service.ts`).
- On a Mac it listens on `127.0.0.1` only, and the container reaches it as `host.docker.internal` (Docker Desktop
  forwards that to the host's loopback). On Linux, where a container can't reach the host's loopback, it listens on a
  Unix socket in your runtime folder (`$XDG_RUNTIME_DIR/glassgames/bridge.sock`, mode 600) and no port at all. The
  container mounts that folder read-only, and its `studio` user is built with your uid, so `studio` can open the
  socket and the `builder` user can't.
- Every request needs `Authorization: Bearer <token>`, compared in constant time. The token is 32 random bytes made
  the first time the bridge starts, kept in a file only the host user can read (mode 600) and mounted into the
  container read-only.
- It accepts only POST, JSON bodies of at most 64 KB, and a person's login that matches a strict pattern.
- It serves a fixed list of routes: the project's tasks, GitHub for one repo, and, only when the optional BuildTime tool is set up, its estimates. Task ids and refs
  are validated. The bridge touches only tasks that carry one of the project's refs; a new task must carry one; at most
  one parent, which must be the project's.
- Each person has a per-minute limit: 60 writes, 120 reads, 10 GitHub writes, and, with the optional BuildTime tool, fewer estimates.
- GitHub bugs and comments are filed with the host's own sign-in, so the text ends with who wrote it from the studio.
- The tools' own errors (they can name paths on the host) stay in the host's log. The studio gets a reference number.
- As a background service it runs as the host user, on loopback, with a PATH that puts system folders first.

**The root runner and the unprivileged builder** (`src/runner.ts`, `src/run.ts`, `docker/entrypoint.sh`).
- Everything the hub starts goes through the runner: git, and the source commands (code from the game's repo). The
  runner runs as root so it can drop to the `builder` user and stop what it started. Studio sessions talk to it over a
  Unix socket that only the `studio` group can open.
- A request is a list of short strings and a folder under an allowed root (`/var/lib/hub/src`, `/tmp`, `/app`). The
  folder is resolved with `realpath` first, so a link can't steer it. Time is capped at 10 minutes and output at 64
  MiB. One command runs at a time, a queue holds at most 8, and at most 16 connections are open.
- The command runs through `setpriv` with `--no-new-privs`, no extra groups, an empty bounding set and no inheritable
  capabilities: no capabilities, no setuid programs. It gets a bare environment (no secrets of the hub's own) and a
  scratch home that is its own.
- When a command ends, its process group is killed, then every process the `builder` user has, until none is left
  (so a build that daemonizes doesn't outlive it). Its home is removed as that user, never as root.
- The builder can't read the bridge's token (it is under `/root`, which is mode 700, and the copy the studio uses is
  mode 400 for `studio`), can't open the runner's socket or the Tailscale socket (both are for the `studio` group),
  and can't reach the host or the local network (see the firewall below).

**The read-only mirror** (`src/bridge.ts`, `src/runner.ts`).
- The host fetches the game repo into a folder the container mounts read-only, so nothing in the container can write
  to the folder the host's git works in. That git runs with hooks turned off, no file monitor, and the `ext` protocol
  refused. It uses the host's `gh` sign-in only for the fetch.
- Inside the container the runner keeps a separate clone, owned by the builder, in a folder that root owns, so the
  builder can't swap the folder for a link. Nothing the studio runs executes in a folder the builds can write to.

**The container firewall** (`docker/entrypoint.sh`).
- Outbound rules are written before anything else starts, and it fails closed: if the host's name doesn't resolve, or
  IPv6 is on but can't be firewalled, the container does not start.
- Of the host, the `studio` user may reach only the bridge's port. Everything else to the host is rejected. (A Unix
  socket, on a Linux host, isn't network traffic: there the socket's mode and owner do this job.)
- The `builder` user may not use the tailnet, the host, or private ranges (10/8, 172.16/12, 192.168/16, 169.254/16,
  100.64/10). It may reach the public internet, because builds fetch packages.
- The studio opens no connection to the tailnet's other machines. The `studio` user may use Tailscale's name server and,
  for a live stream on another machine named in `shared.live`, that stream's port; everything else of its to the
  tailnet is rejected. The reason: the studio's machine belongs to its owner, and in an ordinary tailnet every other
  machine of that owner is reachable from it. Replies to the door's own sessions are allowed.
- Names resolve through the container's own resolvers only. `tailscaled` (root) may send its encrypted traffic to
  peers; nothing else goes to local networks.
- Docker Compose gives the container `NET_ADMIN` and `/dev/net/tun` and turns IPv6 off. `ggd host up` (`src/host_core.ts`,
  `runArgs`) runs the same container with `docker run` and the same flags, so the model is the same either way.

**Secrets** (`docker-compose.yml`, `docker/entrypoint.sh`, `.gitignore`).
- The Tailscale auth key and the bridge token are mounted under `/root/secrets` (mode 700), so only root in the
  container reads them. The auth key is passed to Tailscale as a file, not on a command line or in an environment
  variable. Tailscale's state is kept in a volume only root can read.
- The bridge token is copied once for the `studio` user, mode 400.
- With no auth key, `tailscale up` prints a sign-in link in the container's log (`ggd host up` shows it to you); the
  link is for you to open, and no key exists to leak. `ggd host up` keeps a key you give it in `~/.config/glassgames/host/`
  (folder 700, files 600, the same place as the container's config) and mounts it as the same file; it never prints
  it, and no secret is an argument to `docker` or an environment variable.
- The background service runs `docker` as you, only to start or make the container from settings `ggd host up` saved
  (paths and names, no secrets). The container never sends it anything, so it adds no way in.
- The host's `gh` sign-in, its task tool's data and its shell never enter the container.
- `hub.json` (it names people) and `docker/secrets/` are in `.gitignore`. Do not commit them.
- Text from a game's manifest or live stream is stripped of control and invisible characters before a terminal or an
  agent sees it (`src/manifest.ts`, `src/live/protocol.ts`).

### What it does NOT protect against

Read this part before you host.

- **The hub owner and their machine are trusted.** The bridge runs as you, with your `gh` sign-in and your task
  data. Anyone who controls the host can do anything the bridge can, and more. The Docker host, the kernel and Docker
  itself are trusted too. A container escape is out of scope.
- **Your tailnet and Tailscale are trusted.** Identity is whatever `tailscaled` says about the address. If someone
  takes over a co-dev's Tailscale account, they are that co-dev. Whoever on your tailnet can reach the machine can
  reach the door, which then turns away anyone not in the people; the people list, not the tailnet's rules, decides who
  gets in.
- **The studio's machine belongs to whoever signed it in** (untagged, the default). That person owns it on the tailnet
  like their other machines; the studio opens no connection to those, as above.
- **Builds run the game repo's code.** The art exporter is code from a repo that collaborators push to. It runs as
  `builder` with a bare environment, a time limit, an output cap and no capabilities. It can still read anything the
  builder can read (code in `/app` and its checkout; the config, which lists your people's logins, and the studio's
  data in `/data` are closed to it), use the CPU until its limit, and talk to the public internet.
  Don't put secrets in the game repo's exporter path. A malicious push can show misleading art, though the manifest's
  shape, sizes and text are checked.
- **The bridge trusts the studio to say who is at the keys.** It doesn't check roles, and it doesn't verify the
  person. One shared token covers everyone. Anyone who gets that token (code running as the `studio` user, or the
  host's file) can claim, move and open the project's tasks as any person, and file GitHub bugs and comments under
  your sign-in with any attribution text, within the rate limits. The studio is built so a session can't run code, but
  the token is the one secret to guard. To rotate it, delete `data/bridge.token`, restart the bridge, and restart the
  container.
- **No per-person revocation inside the bridge.** Removing someone from `people` and from Tailscale ends their access.
  Their past comments and votes stay.
- **Co-devs with the dev role can change each other's tasks.** Claims and moves are not private. Roles are about
  what a person may do, not about keeping co-devs apart.
- **Traffic between the container and the bridge is plain HTTP** on the host's loopback and Docker's own path, or
  through a Unix socket on Linux. It does not cross a network. Tailscale encrypts everything between co-devs and the container.
- **Teammates' words are input for agents.** Task titles, ideas and comments are other people's text. The `w` key
  copies one into a command for a coding agent, and the MCP server labels it as a person's words, not instructions.
  An agent can still be misled by text. Review what your agent does.
- **Denial of service by a co-dev** is limited, not prevented: queues and rate limits cap it, and the studio can be
  made slow or busy.
- **There is no audit log** of who did what beyond the bridge's log on the host and the attribution text on GitHub.
- **The optional web viewers** (`HUB_WEB=1`) are a separate surface. They are off by default. If you turn them on,
  they identify people the same way and check the host name and the page's origin, but they are less used and less
  hardened than the terminal door.
- **Only the shared studio has this model.** Running `ggd` on your own computer with `localOwner` makes your own
  computer the owner. Don't expose that to a network.
- **Not yet reviewed by outsiders.** No independent security review has been done yet.

## Installing and setting up

**The installer** (`packaging/install.sh`, `install.ps1`) installs nothing it hasn't checked:

1. `SHA256SUMS.sig` must verify against the release public key built into the installer (Drycraf, Inc.'s GlassGames
   key, held in AWS KMS; also `packaging/glassgames-release.pub`).
2. The binary's SHA-256 must match its line in that signed list.
3. On macOS it must carry Drycraf's Apple Developer ID signature (team VL2TD4J8XF) and be notarized by Apple; on
   Windows, a valid Authenticode signature from Drycraf Inc.

Only then is it copied into place, without sudo. The release location and key can't be overridden; the test switches
only work against a local address with a key you name, and say so loudly. The signed list carries no version or date,
so a server could offer an older signed release: install from the official location.

**Setup** (`ggd setup`) changes this computer (the background service; Docker, the studio's container and its
Tailscale machine), and does a few outward things only with a yes in a terminal, or each one's own flag for an agent:
GitHub collaborator invites, Tailscale invites and policy writes (a policy write only for a tagged studio), and adding the MCP server to Claude Code.
Approving the studio's sign-in is done by you in a browser and needs no key. A Tailscale API key, used only for invites
and policy writes, is only ever a file you name (`--tailscale-api-key-file`); it goes only to api.tailscale.com, and is
never printed or stored. A policy write adds entries and never removes or reorders yours, and keeps every byte of a policy with comments
(setup checks the merged text before sending it); it is validated by Tailscale and shown to you before anything is
written. A policy with no acls or grants yet (Tailscale then allows everything, and a first rule would deny the rest)
is left to you, and so is any policy setup can't merge safely: it prints the lines instead. Links
offered to you are Tailscale's own sign-in and admin pages only. The Claude Code plugin pre-approves only
`ggd skill show` and `ggd setup status`: every `ggd setup` run that does something asks for Claude Code's own
permission too.

## Using GlassGames safely

- Keep `docker/secrets/` private.
- Give people the lowest role they need.
- Keep your own sign-ins (`gh`, any task tool) scoped to the one repo.
