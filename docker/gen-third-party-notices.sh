#!/bin/sh
# Write THIRD_PARTY_NOTICES for what the image bundles: Node.js, the Debian packages, and Tailscale. Reads them from a
# built image, so the notices are for exactly what shipped.
#
#   docker/gen-third-party-notices.sh [IMAGE] [OUT]       defaults: glassgames-hub:dev, dist/THIRD_PARTY_NOTICES.txt
#
# IMAGE has to be in the local image store (docker buildx build --load ...). The hub's own code and its license are
# not in the file; the packaged executables (npm run build) embed Node too, under the same license text (Node's LICENSE).
set -eu
cd "$(dirname "$0")/.."
IMAGE=${1:-glassgames-hub:dev}
OUT=${2:-dist/THIRD_PARTY_NOTICES.txt}
mkdir -p "$(dirname "$OUT")"
docker run --rm --entrypoint sh "$IMAGE" -c '
  echo "THIRD-PARTY NOTICES"
  echo
  echo "This image bundles the software below. Each is under its own license, reproduced here or named with its source."
  echo
  echo "================================================================"
  echo "Node.js $(node --version)  (https://nodejs.org)"
  echo "================================================================"
  # The node image keeps the release'"'"'s license file beside the binary (it lists Node'"'"'s bundled dependencies, V8, OpenSSL, ICU, and so on).
  cat /usr/local/LICENSE 2>/dev/null || echo "(LICENSE not found in the image: see https://github.com/nodejs/node/blob/main/LICENSE)"
  echo
  echo "================================================================"
  echo "Tailscale $(tailscale version 2>/dev/null | head -1)  (https://tailscale.com, BSD 3-Clause)"
  echo "================================================================"
  cat /usr/share/doc/tailscale/copyright 2>/dev/null || echo "Copyright (c) Tailscale Inc & contributors. BSD 3-Clause: https://github.com/tailscale/tailscale/blob/main/LICENSE"
  echo
  echo "================================================================"
  echo "Debian packages (name, version, then each package'"'"'s copyright file)"
  echo "================================================================"
  dpkg-query -W -f="\${binary:Package} \${Version}\n" | sort
  for d in /usr/share/doc/*/; do
    p=$(basename "$d")
    [ -f "$d/copyright" ] || continue
    [ "$p" = tailscale ] && continue
    echo
    echo "---- $p ----"
    cat "$d/copyright"
  done
' > "$OUT"
echo "wrote $OUT ($(wc -c < "$OUT" | tr -d ' ') bytes)"
