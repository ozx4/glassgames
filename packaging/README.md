# Packaging

Self-contained builds of the hub: one executable per platform, with Node inside, no install step and no `node_modules`.
Nothing here publishes anything. Signing needs credentials that only the release owner holds; every script is a dry run
until it is given `--apply`.

## Build

```
npm ci
npm run build                                  # the host platform
node packaging/build.ts --target linux-arm64   # or --all: darwin-arm64, darwin-x64, linux-x64, linux-arm64, win-x64
```

Writes `dist/ggd-TARGET[.exe]` and `dist/SHA256SUMS` (`dist/` is not in git).

- `esbuild` (a dev dependency; the only one besides TypeScript) bundles `src/cli.ts`. Node strips types but cannot bundle,
  and a single executable embeds one script. The package still has no runtime dependencies.
- `node --build-sea` injects the bundle and the web, emblem and help files (as assets) into the official Node binary.
  It also embeds the studio image's build context (`context.json`: the Dockerfile and the files its COPY lines name, from
  git's tracked files, with their modes; about 1 MB). `ggd host up` extracts it to `~/.cache/glassgames/context/<hash>`
  (mode 700) and runs `docker build` there, so a packaged `ggd` can host the studio with no checkout and no registry.
  `test/host_context.test.ts` fails if the Dockerfile COPYs something the context lacks.
- That binary comes from nodejs.org: `packaging/node_base.ts` checks the download against `SHASUMS256.txt`, and that file's
  OpenPGP signature against the Node release team's keys (fingerprints from `nodejs/release-keys`; needs `gpg`). It is
  cached in `~/.cache/glassgames-build` (`GGD_CACHE` moves it; `GGD_NODE_VERSION` picks another Node). This computer's own
  Node is not used as the base: a distribution's build may leave out single-executable support.
- macOS builds get an ad hoc signature, only so they run here. Apple silicon kills a changed binary without one.

A packaged build runs the same commands as the source tree (`ggd studio`, `ggd workspace`, `ggd bridge install`...). It
starts its own subcommands as `ggd SUBCOMMAND`, not as script files. Its default config is
`~/.config/glassgames/hub.json` (or `$GLASSGAMES_CONFIG`); relative paths in a config (a source's `repo`, `dataDir`)
are relative to that config's folder.

## Install

`install.sh` (macOS and Linux) and `install.ps1` (Windows, for joining a studio) download a binary, verify it and put it in
`~/.local/bin` (`%LOCALAPPDATA%\Programs\ggd`), then run `ggd setup`. They verify the signature of `SHA256SUMS` against
the release public key embedded in the script, the binary's line in `SHA256SUMS`, and the platform's own signature. They
download from the latest GitHub release of ozx4/glassgames, over https only.
[RELEASE-ARTIFACTS.md](RELEASE-ARTIFACTS.md) says what a release must publish. `GGD_INSTALL_BASE` plus `--pubkey FILE`
(tests only, local address only, announced as TEST MODE) is how the installer is tested against a local server.

## Update in place

`ggd update` and both apps' Update button take a new version from the latest GitHub release with the same checks as the installers
(docs/updates.md). A release must carry `release.json` and the predictably named assets: [RELEASE-ARTIFACTS.md](RELEASE-ARTIFACTS.md).

## Sign (when the credentials exist)

Settings live outside the repo, in `~/.config/glassgames/signing.env` (copy `signing.env.example`, chmod 600): names
and paths only. The secrets stay where their tools keep them: the Keychain, a cloud key service, and files only
you can read. Every script is a dry run until `--apply`.

| Platform | Script | What it does | Needs |
| --- | --- | --- | --- |
| macOS | `sign-macos.sh [--dmg]` | `codesign --options runtime --timestamp` with `entitlements.plist` (allow-jit, allow-unsigned-executable-memory), then `xcrun notarytool submit --wait`. `--dmg` also builds GlassGames.app around the signed binary (`packaging/macos`: the setup window), signs it with the hardened runtime, notarizes and staples it, puts it in a disk image beside Applications, and signs, notarizes and staples the image | A Developer ID Application identity in the Keychain (the first one, unless `GGD_MACOS_IDENTITY` names one) and a notarytool profile (`GGD_NOTARY_PROFILE`) |
| Windows | `sign-windows.sh` | Authenticode with `jsign` and an RFC 3161 timestamp; the key stays in the cloud | A cloud signing service (`GGD_WIN_STORETYPE`, with its credential files) or a cloud KMS key with its certificate chain; see `signing.env.example`. Some services charge per signature, so `--apply` also needs `--paid-ok`; only a cut release is signed (a pre-release version in `package.json` is refused), and the release is named to jsign as `ESIGNER_RELEASE` |
| Linux | `sign-linux.sh [--image REPO@sha256:D]` | `cosign sign-blob` for each binary and `SHA256SUMS` (a `.sigstore.json` bundle beside each), `cosign sign` for the image by digest. cosign runs from its pinned image; `signing-config.json` names no transparency log | `GGD_COSIGN_KEY` (a KMS key URI) and a login for the cloud account that holds it (`GGD_AWS_PROFILE`) |

The Linux release key is an ECC P-256 key in a cloud KMS, for signing and verifying only. Its public half
is `packaging/glassgames-release.pub`: anyone can check a release with it, and `install.sh` embeds it. `SHA256SUMS` also
gets `SHA256SUMS.sig`, the plain DER signature taken from its bundle, which `openssl dgst -sha256 -verify` checks alone.

**The Windows installer.** `packaging/windows/build-msi.sh --host WINDOWS_BUILD_MACHINE` wraps the signed
`ggd-win-x64.exe` in `dist/ggd-win-x64.msi`, built with WiX 5 on that machine over SSH (WiX builds MSIs only on
Windows). Sign the exe first, then the MSI: `sign-windows.sh dist/ggd-win-x64.exe`, `build-msi.sh --apply --paid-ok`,
`sign-windows.sh dist/ggd-win-x64.msi`. With `--apply --paid-ok`, `build-msi.sh` also signs the app's own files between
publishing the app and WiX (`GlassGames.exe`, `GlassGames.dll`, `GlassGames.Core.dll`; any other unsigned program file in
the app stops the build), then checks on Windows that every program file in the app, and `ggd.exe`, has a valid signature:
Windows 11's Smart App Control blocks unsigned apps. It installs per user with no administrator prompt, into `%LOCALAPPDATA%\Programs\ggd` (where
`install.ps1` puts ggd), adds that folder to the user's PATH and GlassGames to the Start menu (`ggd open`), and its last
page has "Open when installed", ticked: Finish runs `ggd open`, which joins a studio the first time (Windows joins; hosting
needs a Mac or Linux computer) and then opens it.
Uninstalling (Settings, Apps) takes all of it away. Its wizard pictures, icon and license page are drawn by
`packaging/windows/render-art.swift` from the mark and `LICENSE`.

