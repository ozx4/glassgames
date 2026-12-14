#!/usr/bin/env bash
# Renders the startup animation's 3D pieces into rotation sprite sheets (assets/intro), for a platform that can't render them
# live. The Mac app doesn't use them: it builds the same objects at runtime from Sources/IntroModels.swift.
#
#   packaging/macos/render-intro-3d.sh [OUT_DIR] [only,these,names]
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
swiftc -O -parse-as-library -swift-version 5 -module-name RenderIntro3D "$here/Sources/Intro.swift" "$here/Sources/IntroModels.swift" "$here/render-intro-3d.swift" -o "$tmp/render" 2>&1 | grep -v "^$" || true
"$tmp/render" "$@"
