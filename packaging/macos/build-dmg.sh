#!/usr/bin/env bash
# Makes the disk image a Mac person downloads: GlassGames.app beside a link to Applications, on a brushed-silver
# window that says to drag one onto the other. Opened, the disk shows the app's icon (on the desktop, in the Finder's
# sidebar and window title), not the Finder's plain drive. The downloaded .dmg file itself keeps macOS's disk-image
# icon: a file's own icon lives in its resource fork, which a download doesn't carry.
#
#   packaging/macos/build-dmg.sh --app APP --out FILE.dmg
#
# APP is a built GlassGames-ARCH.app (packaging/macos/build-app.sh). The image is not signed here:
# packaging/sign-macos.sh --dmg signs, notarizes and staples the app first and the image after. The window's layout
# (icon places, the background) is set by asking the Finder; with no Finder to ask (no one signed in at the screen,
# or automation refused) the image still works, with its icons wherever the Finder puts them.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
app= out=
while [ $# -gt 0 ]; do
  case $1 in
    --app) app=$2; shift 2 ;;
    --out) out=$2; shift 2 ;;
    *) echo "usage: $0 --app APP --out FILE.dmg" >&2; exit 2 ;;
  esac
done
[ -d "$app" ] && [ -n "$out" ] || { echo "usage: $0 --app APP --out FILE.dmg" >&2; exit 2; }

work=$(mktemp -d)
mnt=
cleanup() {
  if [ -n "$mnt" ]; then hdiutil detach -quiet "$mnt" 2>/dev/null || hdiutil detach -quiet -force "$mnt" 2>/dev/null || true; fi
  rm -rf "$work"
}
trap cleanup EXIT

stage=$work/stage
mkdir -p "$stage/.background"
ditto "$app" "$stage/GlassGames.app"
ln -s /Applications "$stage/Applications"
swift "$here/render-art.swift" "$work/art" >/dev/null
tiffutil -cathidpicheck "$work/art/dmg-background.png" "$work/art/dmg-background@2x.png" -out "$stage/.background/background.tiff" 2>/dev/null

# Read-write first, so the Finder can lay the window out; then compressed and read-only.
hdiutil create -quiet -volname GlassGames -srcfolder "$stage" -fs HFS+ -format UDRW -ov "$work/rw.dmg"
mnt=$(hdiutil attach -readwrite -noverify -noautoopen "$work/rw.dmg" | awk -F'\t' '/\/Volumes\// {print $NF; exit}')
vol=$(basename "$mnt")
# At most 30 seconds: a first run may wait on the automation question, and the image doesn't need the answer.
if perl -e 'alarm shift; exec @ARGV' 30 osascript - "$vol" >/dev/null 2>&1 <<'EOF'
on run argv
  tell application "Finder"
    tell disk (item 1 of argv)
      open
      set current view of container window to icon view
      set toolbar visible of container window to false
      set statusbar visible of container window to false
      set bounds of container window to {200, 140, 840, 562}
      set opts to the icon view options of container window
      set arrangement of opts to not arranged
      set icon size of opts to 112
      set text size of opts to 13
      set background picture of opts to file ".background:background.tiff"
      set position of item "GlassGames.app" of container window to {175, 205}
      set position of item "Applications" of container window to {465, 205}
      update without registering applications
      delay 1
      close
    end tell
  end tell
end run
EOF
then echo "laid out the window"; else echo "note: the Finder didn't lay the window out (no one at the screen, or automation refused): the image works without it"; fi
# The disk's icon: the app's own (build-app.sh makes it). It goes in after the Finder is done with the window: a
# .VolumeIcon.icns in the source folder doesn't reach the image, and one copied in before the layout is gone after it.
# Then the root's Finder flags get "has a custom icon" (0x0400: bit 2 of FinderInfo's byte 8), whatever else they
# hold kept, and the Finder shows the icon.
cp "$app/Contents/Resources/AppIcon.icns" "$mnt/.VolumeIcon.icns"
info=$(xattr -px com.apple.FinderInfo "$mnt" 2>/dev/null | tr -d ' \n' || true)
[ "${#info}" = 64 ] || info=$(printf '%064d' 0)
xattr -wx com.apple.FinderInfo "${info:0:16}$(printf '%02x' $(( 0x${info:16:2} | 0x04 )))${info:18}" "$mnt"
chmod -Rf go-w "$mnt" 2>/dev/null || true
sync
hdiutil detach -quiet "$mnt" || hdiutil detach -quiet -force "$mnt"
mnt=
hdiutil convert -quiet "$work/rw.dmg" -format UDZO -imagekey zlib-level=9 -ov -o "$out"
hdiutil verify -quiet "$out"
echo "wrote $out"
