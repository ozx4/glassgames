# What a release must publish for install.sh

`packaging/install.sh` (and `install.ps1`) download these from the release location and refuse to install unless they
check out. A release that leaves one out can't be installed.

| File | What it is |
|---|---|
| `ggd-darwin-arm64`, `ggd-darwin-x64`, `ggd-linux-x64`, `ggd-linux-arm64` | The binaries (`install.sh`). Signed and notarized on macOS. |
| `ggd-win-x64.exe` | The Windows binary (`install.ps1`), Authenticode-signed. |
| `ggd-darwin-arm64.dmg`, `ggd-darwin-x64.dmg`, `ggd-win-x64-setup.exe`, `ggd-win-x64.msi` | The installers people open (not used by `install.sh`): the Mac disk images, GlassGames Setup for Windows, and its bare MSI. Signed; the disk images notarized and stapled. |
| `SHA256SUMS` | `sha256  filename` lines, one per file above (`npm run build` and the signing scripts write it). |
| `SHA256SUMS.sig` | A raw DER ECDSA signature (P-256, SHA-256) of `SHA256SUMS`, made with the release key, KMS `alias/glassgames-release`. |

## SHA256SUMS.sig

The installer checks it with

```sh
openssl dgst -sha256 -verify glassgames-release.pub -signature SHA256SUMS.sig SHA256SUMS
```

so the file must be the bare DER signature, not a cosign bundle. Make it from the cosign bundle that
`cosign sign-blob --bundle` writes: the base64 text in `messageSignature.signature`, decoded (cosign 3 ignores
`--output-signature`, so don't rely on it). `packaging/sign-linux.sh` does
this; every release publishes `SHA256SUMS.sig` next to `SHA256SUMS`, and signs
`SHA256SUMS` after the last binary is final (a changed binary changes its line).

A check before publishing: `openssl dgst -sha256 -verify packaging/glassgames-release.pub -signature SHA256SUMS.sig SHA256SUMS`
must print `Verified OK`.

## The key in the installers

`install.sh` embeds the public key (PEM, the same bytes as `glassgames-release.pub`). `install.ps1` embeds the same key.
Rotating the key means a new installer; the old key can't verify a new signature. Both scripts download from the
latest GitHub release of ozx4/glassgames (`https://github.com/ozx4/glassgames/releases/latest/download`), so
every release carries `install.sh` and `install.ps1` among its assets too, and glassgames.dev serves those.
