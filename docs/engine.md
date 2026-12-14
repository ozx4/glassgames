# The GlassGames Engine: `ggd engine`

Buy the engine (or a membership) in the GlassGames app or on glassgames.dev; there is no purchase in the terminal. With a
license, `ggd engine` installs it:

```
ggd engine install [--license-file F|-] [--yes] [--mcp] [--json]
ggd engine status  [--license-file F|-] [--json]
ggd engine update  [--license-file F|-] [--yes] [--json]
ggd engine remove  [--yes] [--json]
ggd engine register [--yes] [--json]     # register the engine's MCP server with Claude Code
ggd engine unlock  [--license-file F|-] [--json]   # check a pasted license with the store, and save it where the apps keep theirs
ggd engine forget  --kind engine|membership [--json]   # remove that saved license from this computer (an installed engine stays)
```

- **The license** is read from the app's saved copy (macOS `~/Library/Application Support/GlassGames`, Windows
  `%LOCALAPPDATA%\GlassGames`, else `~/.config/glassgames`: `membership-license`, then `engine-license`), or from
  `--license-file F` (`-` for stdin). It is sent to the store in an `Authorization` header, never on a command line or in a URL.
- **unlock** is how a pasted key gets in where there is no checkout (the terminal's Engine tab, an agent): it reads the license
  (`--license-file F`, or `-` for stdin), asks the store whether it is valid, and only then saves it (mode 0600, in a 0700 folder,
  as `engine-license` or `membership-license`). An expired, invalid or unchecked license is refused and nothing is saved. With
  `--json` the answer is one stdout line, `{"ok","action":"unlocked"|"refused","kind","message"}`; the key is never printed.
- **Nothing installs without a yes**: `--yes`, or a yes in a terminal. The MCP server is registered only on its own yes
  (`--mcp`, `ggd engine register --yes`, or a terminal's answer); with `--json` an agent gets the config to add by hand otherwise.
- **What is checked**: the store's manifest carries a signature (ECDSA P-256 / SHA-256) by the GlassGames release key, the
  same key as `packaging/glassgames-release.pub`; the bundle's size and SHA-256 equal the signed manifest's entry; the unpacked
  files are plain files; the executable has its Developer ID (macOS) or Authenticode (Windows) signature, which a release
  build must have; and it runs and reports the manifest's version. A failure leaves nothing installed.
- **Freshness**: the signed manifest carries `issuedAt` and `minVersion`. ggd refuses a manifest more than 90 days old, one older than
  the newest it has seen, and any version below the manifest's own `minVersion` or the highest `minVersion` it has ever seen. That mark
  is kept in `~/.glassgames/engine-seen.json`, which `remove` leaves alone, so a fresh install can't be rolled back to a retired release.
  The release signer re-signs at least monthly (engine delivery's `engine/package/README.md`).
- **Where**: `~/.glassgames/engine/` (versions, a stable `bin/ggengine`), and `ggengine` is linked into `~/.local/bin` on macOS
  and Linux or added to the user PATH on Windows. `remove` takes the engine's own files, its link and the MCP registration away. The folder is shared with the hosted
  studio's container runtime (`vm/`, `docker-config/`), which `remove` never touches; the folder itself goes only when it is empty.
- **C# games**: after install, update (and an up-to-date install), ggd runs the engine's own `ggengine setup`, which copies the
  bundle's NuGet packages (`GlassGames.Engine`, `GlassGames.Engine.MonoGame`) into `~/.glassgames/engine/nuget` and registers that
  folder as the user-level NuGet source `glassgames-engine`. A game's plain `<PackageReference Include="GlassGames.Engine" .../>` then
  restores on any computer with the engine installed, with no NuGet.config in the repo. The answer's `dotnet` field says how it went
  (`{ok, feed?, changed?, message}`); a failure there is a warning, never a failed install. `remove` runs `ggengine setup --remove`
  first, while the binary is still there; if it can't, the feed stays (restores keep working) and the message says how to remove
  the source by hand.
- `status` says the installed version, whether the license is valid, expired or invalid (the store decides), and whether
  an update is available. With `--json` it also carries what a License row shows, read from the saved license's payload (unverified,
  display only): `purchase` (the purchase or member id), `plan`, `issuedAt` and `expires`, each when the license has it. `update` is the same verified path and never goes backward.

A store on this computer: `GGD_ENGINE_STORE=http://127.0.0.1:PORT` (loopback http only) changes where ggd asks and nothing about what it
trusts: the manifest must still be signed by the release key and a Mac or Windows build must still carry Drycraf's platform signature. The
apps pass it when their own store is a local one. For tests against a manifest signed with another key, add `--test-pubkey FILE` (the PEM
of that key): ggd says TEST MODE and doesn't require platform signatures. A release install uses only its built-in store and key.
