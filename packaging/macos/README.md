# GlassGames for the Mac

GlassGames.app is the setup window the macOS disk image opens: a third way into `ggd setup`, beside the install script
and the agent command. It installs ggd where the install script does (`~/.local/bin`, no password), then walks through
hosting a studio or joining one. Setup itself is `ggd setup --yes --json` (src/setup.ts): the window passes the
answers as flags, shows the steps as the engine reports them, and gives each step that reaches outside the Mac (GitHub
invites, the tailnet policy, Claude Code's MCP server) its own key. With "Open when installed" (on by default, beside
the setup step's keys), the run that finishes setup goes on to the end and opens the studio in a Terminal window: the
joiner's workspace on the shared studio, or the host's own studio. Opened again, it shows where setup stands.

| File | What it is |
|---|---|
| `Sources/` | The SwiftUI app (macOS 14 or newer). `Design.swift` holds glassgames.dev's materials: graphite, silver keys, sage commands. |
| `Sources/Manage.swift` | The Manage studio window, the app's home once setup is complete: invites, join requests, people, studio status and workspace settings, each a `ggd ... --json` call (`Manage` in `Engine.swift` decodes them). Someone who joined a studio sees only Studio and Settings ("Your studio"). "Run Setup Again…" in the app menu brings the setup flow back. |
| `Sources/Games.swift` | The Games section, the first of Manage: a card for each game the studio holds (thumbnail drawn by `ggd games thumb`, name, repo, last activity, "Open in studio", settings), the "Add a game" card and panel, and the Game Settings panel (layout, window, tab, theme, agent, bypass, hero picker), each a `ggd games ... --json` call. |
| `Sources/Upgrade.swift` | "Buy GlassGames Engine" and "Upgrade to GlassGames Membership": the pill and badge at the sidebar's foot, the pitch popover, the inline purchase panel with the site's Stripe Embedded Checkout page in a web view, the key card, the badge's unlock animation, and the license sync. `EngineLicense`, `Membership`, `StoreLink`, `PendingPurchases` and `EnginePrompt` in `Engine.swift` hold the checks (license signatures, the page's message and navigation rules, the pending-purchase list, the snooze). |
| `Sources/Updates.swift`, `Sources/UpdateUI.swift` | In-place updates: `SemVer`, the checks and the swap of the app (`AppUpdate`; `ggd update app` fetches and verifies, this replaces and relaunches), the banner ("GlassGames X is available", What's new, Update) and the two settings rows. `GG_UPDATE=available\|notes\|working\|failed` (with `GG_UPDATE_CHECK=off`, `GG_UPDATE_AUTO=on`) draws them in a snapshot. |
| `render-art.swift` | Draws the app's pictures from `assets/emblem/mark-sage.svg`: the mark, the icon, the disk image's window. |
| `Resources/fonts/` | Quantico Bold for the wordmark, with its license (SIL OFL 1.1). |
| `build-app.sh` | `GlassGames-ARCH.app` around one ggd, ad hoc signed for local use. |
| `build-dmg.sh` | The disk image: the app beside Applications, laid out by the Finder. |
| `check-engine.sh` | Checks the app's engine against a real ggd in a throwaway folder: install, the PATH line, setup status for both sides, a step's key, the host's line. |

```sh
npm run build                                   # dist/ggd-darwin-ARCH
packaging/macos/check-engine.sh                 # the engine, against that ggd
packaging/macos/build-app.sh                    # dist/GlassGames-ARCH.app
packaging/macos/build-dmg.sh --app dist/GlassGames-arm64.app --out dist/test.dmg
packaging/sign-macos.sh --dmg                   # the release: signed, notarized and stapled (dry run without --apply)
```

Pictures of each step, with nothing run (for review):
`GG_SNAPSHOT=/tmp/run.png GG_STEP=run GG_SIDE=host GG_STATE=waiting GG_FAKE=1 dist/GlassGames-arm64.app/Contents/MacOS/GlassGames`
(App.swift lists the settings; `GG_STATE=busy GG_ENGINE=1` shows the studio's engine downloading on a host's first start). The Manage window, with sample data:
`GG_SNAPSHOT=/tmp/m.png GG_STEP=manage GG_MANAGE=games|invites|requests|people|studio|settings GG_FAKE=1 ...` (`GG_MANAGE_FRESH=1`
shows a just-made invite). The Games page reads ggd's own answers from a folder when `GG_GAMES_DIR` names one (`list.json`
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
(`GG_PLAN=annual` with `done` is the member's key card, `GG_SIDE=join` the joiner's Manage, `GG_POPOVER=1` the badge's
status popover, `GG_PASTE=1` the license field, `GG_ERROR=1` a failure line).
