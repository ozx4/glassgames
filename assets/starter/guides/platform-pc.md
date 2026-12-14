# PC: Windows, macOS, Linux and Steam Deck

Checked December 2026. Fees, versions and store rules change: follow the links before acting on them.

Use this guide to export a desktop build, sign it, package it and publish it. FOSS means an OSI-approved license; each tool's license is named. Items marked "verify" could not be confirmed from an official page when this guide was written.

## Pick the route

| Situation | Route |
|---|---|
| First game, any OS, person is new | Godot, export presets, zip per OS, itch.io first |
| Wants Steam | Same build, plus Steamworks and steamcmd (below) |
| C# preferred | Godot (.NET build) or MonoGame, `dotnet publish` per runtime |
| Rust preferred | Bevy, `cargo build --release` per target |
| C or C++ preferred | raylib or SDL3 with CMake |
| Lua, small 2D | LOVE, fuse into an executable |
| Java or Kotlin | libGDX |

Agent rule: build each OS on that OS (CI runners are fine). Cross-compiling native code to macOS is fragile, and macOS signing needs a Mac or a macOS runner.

## Engines and one-line builds

| Engine | License | Desktop build |
|---|---|---|
| Godot 4 | MIT | `godot --headless --export-release "Windows Desktop" build/win/game.exe` (preset names come from `export_presets.cfg`; export templates must be installed) |
| MonoGame | MS-PL | `dotnet publish -c Release -r win-x64 --self-contained` (also `linux-x64`, `osx-arm64`, `osx-x64`; MonoGame's guide also sets `-p:PublishReadyToRun=false -p:TieredCompilation=false`) |
| FNA | MS-PL (verify per component) | Same `dotnet publish`; ship the native libraries (SDL3, FNA3D) beside the binary |
| SDL3 + CMake | zlib | `cmake -S . -B build -DCMAKE_BUILD_TYPE=Release && cmake --build build --config Release` |
| raylib + CMake | zlib | Same CMake commands; raylib is fetched with `FetchContent` |
| Bevy | MIT or Apache-2.0 | `cargo build --release` (per target: `--target x86_64-pc-windows-msvc`, `aarch64-apple-darwin`) |
| LOVE | zlib | Zip the game: `zip -9 -r game.love .`, then fuse: `cat love.exe game.love > game.exe` (Windows). Official guide covers each OS |
| libGDX | Apache-2.0 | `./gradlew lwjgl3:dist` for a jar; use `construo` or `jpackage` for native bundles |

Notes:
- Godot has two builds: standard (GDScript, C++) and .NET (C#). Pick one at project start. Godot C# does not export to web (see [platform-web.md](platform-web.md)).
- Godot export docs: https://docs.godotengine.org/en/stable/tutorials/export/exporting_projects.html and command line: https://docs.godotengine.org/en/stable/tutorials/editor/command_line_tutorial.html
- MonoGame publish: https://docs.monogame.net/articles/getting_started/packaging_games.html
- FNA: https://fna-xna.github.io/docs/
- SDL3: https://wiki.libsdl.org/SDL3/FrontPage ; raylib: https://github.com/raysan5/raylib/wiki
- Bevy cross-compile notes: https://bevy.org/learn/quick-start/getting-started/setup/
- LOVE distribution: https://love2d.org/wiki/Game_Distribution
- libGDX: https://libgdx.com/dev/project-generation/ ; construo: https://github.com/fourlastor-alexandria/construo
- Not FOSS, mention only if asked: Unity, Unreal, GameMaker, Defold (source-available license) and Aseprite (source visible, paid binary). Engine choice: [languages-and-engines.md](languages-and-engines.md).

## Packaging formats

| OS | Format | Notes |
|---|---|---|
| Windows | zip of a folder, or installer | A zip is enough for itch.io and Steam. Keep the `.exe` and data files together |
| macOS | `.app` bundle in a `.dmg` or zip | Godot exports a `.app` or zip directly. Must be signed and notarized to open without warnings |
| Linux | tar.gz, AppImage, Flatpak | AppImage: one file, runs on most distros. Flatpak: sandboxed, goes to Flathub |

- AppImage: https://docs.appimage.org/packaging-guide/index.html
- Flatpak build: https://docs.flatpak.org/en/latest/first-build.html
- Linux builds should be built on an older distro (for glibc compatibility). Steam gives a runtime for this: https://partner.steamgames.com/doc/store/application/platforms (also see the Steam Linux Runtime docs linked there).

## Code signing and notarization

Unsigned builds work, but Windows SmartScreen and macOS Gatekeeper warn or block them. Sign before wide release.

### Windows

| Option | Cost and rules | Link |
|---|---|---|
| SignPath Foundation | Free for qualifying open source projects: OSI license, no commercial dual-licensing, automated build from public source, MFA for the team. The signed publisher is the foundation | https://signpath.org/terms |
| Azure Artifact Signing (formerly Trusted Signing) | Paid monthly (Basic and Premium tiers); the pricing page showed blank prices when checked, so read the calculator. Eligibility by country and entity type changes: verify | https://azure.microsoft.com/en-us/pricing/details/artifact-signing/ and https://learn.microsoft.com/en-us/azure/artifact-signing/overview |
| Traditional certificate | Bought from a certificate authority; hardware token or cloud HSM required for new certificates | https://learn.microsoft.com/en-us/windows/win32/seccrypto/cryptography-tools |

Sign with SignTool: `signtool sign /fd SHA256 /tr <timestamp-url> /td SHA256 /a game.exe` ( https://learn.microsoft.com/en-us/windows/win32/seccrypto/signtool ). A closed-source game does not qualify for SignPath Foundation; the game's own code decides.

### macOS

1. Join the Apple Developer Program: US$99 per year ( https://developer.apple.com/programs/ ).
2. Create a "Developer ID Application" certificate in the developer account.
3. Sign with the hardened runtime: `codesign --deep --force --options runtime --timestamp --sign "Developer ID Application: NAME (TEAMID)" Game.app`
4. Zip it: `ditto -c -k --keepParent Game.app Game.zip`
5. Notarize and wait: `xcrun notarytool submit Game.zip --apple-id ID --team-id TEAMID --password APP_SPECIFIC_PASSWORD --wait`
6. Staple: `xcrun stapler staple Game.app`
7. Check: `spctl --assess --type execute -vv Game.app`

Docs: https://developer.apple.com/documentation/security/notarizing-macos-software-before-distribution . Godot-specific notes: https://docs.godotengine.org/en/stable/tutorials/export/exporting_for_macos.html . Store secrets in CI secrets, never in the repo.

### Linux

No signing is required. Flathub signs its own builds.

## Publish: Steam

Official start: https://partner.steamgames.com/doc/gettingstarted

1. Sign up for Steamworks: create a partner account, complete identity, tax and bank forms ( https://partner.steamgames.com/ ). Only an account Admin can pay fees.
2. Pay the app credit fee: US$100 per app. It is not refunded; it is recouped as credit once the app reaches US$1,000 adjusted gross revenue from Steam sales ( https://partner.steamgames.com/doc/gettingstarted/appfee ).
3. Create the store page: capsule art, screenshots, trailer, description, tags. For your first few titles, the page must be public as "coming soon" at least two weeks before release, and there is a 21-day wait between paying the app fee and release. Store page and build review takes 1 to 5 days ( https://partner.steamgames.com/doc/gettingstarted/onboarding ).
4. Set up depots: one depot per OS, plus shared content. Make an app build config (`app_build_<appid>.vdf`) and a depot config (`depot_build_<depotid>.vdf`) ( https://partner.steamgames.com/doc/sdk/uploading ).
5. Upload with SteamPipe: download the Steamworks SDK (contains `steamcmd` and ContentBuilder), then run `steamcmd +login <builder-account> <password> +run_app_build ../scripts/app_build_<appid>.vdf +quit` from `tools/ContentBuilder/builder` (keep the password in a CI secret). Use a dedicated builder account with only the "Edit App Metadata" and "Publish App Changes To Steam" permissions ( https://partner.steamgames.com/doc/sdk/uploading ).
6. Set the build live on a branch (`default` for release, others for beta) in the Steamworks Builds page.
7. Set the launch options per OS in the app's Installation settings.
8. Steam Deck: Linux builds run through Proton or natively. Verification checks controller input with default settings, matching controller glyphs, text of at least 9 px at 1280x800 (12 px recommended), and any launcher being fully controller-navigable. Some anti-cheat providers are unsupported and can cause an Unsupported rating. Request the review from the Technical Tools section of the app page (not every partner has the link yet) ( https://partner.steamgames.com/doc/steamdeck/compat ). Godot, SDL3, raylib and LOVE games usually pass with gamepad support added.
9. Revenue share: the percentage Steam keeps is set in the Steam Distribution Agreement you sign during onboarding; read it there ( https://partner.steamgames.com/doc/finance/payments_salesreporting/faq ).
10. Optional: the Steamworks API (achievements, cloud saves) needs a wrapper such as GodotSteam (MIT) ( https://godotsteam.com/ ) or Steamworks.NET (MIT) ( https://github.com/rlabrecque/Steamworks.NET ).

## Publish: itch.io

Docs: https://itch.io/docs/creators/

1. Create an account and a new project: https://itch.io/game/new . Kind of project: "Downloadable" for desktop.
2. Install butler (itch's uploader): https://itch.io/docs/butler/installing.html ; then `butler login`.
3. Push each OS to its own channel; channel names set the platform tag: 
   - `butler push build/win youruser/yourgame:windows`
   - `butler push build/mac youruser/yourgame:mac`
   - `butler push build/linux youruser/yourgame:linux`
   - Add a version: `--userversion 1.0.0`. Docs: https://itch.io/docs/butler/pushing.html . Channel names are tagged by keyword (`win` or `windows`, `linux`, `mac` or `osx`)
4. Butler uploads only the differences, so later pushes are small. Channels docs: https://itch.io/docs/butler/pushing.html#channel-names
5. Set pricing: free, paid, or "name your own price" with a minimum ( https://itch.io/docs/creators/payments ).
6. Revenue share: itch.io takes a percentage you set (default 10%, any value from 0% to 100%); payment processors (PayPal, Stripe) take a separate fee of about US$0.30 plus 2.9% per transaction ( https://itch.io/docs/creators/payments ).
7. Publish: switch visibility from Draft to Public. Add screenshots, tags and a cover image first.
8. Optional: add the itch app manifest (`.itch.toml`) for launch actions ( https://itch.io/docs/itch/integrating/manifest.html ).

## Publish: GOG

GOG is curated and DRM-free. Approval is not guaranteed, and the page that explains how it works has moved; start from the support FAQ.

1. Read the release FAQ: https://support.gog.com/hc/en-us/articles/11382878039197-Releasing-your-game-on-GOG-FAQ
2. Submit the game through the form linked there (forum posts also point to https://www.gog.com/indie ; verify the current form).
3. Expect a review of quality, polish and fit. Builds must be DRM-free and run offline.
4. If accepted, GOG provides a developer portal for store page, builds and installers. Revenue share terms are given in the contract; verify them in the FAQ.
5. Plan GOG as a second store after Steam or itch.io, after the game is finished and tested.

## Publish: Epic Games Store

Start: https://store.epicgames.com/en-US/distribution

1. Create an Epic developer account and register an organization in the Epic Games Developer Portal ( https://dev.epicgames.com/portal ).
2. Apply for self-publishing: complete the identity, tax and banking forms.
3. Pay the per-game submission fee shown in the portal (Epic's publish page describes a recoupable US$100 per game) ( https://store.epicgames.com/en-US/publish ).
4. Create the product, upload builds with Epic's BuildPatch Tool (`BuildPatchTool`, in the Epic Online Services docs), and fill in the store page and ratings.
5. Epic reviews the game for technical and content standards before it goes on sale.
6. Revenue share: Epic keeps 0% of the first US$1 million in net revenue per product per year (the threshold resets each January 1); afterward the split is 88% developer and 12% Epic. Source: https://store.epicgames.com/en-US/distribution and Epic's announcement: https://store.epicgames.com/en-US/news/epic-games-store-updates-revenue-share-keep-100-of-the-first-1m-per-product-per-year
7. Epic Online Services (accounts, achievements, multiplayer) is free and optional ( https://dev.epicgames.com/docs ).

## Publish: Flathub (Linux)

Flathub is free and open source friendly. Docs: https://docs.flathub.org/docs/for-app-authors/requirements

1. Pick an app ID in reverse-DNS form, for example `io.github.yourname.YourGame`, tied to a domain or a GitHub account you control.
2. Write the manifest (`io.github.yourname.YourGame.yml`), a `.metainfo.xml` file with description, screenshots and license, a `.desktop` file and an icon ( https://docs.flathub.org/docs/for-app-authors/metainfo-guidelines ).
3. Build locally with the official builder: `flatpak run --command=flathub-build org.flatpak.Builder --install io.github.yourname.YourGame.yml` (install the builder first: `flatpak install -y flathub org.flatpak.Builder`) ( https://docs.flathub.org/docs/for-app-authors/submission ).
4. Lint: `flatpak run --command=flatpak-builder-lint org.flatpak.Builder manifest io.github.yourname.YourGame.yml` ( https://docs.flathub.org/docs/for-app-authors/linter ).
5. Fork `flathub/flathub` with "Copy the master branch only" unchecked, clone the `new-pr` branch (`git clone --branch=new-pr <your-fork-url>`), create a branch from it (`git checkout -b my-submission new-pr`), add your files and open a pull request against `new-pr` titled `Add io.github.yourname.YourGame`.
6. Reviewers comment; fix issues. After approval, a repository is created under the Flathub organization and you maintain it through pull requests there ( https://docs.flathub.org/docs/for-app-authors/maintenance ).
7. The app must allow legal redistribution, with the license correctly set in its metainfo file; non-redistributable sources need the `extra-data` source type. Paid apps fall under a separate paid-app policy. Check https://docs.flathub.org/docs/for-app-authors/requirements .
8. Godot, SDL, raylib and LOVE games work with the `org.freedesktop.Platform` runtime; Godot has a community base app on Flathub.

## Order of work

Other targets: [platform-web.md](platform-web.md), [platform-mobile.md](platform-mobile.md), [platform-console.md](platform-console.md). Agent setup: [agent-routing.md](agent-routing.md).

1. Build and test the zip for each OS. Run it on a clean machine.
2. Push to itch.io (free, fast feedback), then sign.
3. Add Steam when the store page assets are ready. Add Deck controller support early.
4. Flathub in parallel (Linux players find it there). GOG and Epic after.

## References

- Godot export: https://docs.godotengine.org/en/stable/tutorials/export/index.html
- Steamworks: https://partner.steamgames.com/doc/gettingstarted
- itch.io creator docs: https://itch.io/docs/creators/
- Epic distribution: https://store.epicgames.com/en-US/distribution
- GOG release FAQ: https://support.gog.com/hc/en-us/articles/11382878039197-Releasing-your-game-on-GOG-FAQ
- Flathub for app authors: https://docs.flathub.org/docs/for-app-authors/requirements
- Apple notarization: https://developer.apple.com/documentation/security/notarizing-macos-software-before-distribution
- SignPath Foundation: https://signpath.org/terms
- Azure Artifact Signing: https://learn.microsoft.com/en-us/azure/artifact-signing/overview
