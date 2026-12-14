// The steps of `ggd setup`, and the planner that says where each stands. Pure: the facts it reads are gathered by
// src/setup.ts, so every case is tested without touching a computer. `ggd setup status` prints this plan, `ggd skill show`
// (src/skill.ts) is written from the same STEPS and FLAGS below, and the engine runs the steps in this order.
import type { Role } from "./config.ts";

export type Mode = "host" | "join";
export type Status = "done" | "needed" | "blocked" | "skipped";

export interface StepDef {
  id: string;
  mode: Mode;
  title: string;
  /** What to ask the person (an agent asks with its own question tool). */
  ask?: string;
  /** The flags that answer it with no prompt. */
  flags?: string;
  /** Reaches outside this computer (an invite, a policy write, a tool's configuration): it needs its own explicit flag, or a yes in a terminal. */
  outward?: boolean;
}

export const STEPS: StepDef[] = [
  { id: "repo", mode: "host", title: "Find the game's repo", ask: "A local game (give it a name), a GitHub repo you have (owner/name, cloned here), or a new GitHub repo (owner/name, made for you, private unless they say public)? The current folder is used when it is a git checkout.", flags: "--new-workspace --name NAME   (or --github OWNER/NAME, --new-github OWNER/NAME [--public], or --repo PATH)" },
  { id: "tasks", mode: "host", title: "Choose where tasks live", ask: "Keep tasks in GlassGames' built-in list (the default), or in GlassWitness (only if it is installed)?", flags: "--tasks list|glasswitness" },
  { id: "config", mode: "host", title: "Write hub.json", ask: "Does the game have a command that prints its art manifest? (optional)", flags: "[--asset-command \"CMD {repo}\"] [--config FILE]" },
  { id: "service", mode: "host", title: "Install the background service (the bridge)" },
  { id: "people", mode: "host", title: "Choose who may join", ask: "Whose studio is it? (The person running setup, when this computer's Tailscale login is known; co-devs are added later.)", flags: "[--people login=role,login=role] [--github-users login=ghuser,...]" },
  { id: "devices", mode: "host", title: "Let this computer count as its owner", ask: "This computer is tagged on the tailnet, so the studio can't tell whose it is. Claim it for the owner, so they can join the studio from it? (Every machine carrying the tag would count as them; the step says how many others do. A server nobody joins from needs no claim.)", flags: "--claim-devices   (or, for a server nobody joins from: --done devices)" },
  { id: "tailscale-policy", mode: "host", title: "Add the tailnet policy lines (a tagged studio only)", ask: "Apply the policy with a Tailscale API key file, or add the printed lines in the admin console yourself?", flags: "--tailscale-api-key-file PATH --apply-tailscale-policy [--tailnet NAME]   (or, once added by hand: --done tailscale-policy)", outward: true },
  { id: "host-up", mode: "host", title: "Start the shared studio (ggd host up)", flags: "[--hostname NAME] [--tags tag:glassgames] [--auth-key-file PATH] [--engine colima|docker] [--no-open]" },
  { id: "github-invites", mode: "host", title: "Invite each person to the game repo on GitHub", ask: "Invite each person to the repo on GitHub (push for a dev, pull for a viewer)? One yes or no each.", flags: "--invite-github", outward: true },
  { id: "tailscale-share", mode: "host", title: "Share the studio's machine with each person", ask: "Send each co-dev an invite link (ggd host invite ROLE, with --github USER when the game is on GitHub; Tailscale's own share email is the other way: admin console, Machines, the studio's machine, Share). Have you sent them?", flags: "--done tailscale-share   (an invite link: ggd host invite dev|viewer [--github USER] --tailscale-api-key-file PATH)" },
  { id: "agent", mode: "host", title: "Add the GlassGames MCP server to Claude Code", flags: "--add-claude-mcp (or --no-agent if the plugin is installed)", outward: true },
  { id: "finish", mode: "host", title: "Check the studio and get the line to send each co-dev" },
  { id: "tailscale", mode: "join", title: "Tailscale installed and signed in", ask: "Is Tailscale installed and signed in on this computer?" },
  { id: "host-reachable", mode: "join", title: "The studio's machine is visible on your tailnet", ask: "Did you accept the Tailscale share the host sent? (check your email)", flags: "[--invite URL]   (the Tailscale invite link the host sent)" },
  { id: "approval", mode: "join", title: "Ask the host to let you in", ask: "With an invite code: the host approves you in their studio (you show them a four-character check value if they ask)." },
  { id: "clone", mode: "join", title: "Clone the game's repo", ask: "Which GitHub repo (owner/name), and into which folder? (or a new local workspace, when the game isn't on GitHub)", flags: "--repo OWNER/NAME [--dir PATH]   (or --repo PATH for a clone you already have, or --new-workspace)" },
  { id: "workspace", mode: "join", title: "Save the workspace settings for the shared studio" },
  { id: "agent", mode: "join", title: "Add the GlassGames MCP server to Claude Code", flags: "--add-claude-mcp (or --no-agent if the plugin is installed)", outward: true },
  { id: "ssh-check", mode: "join", title: "Check the studio answers over SSH" },
  { id: "finish", mode: "join", title: "Open the workspace" },
];

