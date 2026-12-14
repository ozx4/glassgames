#!/usr/bin/env bash
# One command for the whole Windows download, on a Mac or Linux: builds ggd.exe, then (on the Windows build machine over
# SSH) publishes the Studio Manager app and builds the MSI around both, then GlassGames Setup around the MSI:
#
#   GG_LICENSE_KEY=... [GG_STORE_URL=... GG_SITE_URL=...] GGD_WIN_BUILD_HOST=HOST packaging/windows/build-windows.sh [--unbaked] [--exe FILE]
#
# A release build needs GG_LICENSE_KEY and stops without it, before anything is built. A test build against the local store
# adds GG_STORE_URL=http://127.0.0.1:8795 GG_SITE_URL=http://127.0.0.1:4334. The version is package.json's. Nothing is signed:
# dist/ggd-win-x64.exe is signed first (packaging/sign-windows.sh) for a release, which is the owner's go-ahead, so
# pass --exe with the signed one; the MSI and the setup are signed after (build-setup.sh carries them as they are).
# Outputs: dist/ggd-win-x64.msi and dist/ggd-win-x64-setup.exe.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
exe= pass=()
while [ $# -gt 0 ]; do
  case $1 in
    --exe) exe=$2; shift 2 ;;
    --unbaked) pass+=(--unbaked); shift ;;
    *) echo "usage: $0 [--unbaked] [--exe FILE]" >&2; exit 2 ;;
  esac
done

# Stop before the long steps when the key is missing (build-msi.sh checks it again).
if [[ ! " ${pass[*]:-} " =~ " --unbaked " ]] && [[ ! "${GG_LICENSE_KEY:-}" =~ ^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$ ]]; then
  echo "error: a build needs the store's public key: GG_LICENSE_KEY=<base64url of the 32-byte key, 43 characters> (or --unbaked for a development build)" >&2
  exit 2
fi

if [ -z "$exe" ]; then
  echo "== ggd.exe"
  (cd "$root" && node packaging/build.ts --target win-x64)
  exe=$root/dist/ggd-win-x64.exe
fi
"$here/build-msi.sh" --exe "$exe" ${pass[@]+"${pass[@]}"}
"$here/build-setup.sh"
ls -l "$root/dist/ggd-win-x64.msi" "$root/dist/ggd-win-x64-setup.exe"
