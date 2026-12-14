---
description: Set up GlassGames: host a shared studio for your team, or join one
argument-hint: "[host | join HOST]"
allowed-tools: Bash(ggd skill show), Bash(ggd setup status:*), AskUserQuestion
---

Set up GlassGames for the person you are working with.

1. Run `ggd skill show` and read it all. If `ggd` isn't found, offer to install it, and with the person's yes run the
   installer without its own setup (you drive setup next): `curl -fsSL https://glassgames.dev/install.sh | sh -s -- --no-setup`
   on macOS and Linux, or on Windows `& ([scriptblock]::Create((irm https://glassgames.dev/install.ps1))) -NoSetup` in
   PowerShell. It installs `ggd` into `~/.local/bin` (it says where); use that path if `ggd` still isn't found. Then
   run `ggd skill show`.
2. Follow that guide exactly. In short: ask the person with your question tool whether they host a studio or join one
   (`$ARGUMENTS` may already say), run `ggd setup status --json` to see what is left, ask the questions each step lists
   (one question at a time, a choice list where it fits), then run `ggd setup --yes ...` with their answers as flags. `--yes` never installs software: if setup says
   something is missing (the GitHub CLI, Tailscale, git's tools), ask the person whether to install it, and only after a yes add
   `--install-missing`.
3. Show every link setup returns (the Tailscale sign-in for the studio's machine, which the person approves in their
   browser; invite links) and say what it is for. Wait for the person to do it,
   then run setup again: it resumes where it stopped.
4. Setup sends no invites; people are invited afterward, on what the person tells you. GitHub repo access is never sent by you: ask the person to run `ggd host invite ROLE --github GHUSER` themselves. Before any outward step
   (a Tailscale policy write, `--add-claude-mcp`), say plainly what it will do and
   get the person's yes. Never put a secret in chat or in a flag: keys are files the person makes, and you pass the path.
   This plugin already registers the MCP server, so pass `--no-agent` and skip `--add-claude-mcp`.
5. Finish when `ggd setup status --json` says `"complete": true`, and tell the person the next command
   (`ggd workspace open ...` for a co-dev, the Studio Manager's Invites page or `ggd host invite` for a host who wants to bring people in).
