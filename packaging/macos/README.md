# GlassGames for the Mac

GlassGames.app is the setup window the macOS disk image opens: a third way into `ggd setup`, beside the install script
and the agent command. It installs ggd where the install script does (`~/.local/bin`, no password), then walks through
hosting a studio or joining one. Setup itself is `ggd setup --yes --json` (src/setup.ts): the window passes the
answers as flags, shows the steps as the engine reports them, and gives each step that reaches outside the Mac (the
tailnet policy; Claude Code's MCP server, which is optional and offered by a card in the Studio Manager) its own key. Setup sends no invites: people are invited from the Manager's Invites page (with their GitHub username, for a game on GitHub) or by the person's coding agent. With "Open when installed" (on by default, beside
the setup step's keys), the run that finishes setup goes on to the end and opens the studio in a Terminal window: the
joiner's workspace on the shared studio, or the host's own studio. Opened again, it shows where setup stands.

| File | What it is |
|---|---|
| `Sources/` | The SwiftUI app (macOS 14 or newer). `Design.swift` holds glassgames.dev's materials: graphite, silver keys, sage commands. |
| `Sources/Manage.swift` | The Manage studio window, the app's home once setup is complete: invites, join requests, people, studio status and workspace settings, each a `ggd ... --json` call (`Manage` in `Engine.swift` decodes them). Someone who joined a studio sees only Studio and Settings ("Your studio"). "Run Setup Again…" in the app menu brings the setup flow back. |
| `Sources/Games.swift` | The Games section, the first of Manage: a card for each game the studio holds (thumbnail drawn by `ggd games thumb`, name, repo, last activity, "Open in studio", settings), the "Add a game" card and panel, and the Game Settings panel (layout, window, tab, theme, agent, bypass, hero picker), each a `ggd games ... --json` call. |
| `Sources/Upgrade.swift` | "Buy GlassGames Engine" and "Upgrade to GlassGames Membership": the pill and badge at the sidebar's foot (the badge opens the Engine tab), the pitch popover, the inline purchase panel with the site's Stripe Embedded Checkout page in a web view, the key card (shown on the Engine tab only), the badge's unlock animation, and the license sync. `EngineLicense`, `Membership`, `StoreLink`, `PendingPurchases` and `EnginePrompt` in `Engine.swift` hold the checks (license signatures, the page's message and navigation rules, the pending-purchase list, the snooze). |
| `Sources/EngineTab.swift`, `Sources/Delivery.swift`, `Sources/DeliveryCore.swift` | The Engine tab (docs/studio-manager.md): not bought, or License / Engine / Coding agent rows and the actions. A license newly saved here (a purchase, a late answer, the unlock link, a pasted key) opens the tab and installs the engine with no press (`EngineAfterBuy.decide`: install with `--mcp`, register, or nothing); launch, reload and renewals never do. `GgdReply.object` reads ggd's answer as the last stdout line that begins with `{`, whole. |
| `Sources/Updates.swift`, `Sources/UpdateUI.swift` | In-place updates: `SemVer`, the checks and the swap of the app (`AppUpdate`; `ggd update app` fetches and verifies, this replaces and relaunches), the banner ("GlassGames X is available", What's new, Update) and the two settings rows. `GG_UPDATE=available\|notes\|working\|failed` (with `GG_UPDATE_CHECK=off`, `GG_UPDATE_AUTO=on`) draws them in a snapshot. |
| `Sources/Intro.swift`, `Sources/IntroModels.swift`, `Sources/IntroView.swift` | The startup animation, 5 s, played once per launch over the first look at setup: the app's own icon (the silver MarkTile) fades in on the dark ground and catches one slow sweep of light, is tapped like a button, and 18 game pieces drift out from behind it in every direction (a fast launch, then drag): 14 live 3D objects that tumble (coin, gem, potion, sword, key, die, controller, chest, shield, crystal, scroll) and 4 pixel-art ones (heart, star, note, block); then the icon lands exactly on Welcome's tile (or dissolves over Manage) as the app fades up behind it. `Intro.swift` is pure timing and physics (the beats, the seeded burst, the sprite grids, the pose at time t); `IntroModels.swift` builds the eleven 3D objects in SceneKit (satin metals, a soft studio environment, a soft knee on the brightest values); `IntroView.swift` draws it: a transparent SceneKit view turns the 3D pieces every display frame (60 or 120 Hz) and a `TimelineView` with a `Canvas` draws the icon, the glow and the pixel pieces, all from one clock (`IntroTimeBase`). Any click or key skips it; Reduce Motion makes it a 0.6 s crossfade. It waits (blank ground, under half a second) until SceneKit has drawn the scene a few times and the app under it is built, so none of that lands in an animation frame; if the first look at setup is slow it holds at 3.4 s with the pieces floating. `GG_INTRO_PERF=1` prints the frame times of a real launch. |
| `render-intro-3d.sh`, `render-intro-3d.swift` | Renders the 3D pieces into rotation sprite sheets (`assets/intro/NAME.png`, 96 frames of 144 px each, plus `sheets.json`) from the same objects the app builds live. The app doesn't use them; they are kept for a port to a platform without a live 3D view (see `assets/intro/README.md`). |
| `check-intro.sh` | Checks `Intro.swift` alone (no ggd, no window): the beats, the sprites, the burst's determinism and drag, the icon's tap and landing, smoothness at 1/240 s, the clock, each 3D piece's angle per 1/120 s, one clock for the pixel and 3D pieces, and the sheets in `assets/intro` (counts, transparent edges, a loop that closes). |
| `render-intro.sh` | Review material: a frame sequence of the animation (any size of Mac, no screen recording), then an MP4 and a GIF with ffmpeg. |
| `render-art.swift` | Draws the app's pictures from `assets/emblem/mark-sage.svg`: the mark, the icon, the disk image's window. |
| `Resources/fonts/` | Quantico Bold for the wordmark, with its license (SIL OFL 1.1). |
| `build-app.sh` | `GlassGames-ARCH.app` around one ggd, ad hoc signed for local use. |
| `build-dmg.sh` | The disk image: the app beside Applications, laid out by the Finder. |
| `check-engine.sh` | Checks the app's engine against a real ggd in a throwaway folder: install, the PATH line, setup status for both sides, a step's key, the host's line, how ggd's JSON answer is read (the nested `mcpConfig` reply that once showed "ggd didn't answer."), and what a new license does to the engine. |

```sh
npm run build                                   # dist/ggd-darwin-ARCH
packaging/macos/check-engine.sh                 # the engine, against that ggd
packaging/macos/build-app.sh                    # dist/GlassGames-ARCH.app
packaging/macos/build-dmg.sh --app dist/GlassGames-arm64.app --out dist/test.dmg
packaging/sign-macos.sh --dmg                   # the release: signed, notarized and stapled (dry run without --apply)
```

The animation at a moment, over a step: add `GG_INTRO_T=SECONDS` (and `GG_INTRO_REDUCED=1` for the Reduce Motion version) to a Welcome or Manage snapshot. `packaging/macos/render-intro.sh --app dist/GlassGames-arm64.app --step manage|welcome --out DIR` renders the whole run.

Pictures of each step, with nothing run (for review):
`GG_SNAPSHOT=/tmp/run.png GG_STEP=run GG_SIDE=host GG_STATE=waiting GG_FAKE=1 dist/GlassGames-arm64.app/Contents/MacOS/GlassGames`
(App.swift lists the settings; `GG_STATE=busy GG_ENGINE=1` shows the studio's engine downloading on a host's first start). The Manage window, with sample data:
`GG_SNAPSHOT=/tmp/m.png GG_STEP=manage GG_MANAGE=games|invites|requests|people|studio|settings GG_FAKE=1 ...` (`GG_MANAGE_FRESH=1`
shows a just-made invite, `GG_INVITE_GH=USER` a typed GitHub username, `GG_AGENT=1` the "Connect your coding agent" card; `GG_STATE=failed` is a stopped setup whose card names the blocking step). The Games page reads ggd's own answers from a folder when `GG_GAMES_DIR` names one (`list.json`
from `ggd games list --json`, `settings-ID.json` and `assets-ID.json` the same way), so a test hub with a few games shows
real thumbnails; `GG_GAME_SETTINGS=ID` opens that game's Game Settings panel, `GG_GAME_ADD=1` the Add a game panel,
`GG_LINK=glassgames://manage/games/ID` shows what that link picks, and `GG_GAMES_SCROLL=1` scrolls the page to its end. Without
the folder, one sample game with no picture drawn yet. For a test install that leaves your own alone: `GG_PREFIX`, `GG_PROFILE` and
`XDG_CONFIG_HOME` move ggd, the PATH line and setup's progress into a folder of your choosing. The bridge service and
the studio's container are the Mac's own, so a host setup run for real sets up this Mac.

