# GlassGames Studio Manager for Windows

The Windows twin of `packaging/macos` (GlassGames.app): the setup flow, the Manage studio window as the app's home, and the
purchase of GlassGames Engine and Membership inside that window. It talks to `ggd.exe` with the same commands and JSON the Mac
app uses, and checks licenses with the same rules (`Engine.swift`: `EngineLicense`, `Membership`, `StoreLink`).

| Path | What it is |
|---|---|
| `GlassGames.Windows.sln` | The solution |
| `src/GlassGames.Core` | The data layer, `net10.0`, no UI: models, the ggd client, the license and purchase checks (Ed25519 by BouncyCastle, MIT), plain words, the view models and the demo data |
| `src/GlassGames.App` | The WinUI 3 app (Windows App SDK, unpackaged, self-contained): `Design/G.cs` (the materials), `Views/`, `Shell/` (single instance, the `glassgames://` registration, minimum size, snapshot mode) |
| `tests/GlassGames.Core.Tests` | A console runner (no test framework); `make-vectors.mjs` signs its license vectors with Node's Ed25519 |
| `tools/snapshots.ps1` | Draws every state to a PNG on a Windows desktop |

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
`GG_SIZE=WxH`). The web view draws a placeholder. A snapshot needs a signed-in desktop; over SSH, run `tools/snapshots.ps1` as a
scheduled task in the user's session (`schtasks /Create /IT /SC ONCE ...`, then `/Run`, then `/Delete`).
