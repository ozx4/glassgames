# The Studio Manager: one design on every platform

The Studio Manager has three faces: the Mac app (`packaging/macos`), the Windows app (`packaging/windows/app`) and the
terminal screen `ggd manage` (`src/manage.ts`), which is the Studio Manager on Linux and works on every platform. They show
the same tabs, in the same order, with the same words, and they change things only through `ggd … --json`. A change to one
face is made to all three in the same pull request (owner, 2026-12-14: "they need to all be aligned").
`test/studio_manager_parity.test.ts` checks the tab lists against this page.

## Tabs

| # | Tab | Host | Joined a studio | What it holds |
|---|---|---|---|---|
| 1 | Games | yes | no | The games in this studio: open one, set how it opens, add one (`ggd games … --json`) |
| 2 | Engine | yes | yes | GlassGames Engine: buy it, its license, the installed engine and its link to your coding agent |
| 3 | Invites | yes | no | Invite codes |
| 4 | Join requests | yes | no | People and machines waiting for approval |
| 5 | People | yes | no | Everyone who may open the studio |
| 6 | Studio | yes | yes | How the shared studio is doing |
| 7 | Settings | yes | yes | How your workspace opens |

Someone who joined a studio sees Engine, Studio and Settings, in that order, and starts on Studio. The engine is installed
per computer, for that person's own coding agent, so a joiner has the Engine tab too. In the terminal, keys 1 to 7 pick a
tab in the order above (a joiner's 1 to 3), and Tab and the arrows move between them.

## The Engine tab

Title "Engine"; the line under it: "A game engine your coding agent drives, start to finish."

### Not bought

- What it gives, these four lines exactly (each is true of the engine today; see `docs/engine.md`):
  - "2D, isometric, hex and 3D games, in any language"
  - "The GlassGames Pack: over 100 ready-made pieces"
  - "An MCP server your coding agent drives, with screenshots"
  - "Deterministic, with replays you can verify"
- "$5, once: the engine and the GlassGames Pack." and the actions "Buy GlassGames Engine" (the purchase panel on the engine plan), "Become a member" (the panel
  on the annual plan) and "I have a license" (paste a `gge1.…` or `ggm1.…` key, then Unlock).
- The terminal has no checkout: `b` opens `{site}/engine/` in the browser and prints the address, and `p` asks for a pasted
  key, which `ggd engine unlock --license-file - --json` checks with the store and saves where the apps keep it.

### Bought (an engine license, or a membership, which includes the engine)

Top to bottom:

1. **The key card**, only just after a license is saved here: "You're all set" (a membership: "Welcome, member" and its plan
   and renewal date), the key with Copy, and "We also emailed this to you." It has an ×, and it shows only on this tab.
2. **License**: "GlassGames Engine" with the purchase id and date, or "GlassGames Member" with the plan and "Renews DATE" (or
   "Ends DATE" when it stops renewing, or "Your membership ended on DATE").
3. **Engine**: while installing, only a progress bar and the line ggd gives ("Downloading 40%"), no button; once
   installed, a check and "Engine 0.1.0 is installed" with its path, and "Update to X" when the store has a newer one; not
   installed (removed, or the install failed), "Install the engine" and the failure in one plain line. "Install the engine"
   and "Update to X" run `ggd engine install|update --yes --mcp --json`: pressing either is also the yes to connecting it.
4. **Coding agent**: a check and "Connected to Claude Code"; or "Connect it to Claude Code"; or, when Claude Code isn't on
   this computer, "Claude Code wasn't found. Add this server to your agent's MCP settings:" with the JSON ggd gives and Copy;
   before the engine is installed, "Connects once the engine is installed."
5. **Actions**: "Manage billing" (when the store has a billing account for the license), "Become a member" (an engine
   license only), and "Remove license" or "Remove membership".

A membership that ended shows only the License row ("Your membership ended on DATE"), "Renew membership" and "Remove
membership". An engine already on the computer stays; the Engine and Coding agent rows come back with a license.

### Buying installs it

When a license is newly saved on this computer (a purchase finishing, a late answer to an earlier purchase, the unlock
link, or a pasted key), the Studio Manager opens the Engine tab and, without another press:

- not installed: runs `ggd engine install --yes --mcp --json`, which installs the engine and connects it to Claude Code;
- installed but not connected: runs `ggd engine register --yes --json`;
- installed and connected: nothing.

The purchase or the unlock is the person's yes to both (owner, 2026-12-14: "purchasing a game engine should automatically
install it to the studio"). Nothing installs at launch or on a refresh: an engine someone removed stays removed until they
press "Install the engine".

### Reading ggd's answer

With `--json`, ggd prints one JSON object on one line on stdout, and its progress ("Downloading 40%") on stderr. Read the
last stdout line that begins with `{` and parse that whole line. Never search for the last `{` character: the answers nest
objects (`mcpConfig`), and a parse from the innermost one fails. That is how "ggd didn't answer." showed after Claude Code
had in fact been connected (found live, 2026-12-14).

### The Studio tab's tailnet cards (host only)

Below the studio's status, two cards (owner, 2026-12-18: "I need to be able to move the tailscale in studio … see who is
in my tailnet in the studio and Allow or Deny (default is deny, setting Deny should ensure a double confirmation to
allow)").

- **Tailscale**: "The studio is on TAILNET as DNSNAME." When this computer is on another tailnet: "This computer is on
  HOSTTAILNET, so its devices can't reach the studio." **Move to another tailnet…** asks "Move the studio to another
  tailnet?" (sign in with the browser, or an auth key file; the terminal says to use `--auth-key-file` instead), runs
  `ggd host tailscale move --no-wait --json`, opens the login.tailscale.com link, and waits on `ggd host status --json`
  until the studio is online on another tailnet.
- **Who's on the studio's tailnet**: "Nobody gets in by being on the tailnet: everyone starts at Deny." One row per
  entry of `ggd host tailnet --json`, with Allow / Deny. Allow picks Dev or Viewer and asks once ("Allow NAME as
  ROLE? …"); a row the host set to Deny asks twice ("You set NAME to Deny. Allow them anyway?", then "Are you sure? NAME
  gets into the studio as ROLE.") and passes `--after-deny`. Deny acts at once. Owner rows ("Owner: change in People")
  and rows that come in through a claimed tag ("Comes in as LOGIN") have no control.

## Where the faces differ, on purpose

- **The terminal** can't tell someone who joined a studio from a computer with no studio, and its Studio tab shows only a
  host's status, so a computer that doesn't host opens `ggd manage` on Engine. It says a license is "good through DATE"
  (ggd can't know whether a membership renews), has no Manage billing or Become a member (`b` opens `{site}/engine/` for
  both), shows no key in the key card (the person just pasted it), and closing it during an install stops the install.
- **Without ggd**: Windows says "ggd isn't installed on this PC. Run GlassGames Setup first." The Mac app installs its own
  ggd before Manage opens, and the terminal screen is ggd, so neither has that state.
- Each face keeps its platform's look (SF Symbols on the Mac, Segoe glyphs on Windows); the tabs, the rows, their order
  and their words are the same.

## The sidebar's foot

- Nothing bought: the "Buy GlassGames Engine" pill, with "Or become a member" under it. The pill opens the purchase panel;
  its × opens the short pitch (Buy, No Thanks, Never ask again).
- Bought: the "GlassGames Engine" or "GlassGames Member" badge. Pressing it opens the Engine tab. The terminal shows the
  same one line at the foot of the tab list.
  A membership's renewal note ("We couldn't renew your membership license yet. We'll try again.") sits under its badge as one
  quiet line; neither app draws a popover for the badge.

## The purchase panel

The inset panel over the Manage window (Mac and Windows): three plans, the four lines of what the engine gives, "I have a
license", and "Cancel" and "Continue to payment" on a foot that is always in view; a panel is never taller than the window,
and its body scrolls when the window is short. The plan cards say:

- "GlassGames Engine": "The engine and the GlassGames Pack, yours to keep." with "$5" and "once".
- "Membership, monthly": "Includes the engine and every premium pack as they arrive." with "$20" a month.
- "Membership, annual": "Billed $180 a year. Includes the engine and every premium pack as they arrive." with "$15" a month.

"I have a license" opens the paste box with Unlock under it; a key that doesn't check out is said under that box, which
stays open.