/** Every flag `ggd setup` takes. */
export const FLAGS: { flag: string; text: string }[] = [
  { flag: "--host | --join HOST", text: "which side: host a studio, or join one by its Tailscale machine name (without either, a terminal is asked)" },
  { flag: "--yes", text: "no prompts: every answer comes from a flag, and nothing outward runs without its own flag." },
  { flag: "--install-missing", text: "install what setup needs and this computer lacks (the GitHub CLI, Tailscale, git's developer tools, Docker Engine on Linux; ggd deps says what each does). OUTWARD: software lands on the person's computer, so pass it only after they have said yes; --yes alone never installs anything" },
  { flag: "--json", text: "print the result as JSON (setup status --json too); URLs a person must open are in \"urls\"" },
  { flag: "--only STEP", text: "run just one step (its id is in setup status)" },
  { flag: "--done STEP[,STEP]", text: "record a manual step as done (tailscale-policy, tailscale-share, people)" },
  { flag: "--repo PATH|OWNER/NAME", text: "host: the game's checkout; join: the GitHub repo to clone, or an existing clone" },
  { flag: "--invite URL", text: "join: the Tailscale invite link the host sent (https://login.tailscale.com/admin/invite/...): in a terminal setup opens it; an agent shows it to the person from \"urls\"" },
  { flag: "--dir PATH", text: "join: the folder to clone into" },
  { flag: "--new-workspace", text: "a local game, with no GitHub: start one in ~/GlassGames/NAME (--name; workspace-ID without one), a git repo with a first commit. A host's studio then shares it, and GitHub's parts are left out" },
  { flag: "--name NAME", text: "host: the new local game's name (its folder under ~/GlassGames)" },
  { flag: "--github OWNER/NAME", text: "host: the game's GitHub repo; with no --repo, it is cloned to ~/GlassGames/NAME" },
  { flag: "--new-github OWNER/NAME", text: "host: a new game on GitHub: started in ~/GlassGames/NAME with a brief for the person's coding agent to stand the game up from (AGENTS.md), then made as OWNER/NAME with the GitHub CLI and pushed. OUTWARD: only after the person says yes" },
  { flag: "--public", text: "host, with --new-github: the new repo is public (it is private without it)" },
  { flag: "--config FILE", text: "host: the hub.json to use or write" },
  { flag: "--people login=role,...", text: "host: who may join (roles viewer, dev, owner)" },
  { flag: "--github-users login=ghuser,...", text: "host: GitHub names for logins that aren't name@github" },
  { flag: "--tailscale-api-key-file PATH", text: "host: a file holding a Tailscale API key (never the key itself, never in chat)" },
  { flag: "--claim-devices", text: "host: claim this computer's Tailscale tags for the studio's one owner (the devices step), after asking them" },
];

