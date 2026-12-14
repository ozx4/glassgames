# Updates

Nobody has to reinstall to get a new GlassGames. Three things update in place, each by the same checks.

| What | How |
|---|---|
| `ggd` (Mac, Linux, Windows) | `ggd update` |
| The studio container on a computer that hosts one | `ggd update` rebuilds it (through `ggd host up`) after replacing ggd, with the people's leave |
| The Mac app and the Windows app | The **Update** button in the banner at the top of the Manage window |

```
ggd update                 look, then update ggd (asks before rebuilding a hosted studio that has people in it)
ggd update --check [--json]   only look; says what's new
ggd update --yes           also rebuild the hosted studio now, even with people in it (it says who is dropped)
ggd update --rollback      go back to the version before the last update (again: forward)
ggd update settings        show the two settings; --auto-check on|off and --auto-install on|off change them
```

## What is checked

Nothing new is trusted. `ggd update` does what `install.sh` and `install.ps1` do, with the same release key
(`packaging/glassgames-release.pub`, built into ggd), and refuses, changing nothing, unless every check passes:

1. `SHA256SUMS.sig` is a valid signature of `SHA256SUMS` by the release key. `release.json` (the version and notes) is in that
   list, so the version it reads is signed too.
2. The downloaded file's SHA-256 equals its line in that list.
3. The platform's signature: on a Mac, `codesign --verify --strict` with Drycraf's Developer ID team (VL2TD4J8XF) and notarization
   (an app or disk image is also assessed by Gatekeeper); on Windows, Authenticode must be Valid and the signer Drycraf Inc.;
   Linux has the first two.
4. The new ggd runs and says the version the signed `release.json` names.

5. A signed list older than the newest one this computer has seen is refused (a replay or a frozen mirror); `release.json` carries a
   signed `published` time for this.

On Windows the signer must be exactly one organization, Drycraf Inc. (an escaped comma in another name can't pass for it); the
signing service's issuer and the certificate's thumbprint can be pinned in `Trust` as well.

It never goes backwards: a version lower than the one you run is refused, and `--rollback` is the one way down. The previous ggd
is kept (in `~/.local/share/glassgames/update/previous`, `%LOCALAPPDATA%\glassgames\update\previous` on Windows), with the signed list
of its release. A hash stored beside a file proves nothing about who wrote it, so `--rollback` copies the kept ggd beside ggd and checks that
copy before it is run or installed: Developer ID on a Mac, Authenticode on Windows, and on Linux the kept signed list against the release key.
`--rollback` leaves a marker, and the apps then don't put their newer bundled ggd back over it (they say so).
Downloads are https only, from GitHub's public release downloads: no token, no API.

## How the file is replaced

- Mac and Linux: the new file is written beside ggd and renamed over it (atomic; the running ggd keeps running).
- Windows: a running exe can't be overwritten but can be renamed, so the old `ggd.exe` is renamed aside, the new one placed (and the old
  one renamed back if that fails), and the leftover removed on a later run.
- Then the bridge service is restarted (launchd, the scheduled task, or the systemd user unit) so it runs the new ggd, and a studio
  hosted here is rebuilt by the **new** ggd (`ggd host up`; its volumes stay). Rebuilding drops everyone in the studio for about a
  minute, so it asks first (or `--yes`), and shows who is connected from the studio's presence. Who is connected is read from the studio container in one step together with its own clock, again right before the bridge is restarted or the
studio rebuilt, and anything unclear counts as "can't tell", never "nobody". A non-interactive run without `--yes` updates
  ggd and says the studio still runs the older code.
- A ggd inside the Mac app, or beside `GlassGames.exe`, is the app's to update, and `ggd update` says so; ggd never edits a signed bundle.

## The apps

The banner says "GlassGames X is available" with **What's new** (the release notes), **Not now** and **Update**. Update has
`ggd update app` fetch and verify the disk image and the app in it (Mac) or the MSI (Windows), then:

- **Mac:** the app is checked again where it sits, copied beside the running one, swapped in with two renames (the old one is kept in
  `~/Library/Application Support/GlassGames/previous`), and GlassGames reopens; its first launch puts the newer bundled ggd in
  `~/.local/bin` (never over a newer one) and restarts the bridge. If the app's folder isn't yours to change, macOS asks for permission in
  its own sheet, and the script it runs as root copies the app itself, verifies that copy (Developer ID team, notarization, Gatekeeper) and
  aborts if it fails, makes it root's, and swaps with every step checked, keeping the old app in `previous`. From the disk image, or a translocated copy, the app asks you to move it to Applications first.
- **Windows:** the app runs `ggd update app --install`: ggd verifies the MSI (signature, hash, Authenticode) at the path msiexec will open, in its
  own staging folder, and starts the per-user major upgrade itself (`msiexec /i ... /qn`, no UAC), then the bridge is restarted if nobody is in a
  studio hosted here, and the app reopens. The app only quits.

## Settings

"Check for updates automatically" (on) looks once a day, from a cache, with no network on any other command. "Install updates automatically
when nobody is connected" (off) installs by itself, and never while someone is in a studio hosted here. Both are in each app's Settings and in
`ggd update settings` (the file `~/.config/glassgames/update.json`). `GGD_NO_UPDATE_CHECK=1` turns the automatic check off whatever the settings
say; `ggd update --check` always looks, because you asked.

`ggd doctor` and `ggd host status` show when a newer GlassGames is known; `ggd host status --json` has `ggd.version` and the studio
container's `container.version`. A joiner whose ggd is older than the studio's is told to run `ggd update` when setup checks the studio's door.
