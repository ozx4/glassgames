# The GlassGames Engine: `ggd engine`

Buy the engine (or a membership) in the GlassGames app or on glassgames.dev; there is no purchase in the terminal. With a
license, `ggd engine` installs it:

```
ggd engine install [--license-file F|-] [--yes] [--mcp] [--json]
ggd engine status  [--license-file F|-] [--json]
ggd engine update  [--license-file F|-] [--yes] [--json]
ggd engine remove  [--yes] [--json]
ggd engine register [--yes] [--json]     # register the engine's MCP server with Claude Code
```

- **The license** is read from the app's saved copy (macOS `~/Library/Application Support/GlassGames`, Windows
  `%LOCALAPPDATA%\GlassGames`, else `~/.config/glassgames`: `membership-license`, then `engine-license`), or from
  `--license-file F` (`-` for stdin). It is sent to the store in an `Authorization` header, never on a command line or in a URL.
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
  and Linux or added to the user PATH on Windows. `remove` takes all of it, and the MCP registration, away.
- `status` says the installed version, whether the license is valid, expired or invalid (the store decides), and whether
  an update is available. `update` is the same verified path and never goes backward.

A store on this computer: `GGD_ENGINE_STORE=http://127.0.0.1:PORT` (loopback http only) changes where ggd asks and nothing about what it
trusts: the manifest must still be signed by the release key and a Mac or Windows build must still carry Drycraf's platform signature. The
apps pass it when their own store is a local one. For tests against a manifest signed with another key, add `--test-pubkey FILE` (the PEM
of that key): ggd says TEST MODE and doesn't require platform signatures. A release install uses only its built-in store and key.
