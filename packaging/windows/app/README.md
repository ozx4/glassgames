# GlassGames Studio Manager for Windows

The Windows twin of `packaging/macos` (GlassGames.app): the setup flow, the Manage studio window as the app's home, and the
purchase of GlassGames Engine and Membership inside that window. It talks to `ggd.exe` with the same commands and JSON the Mac
app uses, and checks licenses with the same rules (`Engine.swift`: `EngineLicense`, `Membership`, `StoreLink`).

| Path | What it is |
|---|---|
| `GlassGames.Windows.sln` | The solution |
| `src/GlassGames.Core` | The data layer, `net10.0`, no UI: models, the ggd client, the license and purchase checks (Ed25519 by BouncyCastle, MIT), plain words, the view models and the demo data |
| `src/GlassGames.App` | The WinUI 3 app (Windows App SDK, unpackaged, self-contained): `Design/G.cs` (the materials), `Views/`, `Shell/` (single instance, the `glassgames://` registration, minimum size, snapshot mode) |
| `src/GlassGames.Core/Updates` | In-place updates: `SemVer`, what `ggd update --json` says, the model behind the banner and the two settings, and the quiet MSI upgrade line (`UpdateInstaller.UpgradeLine`). The banner and the settings rows are in `Views/ManageView.cs`; `GG_UPDATE=available\|notes\|working\|failed` seeds them in a snapshot. |
| `tests/GlassGames.Core.Tests` | A console runner (no test framework); `make-vectors.mjs` signs its license vectors with Node's Ed25519 |
| `tools/snapshots.ps1` | Draws every state to a PNG on a Windows desktop; `-Set gallery` is the 65-screen review gallery, numbered as the 0.3.0 review was |
| `../build-windows.sh` | One command on a Mac: ggd.exe, the app, the MSI and GlassGames Setup (see Installing) |

## Build and test

Core and its tests build anywhere with the .NET 10 SDK:

```sh
nice dotnet run --project tests/GlassGames.Core.Tests
```

The app builds on Windows 10 1809 or later (no Visual Studio; `EnableMsixTooling` indexes the resources):

```powershell
dotnet build src\GlassGames.App\GlassGames.App.csproj -c Release -p:Platform=x64
```

