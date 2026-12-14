# What a release must publish for install.sh

`packaging/install.sh` (and `install.ps1`) download these from the release location and refuse to install unless they
check out. A release that leaves one out can't be installed.

| File | What it is |
|---|---|
| `ggd-darwin-arm64`, `ggd-darwin-x64`, `ggd-linux-x64`, `ggd-linux-arm64` | The binaries (`install.sh`). Signed and notarized on macOS. |
| `ggd-win-x64.exe` | The Windows binary (`install.ps1`), Authenticode-signed. |
| `ggd-darwin-arm64.dmg`, `ggd-darwin-x64.dmg`, `ggd-win-x64-setup.exe`, `ggd-win-x64.msi` | The installers people open (not used by `install.sh`): the Mac disk images, GlassGames Setup for Windows, and its bare MSI. Signed; the disk images notarized and stapled. |
| `release.json` | The release's version, tag and notes (`schema`, `version`, `tag` = `v` + version, `notes`, `notesUrl`), written by `npm run build` and `node packaging/build.ts --sums` from `package.json` and `packaging/release-notes/VERSION.md`. It is in `SHA256SUMS`, so it is signed with the rest. `ggd update` and both apps read it. |
| `SHA256SUMS` | `sha256  filename` lines, one per file above and `release.json` (`npm run build` and the signing scripts write it). |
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

## What the updaters need (`ggd update`, the Mac app, the Windows app)

In-place updates add no key and no new file type to sign: they trust what the installers trust (see docs/updates.md).

1. **Write the notes** in `packaging/release-notes/VERSION.md` (plain text or light markdown, shown as "What's new"). Without the file the release still works; its notes are empty and "What's new" links to the release page.
2. **Build and sign in the usual order.** `npm run build`, `sign-macos.sh --dmg --apply`, `sign-windows.sh ... --apply --paid-ok`, then `node packaging/build.ts --sums` (the scripts run it), then `sign-linux.sh --apply` for `SHA256SUMS.sig`. `release.json` is rewritten by `--sums`, so it is always in the signed list.
3. **Publish every file** to the GitHub release tagged `v` + the version: the binaries, the disk images, the MSI and setup, `SHA256SUMS`, `SHA256SUMS.sig`, **and `release.json`**. The updaters read `https://github.com/ozx4/glassgames/releases/latest/download/SHA256SUMS` (and `.sig`, `release.json`), then fetch the assets from `releases/download/v<version>/<name>`, so the tag must be `v` + the version in `release.json`. Don't mark a release "latest" until all of it is attached: a "latest" without `release.json` offers nothing, and a "latest" with a missing asset fails the update (the old version keeps working).
4. **Asset names are the contract.** The Mac app update takes `ggd-darwin-ARCH.dmg` (the disk image holds exactly `GlassGames.app`); the Windows app update takes `ggd-win-x64.msi`; `ggd update` takes `ggd-<os>-<arch>[.exe]`. Renaming any of them breaks updating from older versions.
5. **Check before announcing:** `openssl dgst -sha256 -verify packaging/glassgames-release.pub -signature SHA256SUMS.sig SHA256SUMS` prints `Verified OK`; `release.json` has a line in `SHA256SUMS`; then on a computer with an older ggd, `ggd update --check` names the release.
6. A release published before this one (no `release.json`) offers nothing: `ggd update --check` says "the latest release has no release.json yet". Machines on those versions reinstall once (install.sh, install.ps1, the disk image or the MSI); from this release on they update in place.