**The Windows setup.** People download `ggd-win-x64-setup.exe`, GlassGames Setup: the signed MSI inside an .exe
(`packaging/windows/setup.wxs`, WiX's internal-UI bootstrapper), so they get the MSI's own wizard but see the GlassGames
icon on the file (Windows draws every .msi with its own icon), a splash while it starts, and one GlassGames entry in
Apps & features. `packaging/windows/build-setup.sh --host WINDOWS_BUILD_MACHINE --apply --paid-ok` builds it around the
signed MSI and signs the engine inside it on the way (WiX detaches it, `sign-windows.sh` signs it, WiX reattaches it);
then `sign-windows.sh dist/ggd-win-x64-setup.exe` signs the whole .exe. A Windows release is seven eSigner signatures:
ggd.exe, the app's three files, the MSI, the setup's engine and the setup. The bare MSI stays a release file, for tools that deploy MSIs.

**The Mac disk image** mounts with the app's icon, not the Finder's plain drive (`packaging/macos/build-dmg.sh`). The
downloaded `.dmg` file itself keeps macOS's disk-image icon: a file's own icon lives in its resource fork, which no
download carries.

Order: macOS and Windows first (they change the files), then `node packaging/build.ts --sums` (the scripts do it), then
Linux last, so its signature covers the final `SHA256SUMS`.

Notes:

- **A bare macOS binary cannot be stapled.** Gatekeeper then finds the ticket online on first run. `--dmg` makes the
  download it can check offline. Homebrew installs the bare binary, which is fine: Homebrew's downloads aren't
  quarantined.
- Verify: `codesign --verify --strict -vv` and `spctl -a -t open --context context:primary-signature -vv X.dmg` (macOS);
  `osslsigncode verify -in ggd-win-x64.exe` or `signtool verify /pa /v` (Windows); `cosign verify-blob --key PUBKEY
  --insecure-ignore-tlog=true --bundle F.sigstore.json F` (Linux).
- `homebrew/glassgames.rb.template` is a formula for the signed macOS binaries (installed as `ggd`). It is a template: no tap exists.

## Container image

`docker/build-multiarch.sh` builds the image for linux/amd64 and linux/arm64 locally (no push) and
`docker/gen-third-party-notices.sh` lists what the image bundles. Language toolchains (for a game's asset exporter) are
opt-in build arguments: see the top of the Dockerfile.
