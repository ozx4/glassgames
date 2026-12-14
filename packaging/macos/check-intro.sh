#!/usr/bin/env bash
# Checks the startup animation's timing and physics (packaging/macos/Sources/Intro.swift, which has no UI) with
# packaging/macos/check-intro.swift. It needs no ggd and touches nothing: the two files compile alone and run.
#
#   packaging/macos/check-intro.sh
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
swiftc -O -parse-as-library -swift-version 5 -module-name CheckIntro "$here/Sources/Intro.swift" "$here/check-intro.swift" -o "$tmp/check-intro" 2>&1 | grep -v "^$" || true
GG_INTRO_ASSETS="$here/../../assets/intro" "$tmp/check-intro"