export interface Answers {
  /** Join: an invite code's join token (src/host_join.ts), for knocking on the studio's door until the host answers. */
  joinToken?: string;
  repo?: string;
  github?: string;
  tasks?: "list" | "glasswitness";
  assetCommand?: string;
  people?: Record<string, Role>;
  /** Tagged devices claimed for a person before the studio is up (ggd host up then keeps them). */
  devices?: Record<string, string>;
  githubUsers?: Record<string, string>;
  hostname?: string;
  tags?: string;
  host?: string;
  /** Join: the host's Tailscale invite link (validated; not a secret, but not printed more than needed). */
  invite?: string;
  dir?: string;
  cloneRepo?: string;
  /** Host, a game without GitHub: its shared repo (~/GlassGames/NAME.git), which co-devs clone through the studio. */
  shared?: string;
}

export interface Facts {
  mode: Mode;
  answers: Answers;
  /** What a person or an earlier run recorded for steps that can't be seen from outside. */
  marks: Record<string, string>;
  /** Host. */
  repoIsGit?: boolean;
  githubKnown?: boolean;
  config?: "missing" | "ready" | "incomplete";
  glasswitness?: boolean;
  serviceRunning?: boolean;
  /** Linux: whether this user's services outlive their login (systemd linger); undefined elsewhere or unknown. */
  linger?: boolean;
  hostEnabled?: boolean;
  /** The running studio was built from other GlassGames code than this ggd carries. */
  hostStale?: boolean;
  hostPeople?: Record<string, Role>;
  /** This computer on its tailnet: its login when untagged, its tags when tagged (both absent: no Tailscale here). */
  selfLogin?: string;
  /**
   * Host: the login the running studio's own machine belongs to: whoever approved its sign-in, who owns the studio. Read
   * only when this computer can't say whose it is (tagged, or no Tailscale here).
   */
  studioOwner?: string;
  /** Host: the running studio was signed in to another tailnet than this computer's (its MagicDNS suffix). */
  studioOtherTailnet?: string;
  /** This computer's tags, the studio's own left out; how many other machines carry them; whether Tailscale runs here. */
  selfTags?: string[];
  selfTagPeers?: number;
  selfRunning?: boolean;
  /** The people in the owner's hub.json (ggd host up falls back to them when it is given nobody). */
  cfgPeople?: Record<string, Role>;
  /** Tagged devices claimed for a person (the host state's, or this run's answers before the studio is up). */
  devices?: Record<string, string>;
  /** The studio machine's tags, and whether an auth key signs it in (a tagged key needs the tag's owner already). */
  tags?: string[];
  authKey?: boolean;
  gh?: "missing" | "signed-out" | "ok";
  /** The computer's platform (process.platform), where what setup says to do differs by it. */
  platform?: NodeJS.Platform;
  invited?: string[];
  /** Both sides. */
  claude?: boolean;
  mcpAdded?: boolean;
  /** Join. */
  tailscale?: "missing" | "signed-out" | "ok";
  hostReachable?: boolean;
  /** The studio machine's full MagicDNS name, as this tailnet lists it (glassgames.tail1234.ts.net). */
  hostDns?: string;
  cloneIsGit?: boolean;
  workspaceSaved?: boolean;
}

export interface Step {
  id: string;
  title: string;
  status: Status;
  detail: string;
  /** The exact command that does it (or what to do, where no command does). */
  command?: string;
  outward: boolean;
}

/** People who get a GitHub invite: the owner has the repo already. */
export const invitees = (people: Record<string, Role>): string[] => Object.entries(people).filter(([, r]) => r !== "owner").map(([l]) => l);