Baked in at build time, the way the Mac bakes `GG_LICENSE_KEY` (a security review: a runtime variable must not be able to point a
release at another store): `-p:GGLicenseKey=<base64url of the 32-byte key>`, and `-p:GGStoreUrl=` and `-p:GGSiteUrl=` (production,
https://glassgames.dev, by default). A test build against the local store names them:
`-p:GGStoreUrl=http://127.0.0.1:8795 -p:GGSiteUrl=http://127.0.0.1:4334`. A Release build stops with an error unless the key is 43 characters of base64url and both addresses are origins (https, or http on 127.0.0.1 or localhost); `-p:GGUnbaked=true` says on purpose that a development build bakes nothing. It bakes no address, and then `GG_STORE_URL`
and `GG_SITE_URL` apply (and `GG_LICENSE_PUBKEY` only while no key is baked).

## Snapshot mode

`GG_SNAPSHOT=out.png GG_FAKE=1 GG_STEP=welcome|side|game|invite|run|manage` draws one state with sample data and quits; the rest are the
Mac's (`GG_SIDE`, `GG_STATE`, `GG_MANAGE`, `GG_MANAGE_FRESH`, `GG_ENGINE`, `GG_PLAN`, `GG_POPOVER`, `GG_STANDUP`, `GG_ERROR`, `GG_DELAY`,
`GG_SIZE=WxH`), and these Windows ones: `GG_UPDATE=available|notes|working|failed` (`notes` opens the release notes card), `GG_PASTE=1` (the purchase panel's "I have a license" after a wrong key) and `GG_SCROLL=end` (the Games tab scrolled to its foot). `GG_POPOVER=1` gives an ended membership the renewal note that sits under its badge. The web view draws a placeholder. A snapshot needs a signed-in desktop; over SSH, run `tools/snapshots.ps1` as a
scheduled task in the user's session (`schtasks /Create /IT /SC ONCE ...`, then `/Run`, then `/Delete`).

## Control styles and icons

The stock WinUI control styles (`XamlControlsResources`) are merged in `App.OnLaunched`, not in `App.xaml`: loaded from there they threw
`E_UNEXPECTED` (0x8000FFFF) during `InitializeComponent` on the Windows 10 build PC (19045), leaving text boxes, dropdowns and switches
square and crashing every progress ring and bar. Icons are `G.Icon` glyphs set in "Segoe Fluent Icons" (Windows 11) with "Segoe MDL2 Assets"
(Windows 10) behind it; only code points MDL2 draws properly are used (`test/windows_app_static.test.ts` keeps the list).

## The tabs

A host sees Games, Engine, Invites, Join requests, People, Studio and Settings; someone who joined a studio sees Engine, Studio and Settings and starts on Studio
(`ViewModels/ManageModel.cs`: `Sections.Host`, `Sections.Joined`; the contract is `docs/studio-manager.md`, checked by `test/studio_manager_parity.test.ts`).

- **Games** (`Views/GamesView.cs`, `ViewModels/ManageGames.cs`, `Manage/Games.cs`): a card for each game, its Game Settings panel and the Add a game panel (a folder, a
  GitHub repo, a new GitHub repo, a new local game; `Views/GitHubPicker.cs`), all through `ggd games ... --json`. The "Connect your coding agent" card shows at the top when setup left it open.
- **Engine** (`Views/ManageView.cs` `EnginePane`, `Views/DeliveryRows.cs`, `ViewModels/EngineTab.cs`): buy or unlock; once bought, the key card (only just after a
  license is saved), License, Engine, Coding agent and the actions. Pressing the sidebar badge opens it. **Buying installs it**: a newly saved, different license opens this
  tab and runs `ggd engine install --yes --mcp --json` (or `register --yes`) by itself (`EngineTab.Decide`); never at launch, on a reload or a renewal.
  ggd's answer is its last stdout line that begins with `{`, parsed whole (`GgdAnswer`).

Snapshots of both: `tools/snapshots.ps1 -Set tabs`. Games: `GG_MANAGE=games`, plus `GG_AGENT=1` (the agent card), `GG_ADD=working|taken|access|network|org|auth` (cards in progress or failed),
`GG_GAME_SETTINGS=my-game`, `GG_GAME_ADD=folder|new|github` with `GG_GH=fetching|missing|signedout|signingin|ready|create`, and `GG_GAMES_DIR=` a folder of ggd's own answers
(`list.json`, `settings-ID.json`, `assets-ID.json`). Engine: `GG_MANAGE=engine` with `GG_ENGINE=notbought|justbought|installed|update|noagent|failed|member|ended` (the Mac's names).

## Installing

The app ships in the Windows installer (`../glassgames.wxs`, the per-user MSI; `../setup.wxs`, GlassGames Setup around it).

```sh
GG_LICENSE_KEY=<base64url public key> GGD_WIN_BUILD_HOST=<ssh host> ../build-windows.sh
# a test build against the local store adds GG_STORE_URL=http://127.0.0.1:8795 GG_SITE_URL=http://127.0.0.1:4334
```

It builds `ggd.exe`, then on the Windows host publishes this app (`dotnet publish -c Release -p:Platform=x64`, self-contained) and
builds `dist/ggd-win-x64.msi` and `dist/ggd-win-x64-setup.exe` (the version is `package.json`'s). It stops at once without
`GG_LICENSE_KEY`; `--unbaked` is the development build. Nothing is signed (`../../sign-windows.sh` does that, after the owner's go-ahead).

- **Where.** The app is in `%LOCALAPPDATA%\Programs\GlassGames` (its own folder, so removing it is one folder). `ggd.exe`, MinGit (`git\`) and the GitHub CLI (`gh\bin\gh.exe`, MIT, pinned in `build-msi.sh` and checked against GitHub's checksum) 
  stay in `%LOCALAPPDATA%\Programs\ggd`, where `install.ps1` and this app look for them.
- **Start menu and Finish.** "GlassGames" in the Start menu and the last page's "Open when installed" start `GlassGames.exe`.
- **Icon.** `GlassGames.ico` (16, 20, 24, 32, 40, 48, 64, 128, 256 px; the 256 is a PNG) is rendered by `../render-art.swift` from the mark.
  It is the exe's icon, the window's icon (`AppWindow.SetIcon`), the shortcut's and the installer's `ARPPRODUCTICON`. The copy in
  `src/GlassGames.App/Assets` lets the app build from a checkout; the build script renders it afresh.
- **Links.** The MSI registers `glassgames://` for the user (`HKCU\Software\Classes\glassgames`: URL Protocol, DefaultIcon,
  `shell\open\command` = `"...\GlassGames.exe" "%1"`), the keys the app writes for itself too, and removes them on uninstall.
- **WebView2.** The purchase page needs Microsoft's Evergreen WebView2 runtime. The MSI looks for it (HKLM, HKLM's 32-bit view, HKCU) and
  stops with a message naming Microsoft's download when it is missing. GlassGames Setup installs Microsoft's bootstrapper first on a PC
  without it (downloaded at build time from Microsoft's link; its SHA-256 and signature are checked and logged), so the download people
  use never meets that message.
- **Upgrading.** The MSI keeps its UpgradeCode and the older components' GUIDs: a newer MSI replaces an older one, one from before the app
  existed included.
- **Uninstalling** (Apps & features, or `msiexec /x`) removes the app folder, the shortcut and the protocol keys. **It leaves the person's
  data in place**: `%LOCALAPPDATA%\GlassGames` (the licenses and the app's settings) is not installed by the package and is never removed by it.
  A reinstall finds the licenses where they were.
