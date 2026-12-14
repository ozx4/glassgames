#!/usr/bin/env bash
# Checks the setup window's engine (packaging/macos/check-engine.swift) against a real ggd, in a throwaway folder:
#
#   packaging/macos/check-engine.sh [GGD]      GGD defaults to dist/ggd-darwin-ARCH (npm run build)
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
arch=$(uname -m); [ "$arch" = x86_64 ] && arch=x64
ggd=${1:-$root/dist/ggd-darwin-$arch}
[ -x "$ggd" ] || { echo "error: no ggd at $ggd (npm run build, or give its path)" >&2; exit 2; }
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
swiftc -parse-as-library -swift-version 5 -module-name CheckEngine "$here/Sources/Engine.swift" "$here/Sources/Updates.swift" "$here/Sources/DeliveryCore.swift" "$here/check-engine.swift" -o "$tmp/check-engine" 2>&1 | grep -v "^$" || true
GG_CHECK_DIR=$tmp GG_GGD=$ggd GG_PREFIX=$tmp/prefix GG_PROFILE=$tmp/zprofile XDG_CONFIG_HOME=$tmp/config GLASSGAMES_CONFIG=$tmp/config/glassgames/hub.json \
  "$tmp/check-engine"