The Game Engine and Membership are bought inside the Manage window, never in a terminal and never in a second window. The
pill, "Or become a member" and the menu items open an inset panel over the current section (the sidebar stays): the plan
cards, then "Continue to payment" grows the panel into a web view of `{SITE}/engine/checkout/?plan=engine|monthly|annual&embed=app`
(Stripe Embedded Checkout). The web view stays on the site and Stripe's domains (other links open in the browser), and the
page's one message, `webkit.messageHandlers.glassgames.postMessage({event:"complete",sessionId:"cs_...",plan})`, is
accepted only from the site's origin and only in exactly that shape (`StoreLink.completion`). The app then fetches the
license itself (`GET {store}/api/engine/license?session_id=...` or `/api/membership/license`, every 250 ms on 402 for
up to 5 seconds), verifies and saves it, closes the panel with a spring, plays the unlock animation in the sidebar badge,
and shows the key in a card at the top of the section. If the key can't be fetched (a dropped network), the session id is
kept in UserDefaults and asked about quietly on launch and whenever the app comes forward. The store also emails the key,
and a website purchase still unlocks through `glassgames://engine/unlock?license=...` (registered by `build-app.sh`) or the
"I have a license" field. An engine license is `gge1.` + base64url(payload) + `.` + base64url(Ed25519 signature); a
membership license is `ggm1.` in the same form with the same key, good only while now < exp, and a valid one also unlocks
the engine. They are saved to `~/Library/Application Support/GlassGames/engine-license` and `membership-license` (mode 0600)
and checked again on launch and on coming forward; a membership within 7 days of its end is renewed from the store
(`POST /api/membership/refresh`), asking at most once a day. "No Thanks" on the sidebar pill's pitch snoozes it for 7 days,
or for good with "Never ask again". The store and the site are baked in at build time by `build-app.sh` (`GG_STORE_URL` and `GG_SITE_URL`, default the
production `https://glassgames.dev`; a test build names the local ones: `GG_STORE_URL=http://127.0.0.1:8795
GG_SITE_URL=http://127.0.0.1:4334`, with `GG_LICENSE_KEY` for the dev key). The script prints what it baked. A baked build
ignores the environment; only a plain dev build (swiftc, Xcode) takes `GG_STORE_URL` and `GG_SITE_URL` at run time, else the
local defaults. Other settings for development: `GG_LICENSE_PUBKEY` (base64url of the raw 32-byte key; the built-in key is
empty until the store's key exists, and with no key the app refuses to unlock), `GG_LICENSE_FILE` and
`GG_MEMBERSHIP_FILE` (other places to save the licenses).

Pictures, with no store and nothing stored (a snapshot draws popovers in place and loads no page):
`GG_SNAPSHOT=/tmp/e.png GG_STEP=manage GG_HOME=1 GG_ENGINE=pill|pitch|panel|plans|paying|finishing|done|unlocking|unlocked|member|ended GG_FAKE=1 ...`
(`GG_PLAN=annual` with `done` is the member's key card, `GG_SIDE=join` the joiner's Manage, `GG_PASTE=1` the license field,
`GG_ERROR=1` a failure line). The badge opens the Engine tab now, so there is no status popover (`GG_POPOVER` is gone).
The Engine tab: `GG_MANAGE=engine GG_ENGINE=notbought|justbought|installed|update|noagent|failed|member` draws, in order, not
bought; just bought (the key card, an install at 40%); installed and connected; installed with an update to 0.2.0; installed
with Claude Code not found (the MCP JSON and Copy); the install failed; a member. `ended` and `unlocked` also work there.
