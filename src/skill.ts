// `ggd skill show`: a concise guide for coding agents on setting up and using GlassGames. The setup part is written
// from STEPS and FLAGS (src/setup_steps.ts), the same lists `ggd setup status` and the engine use, so the guide can't
// drift from what setup does (test/setup.test.ts checks every step and flag appears).
import { FLAGS, STEPS, type StepDef } from "./setup_steps.ts";

const stepLines = (mode: StepDef["mode"]): string[] =>
  STEPS.filter((s) => s.mode === mode).map((s, i) => {
    const bits = [`${i + 1}. \`${s.id}\`: ${s.title}.`];
    if (s.ask) bits.push(`Ask: "${s.ask}"`);
    if (s.flags) bits.push(`Flags: \`${s.flags}\`.`);
    if (s.outward) bits.push("OUTWARD: only after the person says yes.");
    return bits.join(" ");
  });

export function skillText(): string {
  return `# GlassGames (ggd): setting it up and using it

GlassGames is a terminal studio for small game teams: the game's art, tasks, ideas, bugs and a live game in one place.
One person HOSTS a shared studio; co-devs JOIN it over Tailscale SSH. Your job is to get the person through setup.

## The rule

Run \`ggd setup\` yourself, with flags, and drive it from \`ggd setup status --json\`. Don't make the person type
commands you can run. Setup is resumable (it keeps its progress in ~/.config/glassgames/setup.json): running it again
skips what is done, so it is always safe to run again after the person did something by hand.

1. Find the side: ask "Do you want to host a studio for your team, or join one someone else hosts?"
2. \`ggd setup status --json --host\` (or \`--join HOST\`): each step is done, needed, blocked or skipped, with the exact
   command that does it. Read "steps" and "next".
3. Ask the person the questions below with your own question tool (a choice list where it fits), then run
   \`ggd setup --yes --host ...\` (or \`--join HOST ...\`) with their answers as flags. \`--yes\` means no prompts.
4. Anything a person must open (the Tailscale sign-in link, an invite link) comes back in "urls" in the JSON, and as
   "Open:" lines. Show each one to the person and say what it is for; then run setup again after they have done it.
5. Finish when \`ggd setup status --json\` says "complete": true.

## Never

- Never paste a secret into chat, and never pass one as a flag value. Keys go in files the person makes themselves
  (mode 600) and you pass the path: \`--tailscale-api-key-file PATH\`, \`--auth-key-file PATH\`. Never read or print them.
- Never install anything on someone's computer without asking them first. Setup can fetch what is missing (the GitHub
  CLI, Tailscale, git's developer tools, Docker Engine on Linux); it does that only with \`--install-missing\`, and you
  pass that only after the person has said yes to installing it. \`--yes\` never installs anything. A program that asks
  for an administrator password (Docker, Tailscale on Linux) is installed only in a terminal where the person can type
  it, and \`ggd deps\` shows the exact command first.
- Never run an OUTWARD step without the person's explicit yes in this conversation. Outward means it reaches outside
  this computer or changes another tool's configuration: Tailscale policy writes, adding the MCP
  server to Claude Code. Each has its own flag (below); without the flag setup doesn't do it. Say what it will do and ask
  first. The MCP server is optional: setup completes without it, and the Studio Manager offers it later.
- Setup never invites anyone and sends nothing about people: no GitHub access, no Tailscale share. Invites are made later,
  from the Studio Manager's Invites page or by you, on what the person tells you (see "Bringing people in" below).
- Never edit the person's Tailscale policy by hand-written API calls, ~/.claude files or launchd files: setup does it.
- Setup's \`service\` and \`host-up\` steps change this computer: they install the background service and start
  Docker, the studio's container and its Tailscale machine. Tell the person before the run that reaches them. Don't run
  \`ggd host up\` or \`ggd bridge install\` yourself: setup runs them at the right step.

## Hosting: the steps

${stepLines("host").join("\n")}

Notes: setup prints the tailnet policy lines for the people it was given. With a Tailscale API key file it merges them
into the policy (adding only what is missing, never removing anything, validated by Tailscale first) and shows a diff;
it writes only with \`--apply-tailscale-policy\`. A policy with comments (Tailscale's default file has them) keeps every byte: the lines are inserted as text, each after a
\`// GlassGames shared studio\` comment, and checked before anything is sent. If setup can't do that safely it prints the
lines and the person adds them in the admin console (the page link is in "urls"), then \`--done tailscale-policy\`.
Wait for the studio with \`ggd host status --json\` ("ok"). Setup ends with a short summary: the studio is ready (its name and address).

## Bringing people in (after setup, never during it)

Only on what the person tells you. \`ggd host invite ROLE [--github GHUSER] [--hours N]\` (or the MCP tool make_invite)
makes an invite code for one person or machine; they type it and ask to join, and nothing happens until the person approves:
\`ggd host requests\`, then \`ggd host approve ID [--role R] [--github GHUSER]\` (the MCP tools join_requests, approve_join with the
check value the person reads you, deny_join). GitHub access is never sent from the MCP tools (a prompt-injected agent could hand out push access): for a game on
GitHub, ask the person to run it THEMSELVES, \`ggd host invite ROLE --github GHUSER\` or \`ggd host approve ID --github GHUSER\`
(\`--game ID\` picks the game, the first by default), which sends the collaborator invite, push for a dev and pull for a viewer,
never lowering access they already have. The Studio Manager does the same after its own confirmation. Never run those with \`--github\` yourself. \`--tailscale-api-key-file PATH\` adds a share link for someone
on another tailnet (a Tailscale USER API key file; ggd keeps its path, never the key). \`ggd host invite list\` and
\`revoke ID\` list and take back. The Studio Manager's Invites and Join requests pages do the same with buttons.

## Joining: the steps

${stepLines("join").join("\n")}

Notes: if Tailscale SSH asks for a browser check, that is not a failure: show the link, wait, run setup again. If the
host machine isn't visible, the person hasn't accepted the Tailscale share: with \`--invite URL\` (the host's line has it)
the invite link comes back in "urls": show it, have them accept it, run setup again; without one, it is an email from
Tailscale. Only \`https://login.tailscale.com/admin/invite/...\` links are accepted.

## Every flag

${FLAGS.map((f) => `- \`${f.flag}\`: ${f.text}`).join("\n")}
- \`--apply-tailscale-policy\` | \`--add-claude-mcp\`: the outward steps, one flag each (\`--no-agent\` leaves the optional coding-agent step for later, or if the plugin is installed).
- \`--no-open\`: don't open links in a browser. \`--hostname NAME\`, \`--tags tag:NAME\`, \`--auth-key-file PATH\`: the studio's machine.
- \`--asset-command "CMD {repo}"\`: the command that prints the game's art manifest (optional).

## Using GlassGames after setup

- \`ggd workspace open --remote studio@HOST --repo PATH\`: the workspace (the person's agent beside the shared studio).
- \`ggd task add|list|claim|release|move\`, \`ggd features\`, \`ggd feature add|like|comment\`: the team's work and ideas.
- \`ggd list\`, \`ggd shot ASSET --strip\`, \`ggd check\`, \`ggd diff\`: the game's art.
- \`ggd host status [--json]\`, \`ggd host people add LOGIN ROLE\`, \`ggd host invite ROLE ...\`: the host's everyday commands.
- \`ggd host devices add TAG LOGIN\`: when the person's computer is tagged on the tailnet (setup's policy step says so),
  its devices count as them; the policy then names the tag, not the login.
- The MCP server: \`ggd mcp\` (tools for the art, frames, checks, diffs and the Feature Dump). In Claude Code the
  plugin registers it; otherwise \`claude mcp add glassgames -- ggd mcp\` (setup does this with \`--add-claude-mcp\`).
- In the studio: \`?\` lists the keys, Tab moves between tabs, \`c\` claims a task, \`w\` copies a ready brief for an agent,
  \`:bug what | how\` files a bug, \`q\` leaves.
`;
}
