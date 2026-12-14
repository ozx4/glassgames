#!/usr/bin/env bash
# Renders the startup animation (Sources/Intro.swift, IntroView.swift) as a frame sequence, an MP4 and a GIF for review:
#
#   packaging/macos/render-intro.sh [--app GlassGames.app] [--step manage|welcome] [--fps 30] [--reduced] --out DIR
#
# It runs the built app's snapshot mode (GG_INTRO_FRAMES: each frame drawn for its own time, so how fast this Mac is
# doesn't matter, and no screen-recording permission is needed), then builds DIR/intro.mp4 and DIR/intro.gif with
# ffmpeg. Nothing is installed and no setting is touched; the app only draws sample data (GG_FAKE=1).
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
arch=$(uname -m); [ "$arch" = x86_64 ] && arch=x64
app=$root/dist/GlassGames-$arch.app step=manage fps=30 out= reduced=
while [ $# -gt 0 ]; do
  case $1 in
    --app) app=$2; shift 2 ;;
    --step) step=$2; shift 2 ;;
    --fps) fps=$2; shift 2 ;;
    --reduced) reduced=1; shift ;;
    --out) out=$2; shift 2 ;;
    *) echo "usage: $0 [--app APP] [--step manage|welcome] [--fps N] [--reduced] --out DIR" >&2; exit 2 ;;
  esac
done
[ -n "$out" ] || { echo "error: --out DIR" >&2; exit 2; }
[ -x "$app/Contents/MacOS/GlassGames" ] || { echo "error: no app at $app (packaging/macos/build-app.sh)" >&2; exit 2; }
ffmpeg=$(command -v ffmpeg || echo /opt/homebrew/bin/ffmpeg)
frames=$out/frames-$step${reduced:+-reduced}
rm -rf "$frames"; mkdir -p "$frames"
home=; [ "$step" = manage ] && home=1
GG_SNAPSHOT=$frames/unused.png GG_STEP=$step GG_HOME=$home GG_FAKE=1 GG_INTRO_FRAMES=$frames GG_INTRO_FPS=$fps GG_INTRO_REDUCED=$reduced \
  "$app/Contents/MacOS/GlassGames"
name=intro-$step${reduced:+-reduced}
"$ffmpeg" -y -loglevel error -framerate "$fps" -i "$frames/f%04d.png" -c:v libx264 -pix_fmt yuv420p -crf 14 -vf "scale=trunc(iw/2)*2:trunc(ih/2)*2" "$out/$name.mp4"
"$ffmpeg" -y -loglevel error -framerate "$fps" -i "$frames/f%04d.png" -vf "scale=620:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=128[p];[b][p]paletteuse=dither=bayer:bayer_scale=4" "$out/$name.gif"
echo "wrote $out/$name.mp4 and $out/$name.gif ($(ls "$frames" | grep -c '^f') frames in $frames)"
