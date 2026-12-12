#!/usr/bin/env bash
# Builds the Windows installer, dist/ggd-win-x64.msi, around the signed ggd.exe. Runs on a Mac or Linux; WiX itself
# runs on a Windows build machine reached over SSH (WiX builds MSIs only on Windows).
#
#   packaging/windows/build-msi.sh [--exe FILE] [--host SSH_HOST] [--out FILE]
#
# --exe defaults to dist/ggd-win-x64.exe (sign it first: packaging/sign-windows.sh), --host to $GGD_WIN_BUILD_HOST,
# --out to dist/ggd-win-x64.msi. The host needs the .NET SDK and WiX 5 (once: dotnet tool install --global wix
# --version 5.0.2, then wix extension add -g WixToolset.UI.wixext/5.0.2). The MSI is not signed here:
# packaging/sign-windows.sh dist/ggd-win-x64.msi signs it.
#
# It carries git: MinGit (Git for Windows' portable build, GPL-2.0, source at github.com/git-for-windows/git), the
# release pinned below, checked against the checksum Git for Windows publishes, and kept in GGD_CACHE (default
# ~/.cache/glassgames) between builds.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
exe=$root/dist/ggd-win-x64.exe host=${GGD_WIN_BUILD_HOST:-} out=$root/dist/ggd-win-x64.msi
while [ $# -gt 0 ]; do
  case $1 in
    --exe) exe=$2; shift 2 ;;
    --host) host=$2; shift 2 ;;
    --out) out=$2; shift 2 ;;
    *) echo "usage: $0 [--exe FILE] [--host SSH_HOST] [--out FILE]" >&2; exit 2 ;;
  esac
done
[ -f "$exe" ] || { echo "error: no ggd.exe at $exe (npm run build -- --target win-x64, then sign it)" >&2; exit 2; }
[ -n "$host" ] || { echo "error: name the Windows build machine: --host HOST or GGD_WIN_BUILD_HOST" >&2; exit 2; }
version=$(node -p "require('$root/package.json').version")
mingit_tag=v2.56.1.windows.2
mingit_zip=MinGit-2.56.1.2-64-bit.zip
mingit_sha256=e9a9cad9be796c049d2bf709aadb728d85615011675b8e0c67548bda66f30d28
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "error: an MSI's version is three numbers; package.json says $version" >&2; exit 2; }

work=$(mktemp -d)
remote="gg-msi-$(date +%s)-$$"
trap 'rm -rf "$work"' EXIT

echo "== the installer's pictures, icon and license page"
swift "$here/render-art.swift" "$work" >/dev/null
cp "$here/glassgames.wxs" "$work/"
cp "$exe" "$work/ggd.exe"

echo "== git (MinGit ${mingit_tag#v})"
cache=${GGD_CACHE:-$HOME/.cache/glassgames}
mkdir -p "$cache"
if [ ! -f "$cache/$mingit_zip" ] || [ "$(shasum -a 256 "$cache/$mingit_zip" | cut -d' ' -f1)" != "$mingit_sha256" ]; then
  curl -fsSL --proto '=https' -o "$cache/$mingit_zip.part" "https://github.com/git-for-windows/git/releases/download/$mingit_tag/$mingit_zip"
  mv "$cache/$mingit_zip.part" "$cache/$mingit_zip"
fi
[ "$(shasum -a 256 "$cache/$mingit_zip" | cut -d' ' -f1)" = "$mingit_sha256" ] || { echo "error: $mingit_zip doesn't match Git for Windows' published checksum" >&2; exit 1; }
mkdir -p "$work/git"
unzip -q "$cache/$mingit_zip" -d "$work/git"
[ -f "$work/git/cmd/git.exe" ] && [ -f "$work/git/LICENSE.txt" ] || { echo "error: $mingit_zip has no cmd/git.exe or LICENSE.txt" >&2; exit 1; }
cat > "$work/build.ps1" <<'EOF'
param([string]$Version)
$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot
$wix = Join-Path $env:USERPROFILE '.dotnet\tools\wix.exe'
if (-not (Test-Path $wix)) { throw "WiX isn't installed here: dotnet tool install --global wix --version 5.0.2" }
# The wizard's extension lives in the user's WiX cache, which a cleanup can empty: put it back when it's gone.
if (-not ((& $wix extension list -g 2>$null) -match 'WixToolset\.UI\.wixext 5\.0\.2')) { & $wix extension add -g WixToolset.UI.wixext/5.0.2 | Out-Null }
& $wix build -arch x64 -d "Version=$Version" -ext WixToolset.UI.wixext -o ggd-win-x64.msi glassgames.wxs
if ($LASTEXITCODE -ne 0) { throw "wix build failed ($LASTEXITCODE)" }
"built ggd-win-x64.msi, $((Get-Item ggd-win-x64.msi).Length) bytes"
EOF

echo "== on $host: wix build ($version)"
ssh -o BatchMode=yes "$host" "New-Item -ItemType Directory -Force -Path \$env:USERPROFILE\\$remote | Out-Null" >/dev/null
scp -q -r -o BatchMode=yes "$work"/* "$host:$remote/"
status=0
ssh -o BatchMode=yes "$host" "powershell -NoProfile -ExecutionPolicy Bypass -File \$env:USERPROFILE\\$remote\\build.ps1 -Version $version" || status=$?
[ "$status" = 0 ] && scp -q -o BatchMode=yes "$host:$remote/ggd-win-x64.msi" "$out" || true
ssh -o BatchMode=yes "$host" "Remove-Item -Recurse -Force \$env:USERPROFILE\\$remote" >/dev/null || echo "note: couldn't remove $remote on $host"
[ "$status" = 0 ] && [ -f "$out" ] || { echo "error: the MSI wasn't built" >&2; exit 1; }
echo "wrote $out (unsigned: packaging/sign-windows.sh $out signs it)"
