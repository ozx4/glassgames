#!/usr/bin/env bash
# Sign and notarize the macOS binaries (dist/ggd-darwin-*), as Drycraf, Inc. Run on a Mac. Dry run unless --apply.
#
#   packaging/sign-macos.sh [--apply] [--dmg] [FILE...]
#
# Settings (packaging/signing.env.example):
#   GGD_MACOS_IDENTITY   a "Developer ID Application" identity's SHA-1 or name; empty: the Keychain's first one
#   GGD_NOTARY_PROFILE   a notarytool keychain profile (made once with `xcrun notarytool store-credentials`)
#
# The hardened runtime (--options runtime) plus packaging/entitlements.plist (V8 needs allow-jit and
# allow-unsigned-executable-memory) are what notarization asks of a Node binary. --force replaces the ad hoc signature
# the build adds so the binary runs on Apple silicon.
#
# A bare binary can't be stapled, so Gatekeeper looks its ticket up online the first time. --dmg also makes
# dist/ggd-darwin-ARCH.dmg, the download for a Mac: GlassGames.app (packaging/macos: the setup window, carrying the
# signed binary byte for byte) beside a link to Applications. The app is signed with the hardened runtime, notarized
# and stapled; then the disk image is signed, notarized and stapled, so Gatekeeper can check both offline. (Homebrew
# and install.sh install the bare binary, which is fine: it isn't quarantined.)
set -euo pipefail
cd "$(dirname "$0")/.."
dmg=0
args=()
for a in "$@"; do if [ "$a" = --dmg ]; then dmg=1; else args+=("$a"); fi; done
. packaging/lib.sh "${args[@]+"${args[@]}"}"
[ "$(uname)" = Darwin ] || [ "$APPLY" != 1 ] || { echo "error: signing for macOS needs a Mac (codesign, notarytool)" >&2; exit 2; }
need GGD_NOTARY_PROFILE
if [ -z "${GGD_MACOS_IDENTITY:-}" ] && [ "$(uname)" = Darwin ]; then
  # The Keychain's Developer ID Application identity, by SHA-1, only when there is exactly one: with two, which one
  # signs must be chosen (GGD_MACOS_IDENTITY). Its name (a person's, today) is never printed; its team is.
  ids=$(security find-identity -v -p codesigning 2>/dev/null | awk '/"Developer ID Application:/ && $2 ~ /^[0-9A-F]{40}$/ {print $2}' | sort -u)
  case "$(printf '%s\n' "$ids" | grep -c .)" in
    1) GGD_MACOS_IDENTITY=$ids ;;
    0) ;;
    *) echo "error: the Keychain holds more than one Developer ID Application identity: set GGD_MACOS_IDENTITY to the SHA-1 of the one to use" >&2; exit 2 ;;
  esac
fi
if [ -n "${GGD_MACOS_IDENTITY:-}" ] && [ "$(uname)" = Darwin ]; then
  team=$(security find-identity -v -p codesigning 2>/dev/null | grep -F "$GGD_MACOS_IDENTITY" | sed -n 's/.*(\([A-Z0-9]\{10\}\))".*/\1/p' | head -1)
  echo "Signing as Developer ID team ${team:-?}"
fi
need GGD_MACOS_IDENTITY
[ "${#FILES[@]}" -gt 0 ] || FILES=(dist/ggd-darwin-arm64 dist/ggd-darwin-x64)

notarize() { # notarize FILE: submit, wait, and require Apple's answer to be Accepted (the exit code alone isn't).
  step "xcrun notarytool submit $1 --keychain-profile \$GGD_NOTARY_PROFILE --wait --output-format json   (must say Accepted)" \
    sh -c 'out=$(xcrun notarytool submit "$1" --keychain-profile "$2" --wait --output-format json) || exit 1
      printf "%s\n" "$out" | grep -q "\"status\" *: *\"Accepted\"" || { printf "notarization was not accepted: %s\n" "$out" >&2; exit 1; }' _ "$1" "${GGD_NOTARY_PROFILE:-}"
}
# Temporary files and folders go whatever happens.
cleanup=()
trap 'rm -rf ${cleanup[@]+"${cleanup[@]}"}' EXIT
for f in "${FILES[@]}"; do
  [ -f "$f" ] || { echo "no such file: $f (npm run build first)" >&2; exit 2; }
  step "codesign --force --options runtime --timestamp --entitlements packaging/entitlements.plist --sign <Developer ID> $f" \
    codesign --force --options runtime --timestamp --entitlements packaging/entitlements.plist --sign "${GGD_MACOS_IDENTITY:-}" "$f"
  step "codesign --verify --strict --verbose=2 $f" codesign --verify --strict --verbose=2 "$f"
  zip="$f.notarize.zip"
  cleanup+=("$zip")
  step "ditto -c -k --keepParent $f $zip" ditto -c -k --keepParent "$f" "$zip"
  notarize "$zip"
  step "rm $zip" rm -f "$zip"
  if [ "$dmg" = 1 ]; then
    image="$f.dmg"
    arch=${f##*-darwin-}
    stage=$(mktemp -d)
    cleanup+=("$stage")
    app="$stage/GlassGames-$arch.app"
    step "packaging/macos/build-app.sh --arch $arch --ggd $f --out <a temporary folder>   (GlassGames.app, carrying the signed ggd)" \
      packaging/macos/build-app.sh --arch "$arch" --ggd "$f" --out "$stage"
    step "codesign --force --options runtime --timestamp --sign <Developer ID> <the app>" \
      codesign --force --options runtime --timestamp --sign "${GGD_MACOS_IDENTITY:-}" "$app"
    step "codesign --verify --deep --strict --verbose=2 <the app>" codesign --verify --deep --strict --verbose=2 "$app"
    step "ditto -c -k --keepParent <the app> <the app>.zip" ditto -c -k --keepParent "$app" "$app.zip"
    notarize "$app.zip"
    step "xcrun stapler staple <the app>" xcrun stapler staple "$app"
    step "packaging/macos/build-dmg.sh --app <the app> --out $image   (the app beside Applications, on its window)" \
      packaging/macos/build-dmg.sh --app "$app" --out "$image"
    rm -rf "$stage"
    step "codesign --force --timestamp --sign <Developer ID> $image" codesign --force --timestamp --sign "${GGD_MACOS_IDENTITY:-}" "$image"
    notarize "$image"
    step "xcrun stapler staple $image" xcrun stapler staple "$image"
    step "spctl -a -t open --context context:primary-signature -vv $image" spctl -a -t open --context context:primary-signature -vv "$image"
  fi
done
step "node packaging/build.ts --sums   (the checksums now cover the signed files)" node packaging/build.ts --sums
