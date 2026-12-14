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
cp "$here/Resources/fonts/"* "$app/Contents/Resources/fonts/"

echo "== the app ($target)"
swiftc -O -parse-as-library -swift-version 5 -target "$target" -framework SwiftUI -framework AppKit \
  "$here"/Sources/*.swift -o "$app/Contents/MacOS/GlassGames"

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
