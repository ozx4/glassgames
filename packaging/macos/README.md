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
| `Sources/Manage.swift` | The "Manage studio" window (⌘⇧M, or the Done step's key): invites, join requests, people, studio status and workspace settings, each a `ggd ... --json` call (`Manage` in `Engine.swift` decodes them). |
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
(App.swift lists the settings). The Manage window, with sample data:
`GG_SNAPSHOT=/tmp/m.png GG_STEP=manage GG_MANAGE=invites|requests|people|studio|settings GG_FAKE=1 ...` (`GG_MANAGE_FRESH=1`
shows a just-made invite). For a test install that leaves your own alone: `GG_PREFIX`, `GG_PROFILE` and
`XDG_CONFIG_HOME` move ggd, the PATH line and setup's progress into a folder of your choosing. The bridge service and
the studio's container are the Mac's own, so a host setup run for real sets up this Mac.