/** One argument as a POSIX shell reads it: bare when it is safe, else single-quoted. */
export const quote = (s: string): string => (/^[\w@./:=,-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);

/**
 * What to say when gh is missing. On Windows the installer carries it (ggd\gh\bin, beside ggd.exe), so nobody goes to
 * download it: a missing one means a damaged install, and running the installer again puts it back.
 */
export const ghMissing = (f: Pick<Facts, "platform">): string =>
  f.platform === "win32" ? "gh is missing: the GlassGames installer carries it, so run GlassGames Setup (or its .msi) again to put it back" : "gh isn't installed: ggd setup --install-missing fetches the GitHub CLI itself, after the person says yes (or ggd deps install gh)";

export function plan(f: Facts): Step[] {
  const a = f.answers;
  const base = f.mode === "host" ? "ggd setup --host --yes" : `ggd setup --join ${quote(a.host ?? "HOST")} --yes`;
  const cmd = (id: string, extra = ""): string => `${base} --only ${id}${extra ? ` ${extra}` : ""}`;
  const out: Step[] = [];
  const mark = (id: string): string | undefined => f.marks[id];
  const add = (id: string, status: Status, detail: string, command?: string): void => {
    const def = STEPS.find((s) => s.id === id && s.mode === f.mode)!;
    out.push({ id, title: def.title, status, detail, ...(command ? { command } : {}), outward: def.outward === true });
  };
  const done = (id: string): boolean => out.some((s) => s.id === id && (s.status === "done" || s.status === "skipped"));
  const agent = (): void => {
    if (mark("agent") === "skipped") add("agent", "skipped", "left out (--no-agent)");
    else if (!f.claude) add("agent", "skipped", "Claude Code isn't installed here");
    else if (f.mode === "join" && f.config === "missing") add("agent", "skipped", "the MCP server reads a hub.json, which a co-dev's computer doesn't have (the studio's panes come over SSH, and the plugin's setup command still works)");
    else if (f.mcpAdded) add("agent", "done", "Claude Code has the glassgames MCP server");
    else add("agent", "needed", "Claude Code doesn't have the glassgames MCP server (the plugin has its own: then skip this)", cmd("agent", "--add-claude-mcp"));
  };

  if (f.mode === "host") {
    if (a.repo && f.repoIsGit) add("repo", "done", `${a.repo}${a.github ? ` (GitHub ${a.github})` : " (local: no GitHub)"}`);
    else add("repo", "needed", a.repo ? `${a.repo} isn't a git checkout` : "the game's repo isn't chosen yet", cmd("repo", "--new-workspace --name NAME   (or --github OWNER/NAME, --new-github OWNER/NAME, or --repo PATH)"));

    if (a.tasks === "glasswitness" && !f.glasswitness) add("tasks", "blocked", "GlassWitness was chosen but isn't installed (the built-in list needs nothing)", cmd("tasks", "--tasks list"));
    else add("tasks", "done", a.tasks === "glasswitness" ? "GlassWitness" : f.config === "ready" ? "as hub.json has it" : "the built-in task list (the default)");

    if (f.config === "ready") add("config", "done", "hub.json is written and valid");
    else if (!done("repo")) add("config", "blocked", "needs the game's repo first", cmd("repo", "--new-workspace --name NAME   (or --github OWNER/NAME)"));
    else add("config", "needed", f.config === "incomplete" ? "hub.json exists but names no game (a project with its repo, or github)" : `no hub.json yet${f.githubKnown ? "" : " (local: the studio's GitHub tab stays off)"}`, cmd("config"));

    if (f.config !== "ready") add("service", "blocked", "needs hub.json first", cmd("config"));
    else if (f.serviceRunning) add("service", "done", f.linger === false ? "the bridge service is running, but stops when you log out (and the studio with it): loginctl enable-linger $USER" : "the bridge service is running");
    else add("service", "needed", "the bridge service isn't running", cmd("service"));

    const who = f.hostPeople && Object.keys(f.hostPeople).length ? f.hostPeople : (a.people ?? f.cfgPeople ?? {});
    const missingMe = f.selfLogin && !Object.hasOwn(who, f.selfLogin) ? ` (you, ${f.selfLogin}, aren't in it: add ${f.selfLogin}=owner to join your own studio)` : "";
    if (Object.keys(who).length) add("people", "done", `${Object.entries(who).map(([l, r]) => `${l}=${r}`).join(", ")}${missingMe}`);
    else if (mark("people") === "done") add("people", "done", "nobody yet (chosen)");
    else if (f.selfLogin) add("people", "needed", `nobody may join yet: you (${f.selfLogin}) own it`, cmd("people"));
    else if (f.studioOwner) add("people", "needed", `nobody may join yet: ${f.studioOwner} approved the studio's sign-in, so they own it`, cmd("people"));
    else if (f.studioOtherTailnet) add("people", "skipped", `the studio was signed in to another tailnet (${f.studioOtherTailnet}) than this computer's, so its owner isn't added for you: ggd host people add LOGIN owner`);
    // This computer can't say whose it is (tagged, or no Tailscale here): the studio's machine says, once it signs in.
    // Nothing waits on it: the studio opens on this computer without it, and co-devs are added any time.
    else add("people", "skipped", "the studio's owner is whoever approves its sign-in (set once it signs in)");

    const tagged = f.selfTags ?? [];
    const owners = Object.entries(who).filter(([, r]) => r === "owner").map(([l]) => l);
    const claimants = new Set(tagged.map((t) => f.devices?.[t] ?? ""));
    const [claimant] = claimants;
    const others = f.selfTagPeers ? ` (${f.selfTagPeers} other machine${f.selfTagPeers === 1 ? "" : "s"} on the tailnet carr${f.selfTagPeers === 1 ? "ies" : "y"} it too and would count as ${owners[0] ?? "them"})` : "";
    if (!tagged.length) add("devices", "skipped", f.selfRunning ? "this computer isn't tagged: it joins as the login signed in on it" : f.selfRunning === false ? "Tailscale isn't running on this computer (run setup again once it is, to join the studio from here)" : "Tailscale isn't on this computer (the studio has its own)");
    else if (claimants.size === 1 && claimant && Object.hasOwn(who, claimant)) add("devices", "done", `this computer (${tagged.join(", ")}) counts as ${claimant}`);
    // The host opens its studio on this computer directly, as its owner: a claim is only for joining over SSH, asked for
    // with --claim-devices (it trusts the tag: every machine carrying it would count as the owner). Found live,
    // 2026-12-13: the Mac app stopped here on a tagged Mac, with nowhere to answer.
    else if (mark("devices") !== "wanted") add("devices", "skipped", `this computer is tagged ${tagged.join(", ")}, and opens the studio directly: it needs no claim`);
    // Left out on purpose (a no in a terminal, or --done devices): a server nobody joins from, whose tag the policy never names.
    else if (mark("devices") === "done") add("devices", "done", `this computer (${tagged.join(", ")}) counts as nobody: left out (--done devices, or a no in a terminal; join from your own computer, or claim it any time: ggd setup --claim-devices)`);
    else if (owners.length === 1) add("devices", "needed", `this computer is tagged ${tagged.join(", ")}${others}: it counts as nobody until it is claimed for ${owners[0]} (asked in a terminal; an agent asks the person, then passes --claim-devices, or --done devices for a server nobody joins from)`, cmd("devices", "--claim-devices"));
    else add("devices", "needed", `this computer is tagged ${tagged.join(", ")}: say whose it is`, `ggd host devices add ${tagged[0]} LOGIN`);

    // Before the studio signs in: a tagged machine's sign-in is refused until the policy names an owner for its tag.
    const tags = f.tags ?? [];
    if (!tags.length) add("tailscale-policy", "skipped", "not needed: the studio is an ordinary machine on your tailnet");
    else if (mark("tailscale-policy") === "done") add("tailscale-policy", "done", "the policy lines are in place");
    else add("tailscale-policy", "needed", `the tailnet policy needs ${tags.length ? `an owner for ${tags[0]} (before the studio signs in) and ` : ""}the people's grant and SSH rule (setup prints them, copies them, opens the admin page; a Tailscale API key file applies them after your yes)`, cmd("tailscale-policy", "--tailscale-api-key-file <path> --apply-tailscale-policy"));

    if (f.hostEnabled && f.hostStale) add("host-up", "needed", "the studio runs older GlassGames code: ggd host up updates it", cmd("host-up"));
    else if (f.hostEnabled) add("host-up", "done", "the studio is set up and kept up by the service (ggd host status says how it is)");
    else if (!done("service") || f.config !== "ready") add("host-up", "blocked", "needs hub.json and the service first", cmd("service"));
    else if (tags.length && !f.authKey && !done("tailscale-policy")) add("host-up", "blocked", `waits for the tailnet policy: Tailscale refuses the studio's sign-in as ${tags[0]} until the policy names an owner for it`, cmd("tailscale-policy", "--tailscale-api-key-file <path> --apply-tailscale-policy"));
    else add("host-up", "needed", "the studio isn't started", cmd("host-up"));

    const todo = invitees(who).filter((l) => !(f.invited ?? []).includes(l));
    if (mark("github-invites") === "skipped") add("github-invites", "skipped", "left out");
    else if (!invitees(who).length) add("github-invites", "done", "nobody to invite");
    else if (!todo.length) add("github-invites", "done", "every person is invited");
    else if (!f.githubKnown) add("github-invites", "skipped", "local: the game isn't on GitHub");
    else if (f.gh !== "ok") add("github-invites", "blocked", f.gh === "missing" ? ghMissing(f) : "gh isn't signed in: gh auth login", "gh auth login");
    else add("github-invites", "needed", `to invite: ${todo.join(", ")} (outward: needs --invite-github, or a yes each in a terminal)`, cmd("github-invites", "--invite-github"));

    // A share is for people on other tailnets: co-devs. Owners, like the GitHub invites, get none.
    // An untagged studio is an ordinary machine on the tailnet: sharing it is Tailscale's business, not a setup step.
    if (!tags.length) add("tailscale-share", "skipped", "not a setup step");
    else if (mark("tailscale-share") === "done") add("tailscale-share", "done", "the machine is shared");
    else if (!invitees(who).length) add("tailscale-share", "done", Object.keys(who).length ? "nobody to share with (owners get no share)" : "nobody to share with yet");
    else {
      // A game without GitHub invites no one there: the invite link brings only the share.
      const gh = f.githubKnown ? " --github GHUSER" : "";
      add("tailscale-share", "needed", `bring each co-dev in with an invite link: ggd host invite ROLE${gh} (or share the machine by hand: Tailscale admin console > Machines > Share, then --done tailscale-share)`, `ggd host invite dev${gh} --tailscale-api-key-file <path>`);
    }

    agent();
    const open = out.filter((s) => s.status === "needed" || s.status === "blocked").length;
    add("finish", open ? "blocked" : mark("finish") === "done" ? "done" : "needed", open ? `${open} step${open === 1 ? "" : "s"} above still open` : "check the studio, and get the line to send each co-dev", "ggd host status --json");
    return out;
  }

  // join
  if (f.tailscale === "ok") add("tailscale", "done", "Tailscale is signed in");
  else if (f.tailscale === "missing") add("tailscale", "blocked", f.platform === undefined ? "Tailscale isn't installed: https://tailscale.com/download" : f.platform === "win32" ? "Tailscale isn't installed: ggd setup --install-missing installs it from Tailscale's signed installer, after the person says yes (one Windows prompt; or ggd deps install tailscale)" : "Tailscale isn't installed: ggd setup --install-missing starts its official installer, after the person says yes (or ggd deps install tailscale)");
  else add("tailscale", "needed", "Tailscale isn't signed in", "tailscale up");

  if (f.hostReachable) add("host-reachable", "done", `${a.host} is on your tailnet`);
  else if (!done("tailscale")) add("host-reachable", "blocked", "needs Tailscale first");
  else if (f.selfTags?.length) add("host-reachable", "blocked", `${a.host} isn't visible from this computer: Tailscale has it signed in as a tagged device (${f.selfTags.join(", ")}), which sees only what the tailnet's policy gives that tag, and no share reaches it. Switch Tailscale to the account the studio is shared with (or sign this computer in as yourself), then run this again`, cmd("host-reachable"));
  else if (a.invite) add("host-reachable", "needed", `${a.host} isn't on your tailnet yet: accept the studio's invite (setup opens it in a terminal; an agent shows the link from "urls"), then run this again`, cmd("host-reachable"));
  else add("host-reachable", "blocked", `${a.host} isn't on your tailnet: accept the Tailscale share the host sent you (an email from Tailscale), then run this again`, cmd("host-reachable"));

  // An invite code: the host lets you in before anything comes through the studio's door (a game it shares included).
  if (!a.joinToken) add("approval", mark("approval") === "ok" ? "done" : "skipped", mark("approval") === "ok" ? "your host let you in" : "no invite code: the host adds you by your Tailscale login");
  else if (!f.hostReachable) add("approval", "blocked", "needs the studio's machine on your tailnet first");
  else add("approval", "needed", "ask your host to let you in (your invite code knocks; they approve you)", cmd("approval"));

  if (f.cloneIsGit) add("clone", "done", a.dir ?? "the clone exists");
  else if (a.cloneRepo?.startsWith("studio:") && a.joinToken) add("clone", "blocked", "the studio shares the game: it waits for your host to let you in");
  else if (!a.cloneRepo) add("clone", "needed", "the game's repo isn't chosen", cmd("clone", "--repo <owner/name>   (or --new-workspace)"));
  else if (!a.cloneRepo.startsWith("studio:") && f.gh !== "ok") add("clone", "blocked", f.gh === "missing" ? ghMissing(f) : "gh isn't signed in: gh auth login (and accept the repo invite from GitHub)", "gh auth login");
  else if (a.cloneRepo.startsWith("studio:") && !f.hostReachable) add("clone", "blocked", "the studio shares the game: it needs the studio's machine on your tailnet first");
  else add("clone", "needed", `${a.cloneRepo} isn't cloned`, cmd("clone", `--repo ${a.cloneRepo}${a.dir ? ` --dir ${quote(a.dir)}` : ""}`));

  if (f.workspaceSaved) add("workspace", "done", `remote studio@${a.host}`);
  else if (!f.cloneIsGit) add("workspace", "blocked", "needs the clone first");
  else add("workspace", "needed", "the workspace doesn't point at the shared studio yet", cmd("workspace"));

  agent();

  if (mark("ssh-check") === "ok") add("ssh-check", "done", `studio@${a.host} answers`);
  else if (!f.hostReachable) add("ssh-check", "blocked", "needs the studio's machine on your tailnet first");
  else if (mark("ssh-check") === "check") add("ssh-check", "needed", "Tailscale SSH wants a browser check: open the link (setup prints it), then run this again", cmd("ssh-check"));
  else add("ssh-check", "needed", `not checked yet`, cmd("ssh-check"));

  const open = out.filter((s) => s.status === "needed" || s.status === "blocked").length;
  add("finish", open ? "blocked" : mark("finish") === "done" ? "done" : "needed", open ? `${open} step${open === 1 ? "" : "s"} above still open` : "ready to open the workspace", `ggd workspace open --remote studio@${f.hostDns ?? a.host ?? "HOST"} --repo ${quote(a.dir ?? "<clone>")}`);
  return out;
}

/** Whether every step is done or deliberately skipped. */
export const complete = (steps: Step[]): boolean => steps.every((s) => s.status === "done" || s.status === "skipped");
