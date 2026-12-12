#!/usr/bin/env bash
# Builds GlassGames Setup, dist/ggd-win-x64-setup.exe: the Windows download a person opens. It carries the signed MSI
# (packaging/windows/build-msi.sh) and shows that MSI's own wizard (setup.wxs); being an .exe, it shows the GlassGames
# icon where Windows would draw every .msi with its own. WiX runs on a Windows build machine over SSH, as for the MSI.
#
#   packaging/windows/build-setup.sh [--msi FILE] [--host SSH_HOST] [--out FILE] [--apply --paid-ok]
#
# --msi defaults to dist/ggd-win-x64.msi (sign it first: the setup carries it as it is), --host to $GGD_WIN_BUILD_HOST,
# --out to dist/ggd-win-x64-setup.exe. The host needs WiX 5 and its bootstrapper extension (put back when missing).
#
# A setup .exe is signed twice. First the engine inside it, the part Windows keeps to run the uninstall: WiX detaches
# it, packaging/sign-windows.sh signs it here (given --apply --paid-ok; without them that's a dry run and the engine
# stays unsigned), and WiX puts it back. Then the whole .exe, after this script: packaging/sign-windows.sh FILE.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
msi=$root/dist/ggd-win-x64.msi host=${GGD_WIN_BUILD_HOST:-} out=$root/dist/ggd-win-x64-setup.exe
sign=()
while [ $# -gt 0 ]; do
  case $1 in
    --msi) msi=$2; shift 2 ;;
    --host) host=$2; shift 2 ;;
    --out) out=$2; shift 2 ;;
    --apply|--paid-ok) sign+=("$1"); shift ;;
    *) echo "usage: $0 [--msi FILE] [--host SSH_HOST] [--out FILE] [--apply --paid-ok]" >&2; exit 2 ;;
  esac
done
[ -f "$msi" ] || { echo "error: no MSI at $msi (packaging/windows/build-msi.sh, then sign it)" >&2; exit 2; }
[ -n "$host" ] || { echo "error: name the Windows build machine: --host HOST or GGD_WIN_BUILD_HOST" >&2; exit 2; }
version=$(node -p "require('$root/package.json').version")
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "error: a setup's version is three numbers; package.json says $version" >&2; exit 2; }

work=$(mktemp -d)
remote="gg-setup-$(date +%s)-$$"
trap 'rm -rf "$work"' EXIT

echo "== the setup's icon and splash"
swift "$here/render-art.swift" "$work/art" >/dev/null
cp "$work/art/glassgames.ico" "$work/art/splash.bmp" "$here/setup.wxs" "$work/"
rm -rf "$work/art"
cp "$msi" "$work/ggd-win-x64.msi"
cat > "$work/build.ps1" <<'EOF'
param([string]$Step, [string]$Version)
$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot
$wix = Join-Path $env:USERPROFILE '.dotnet\tools\wix.exe'
if (-not (Test-Path $wix)) { throw "WiX isn't installed here: dotnet tool install --global wix --version 5.0.2" }
function Run { & $wix @args; if ($LASTEXITCODE -ne 0) { throw "wix $($args[0]) failed ($LASTEXITCODE)" } }
if ($Step -eq 'build') {
  # WiX 5's bootstrapper extension is WixToolset.BootstrapperApplications.wixext (WixToolset.Bal.wixext 5.x lists as
  # damaged). It lives in the user's WiX cache, which a cleanup can empty: put it back when it's gone.
  if (-not ((& $wix extension list -g 2>$null) -match '^WixToolset\.BootstrapperApplications\.wixext 5\.0\.2$')) {
    & $wix extension add -g WixToolset.BootstrapperApplications.wixext/5.0.2 | Out-Null
  }
  # The name it's built under is the one Windows keeps it by (never plain setup.exe, which WiX refuses: Windows loads
  # compatibility shims into a file of that name).
  Run build -arch x64 -d "Version=$Version" -ext WixToolset.BootstrapperApplications.wixext -o ggd-win-x64-setup.exe setup.wxs
  Run burn detach ggd-win-x64-setup.exe -engine engine.exe
  "built ggd-win-x64-setup.exe, $((Get-Item ggd-win-x64-setup.exe).Length) bytes; detached its engine"
} else {
  New-Item -ItemType Directory -Force -Path out | Out-Null
  Run burn reattach ggd-win-x64-setup.exe -engine engine.exe -o out\ggd-win-x64-setup.exe
  "reattached the engine: $((Get-Item out\ggd-win-x64-setup.exe).Length) bytes"
}
EOF

on_host() { ssh -o BatchMode=yes "$host" "powershell -NoProfile -ExecutionPolicy Bypass -File \$env:USERPROFILE\\$remote\\build.ps1 $*"; }
status=0
ssh -o BatchMode=yes "$host" "New-Item -ItemType Directory -Force -Path \$env:USERPROFILE\\$remote | Out-Null" >/dev/null
scp -q -o BatchMode=yes "$work"/* "$host:$remote/"
{
  echo "== on $host: wix build ($version), then detach the engine" &&
  on_host -Step build -Version "$version" &&
  scp -q -o BatchMode=yes "$host:$remote/engine.exe" "$work/engine.exe" &&
  echo "== sign the engine" &&
  "$root/packaging/sign-windows.sh" ${sign[@]+"${sign[@]}"} "$work/engine.exe" &&
  scp -q -o BatchMode=yes "$work/engine.exe" "$host:$remote/engine.exe" &&
  echo "== on $host: reattach the engine" &&
  on_host -Step reattach &&
  scp -q -o BatchMode=yes "$host:$remote/out/ggd-win-x64-setup.exe" "$out"
} || status=$?
ssh -o BatchMode=yes "$host" "Remove-Item -Recurse -Force \$env:USERPROFILE\\$remote" >/dev/null || echo "note: couldn't remove $remote on $host"
[ "$status" = 0 ] && [ -f "$out" ] || { echo "error: the setup wasn't built" >&2; exit 1; }
echo "wrote $out (the .exe itself is unsigned: packaging/sign-windows.sh $out signs it)"
