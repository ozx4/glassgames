#!/usr/bin/env bash
# Builds GlassGames.app, the Mac's setup window, around one ggd:
#
#   packaging/macos/build-app.sh [--arch arm64|x64] [--ggd FILE] [--out DIR]
#
# --arch defaults to this Mac's, --ggd to dist/ggd-darwin-ARCH (npm run build makes it), --out to dist. Writes
# OUT/GlassGames-ARCH.app with an ad hoc signature, for local use: packaging/sign-macos.sh --dmg signs it for release
# and puts it in the disk image. Needs the Xcode command line tools (swiftc, iconutil); runs on macOS 14 or newer.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
arch=$(uname -m); [ "$arch" = x86_64 ] && arch=x64
ggd= out=$root/dist
while [ $# -gt 0 ]; do
  case $1 in
    --arch) arch=$2; shift 2 ;;
    --ggd) ggd=$2; shift 2 ;;
    --out) out=$2; shift 2 ;;
    *) echo "usage: $0 [--arch arm64|x64] [--ggd FILE] [--out DIR]" >&2; exit 2 ;;
  esac
done
case $arch in arm64) target=arm64-apple-macos14.0 ;; x64) target=x86_64-apple-macos14.0 ;; *) echo "error: --arch is arm64 or x64" >&2; exit 2 ;; esac
ggd=${ggd:-$root/dist/ggd-darwin-$arch}
[ -x "$ggd" ] || { echo "error: no ggd at $ggd (npm run build, or --ggd FILE)" >&2; exit 2; }
version=$(node -p "require('$root/package.json').version")

app=$out/GlassGames-$arch.app
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
rm -rf "$app"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Helpers" "$app/Contents/Resources/fonts"

echo "== the pictures (from assets/emblem/mark-sage.svg)"
swift "$here/render-art.swift" "$work/art" >/dev/null
iconutil -c icns "$work/art/AppIcon.iconset" -o "$app/Contents/Resources/AppIcon.icns"
cp "$work/art/mark.png" "$app/Contents/Resources/mark.png"
# the startup animation's 3D pieces: pre-rendered rotation sheets (render-intro-3d.swift makes them; they are committed)
mkdir -p "$app/Contents/Resources/intro"
cp "$root/assets/intro/"*.png "$root/assets/intro/sheets.json" "$app/Contents/Resources/intro/"
cp "$here/Resources/fonts/"* "$app/Contents/Resources/fonts/"

echo "== the app ($target)"
# What the app is built against, baked in at build time (the environment can't change them in the built app):
#   GG_LICENSE_KEY  the key Game Engine licenses are checked with (base64url of the raw 32 bytes)
#   GG_STORE_URL    the store (default: the production store, https://glassgames.dev)
#   GG_SITE_URL     the site that hosts the checkout page (default: the production site, https://glassgames.dev)
# A release gets the store's real key and the production URLs. A test build names the local ones explicitly:
#   GG_LICENSE_KEY=... GG_STORE_URL=http://127.0.0.1:8795 GG_SITE_URL=http://127.0.0.1:4334 packaging/macos/build-app.sh
# Without a key, no license unlocks (a development run may name one with GG_LICENSE_PUBKEY instead).
src="$here/Sources"
store=${GG_STORE_URL:-https://glassgames.dev}
site=${GG_SITE_URL:-https://glassgames.dev}
for u in "$store" "$site"; do
  # an origin only: https, or http on this Mac; nothing the sed below could misread
  case "$u" in
    https://*|http://127.0.0.1|http://127.0.0.1:*|http://localhost|http://localhost:*) ;;
    *) echo "error: $u is not an https URL (or http://127.0.0.1:PORT)" >&2; exit 2 ;;
  esac
  case "$u" in *[!A-Za-z0-9:/._-]*) echo "error: $u has characters a store or site URL doesn't" >&2; exit 2 ;; esac
  case "${u#*://}" in */*|*@*) echo "error: $u must be an origin, with no path or user" >&2; exit 2 ;; esac
done
mkdir -p "$work/src" && cp "$here"/Sources/*.swift "$work/src/"
if [ -n "${GG_LICENSE_KEY:-}" ]; then
  case "$GG_LICENSE_KEY" in *[!A-Za-z0-9_-]*) echo "error: GG_LICENSE_KEY is base64url of a 32-byte key" >&2; exit 2 ;; esac
  [ "${#GG_LICENSE_KEY}" = 43 ] || { echo "error: GG_LICENSE_KEY is base64url of a 32-byte key (43 characters)" >&2; exit 2 ; }
  grep -q 'static let productionKey = ""' "$work/src/Engine.swift" || { echo "error: no productionKey line to set in Engine.swift" >&2; exit 2; }
  sed -i '' "s|static let productionKey = \"\"|static let productionKey = \"$GG_LICENSE_KEY\"|" "$work/src/Engine.swift"
  echo "== license key baked in"
fi
for line in bakedStore bakedSite; do
  grep -q "static let $line = \"\"" "$work/src/Engine.swift" || { echo "error: no $line line to set in Engine.swift" >&2; exit 2; }
done
sed -i '' "s|static let bakedStore = \"\"|static let bakedStore = \"$store\"|; s|static let bakedSite = \"\"|static let bakedSite = \"$site\"|" "$work/src/Engine.swift"
echo "== store baked in: $store"
echo "== site baked in:  $site"
src="$work/src"
swiftc -O -parse-as-library -swift-version 5 -target "$target" -framework SwiftUI -framework AppKit -framework WebKit \
  "$src"/*.swift -o "$app/Contents/MacOS/GlassGames"

echo "== ggd ($ggd)"
cp "$ggd" "$app/Contents/Helpers/ggd"
chmod 755 "$app/Contents/Helpers/ggd"

cat > "$app/Contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key><string>en</string>
  <key>CFBundleDisplayName</key><string>GlassGames</string>
  <key>CFBundleExecutable</key><string>GlassGames</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>CFBundleIdentifier</key><string>dev.glassgames.setup</string>
  <key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
  <key>CFBundleName</key><string>GlassGames</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>$version</string>
  <key>CFBundleURLTypes</key>
  <array>
    <dict>
      <key>CFBundleURLName</key><string>dev.glassgames.engine</string>
      <key>CFBundleURLSchemes</key><array><string>glassgames</string></array>
    </dict>
  </array>
  <key>CFBundleVersion</key><string>$version</string>
  <key>LSApplicationCategoryType</key><string>public.app-category.developer-tools</string>
  <key>LSMinimumSystemVersion</key><string>14.0</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSHumanReadableCopyright</key><string>Copyright 2026 Drycraf, Inc. Apache-2.0.</string>
  <key>NSPrincipalClass</key><string>NSApplication</string>
</dict>
</plist>
EOF
printf 'APPL????' > "$app/Contents/PkgInfo"

echo "== ad hoc signature (local use; sign-macos.sh signs for release)"
# ggd keeps the signature it came with (the build's ad hoc one, or the release's Developer ID one), so the ggd in the
# app is byte for byte the published ggd-darwin-ARCH.
codesign --verify --strict "$app/Contents/Helpers/ggd" 2>/dev/null || codesign --force --sign - "$app/Contents/Helpers/ggd"
codesign --force --sign - "$app"
codesign --verify --strict "$app"
echo "wrote $app"
