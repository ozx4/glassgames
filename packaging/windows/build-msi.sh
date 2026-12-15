#!/usr/bin/env bash
# Builds the Windows installer, dist/ggd-win-x64.msi: the signed ggd.exe, MinGit and the Studio Manager app
# (packaging/windows/app, a WinUI 3 app). Runs on a Mac or Linux; the app is published and WiX runs on a Windows build
# machine reached over SSH (neither builds anywhere else).
#
#   GG_LICENSE_KEY=... [GG_STORE_URL=... GG_SITE_URL=...] packaging/windows/build-msi.sh [--exe FILE] [--host SSH_HOST] [--out FILE] [--unbaked] [--apply --paid-ok]
#
# --exe defaults to dist/ggd-win-x64.exe (sign it first: packaging/sign-windows.sh), --host to $GGD_WIN_BUILD_HOST,
# --out to dist/ggd-win-x64.msi. The host needs the .NET 10 SDK (%LOCALAPPDATA%\Microsoft\dotnet10\dotnet.exe, else
# `dotnet` on the PATH) and WiX 5 (put in place per user when missing: dotnet tool install --global wix --version 5.0.2;
# the UI extension is added the same way). The MSI is not signed here: packaging/sign-windows.sh dist/ggd-win-x64.msi signs it.
#
# The app's own files are signed on the way, as build-setup.sh signs its engine: the app is published on the host, which
# lists every program file in it (.exe, .dll) that carries no signature; ours (GlassGames.exe, GlassGames.dll,
# GlassGames.Core.dll: names starting GlassGames) come back here, packaging/sign-windows.sh signs them (given --apply --paid-ok;
# without them that's a dry run and they stay unsigned), and they go back before WiX runs. Any other unsigned file stops the
# build: it isn't ours to sign. A signed build then checks on Windows that no program file in the app, and not ggd.exe, is
# left unsigned or carries a bad signature. Unsigned, Windows 11's Smart App Control blocks the app on PCs where it is on.
#
# The app bakes in the store's public key and its addresses at build time (app/README.md): GG_LICENSE_KEY (base64url,
# 43 characters) is required, and a build without it stops. A test build against the local store also names
# GG_STORE_URL=http://127.0.0.1:8795 and GG_SITE_URL=http://127.0.0.1:4334; left out, they are production's
# (https://glassgames.dev). --unbaked says on purpose that a development build bakes nothing.
#
# It carries the GitHub CLI too (gh, MIT, github.com/cli/cli), the release pinned below and checked against the SHA-256 in the
# release's own checksums file (gh_VERSION_checksums.txt, which the pin below was copied from), cached like MinGit. It lands in
# ggd\gh (bin\gh.exe, LICENSE) so a person never downloads it: setup signs them in and nothing more.
#
# It carries git too: MinGit (Git for Windows' portable build, GPL-2.0, source at github.com/git-for-windows/git), the
# release pinned below, checked against the checksum Git for Windows publishes, and kept in GGD_CACHE (default
# ~/.cache/glassgames) between builds.
#
# packaging/windows/build-windows.sh runs this and then the setup (build-setup.sh) after building ggd.exe.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
exe=$root/dist/ggd-win-x64.exe host=${GGD_WIN_BUILD_HOST:-} out=$root/dist/ggd-win-x64.msi unbaked=0
sign=()
while [ $# -gt 0 ]; do
  case $1 in
    --exe) exe=$2; shift 2 ;;
    --host) host=$2; shift 2 ;;
    --out) out=$2; shift 2 ;;
    --unbaked) unbaked=1; shift ;;
    --apply|--paid-ok) sign+=("$1"); shift ;;
    *) echo "usage: $0 [--exe FILE] [--host SSH_HOST] [--out FILE] [--unbaked] [--apply --paid-ok]" >&2; exit 2 ;;
  esac
done
# A signed build (sign-windows.sh applies, as lib.sh decides) is checked on the host before WiX runs.
signed=0
if [ "${GGD_SIGN_APPLY:-0}" = 1 ] || [[ " ${sign[*]:-} " == *" --apply "* ]]; then signed=1; fi
[ -f "$exe" ] || { echo "error: no ggd.exe at $exe (npm run build -- --target win-x64, then sign it)" >&2; exit 2; }
[ -n "$host" ] || { echo "error: name the Windows build machine: --host HOST or GGD_WIN_BUILD_HOST" >&2; exit 2; }
version=$(node -p "require('$root/package.json').version")
mingit_tag=v2.56.1.windows.2
mingit_zip=MinGit-2.56.1.2-64-bit.zip
mingit_sha256=e9a9cad9be796c049d2bf709aadb728d85615011675b8e0c67548bda66f30d28
gh_version=2.107.0
gh_zip=gh_${gh_version}_windows_amd64.zip
gh_sha256=c3614688f33174151507c695fecdcf6cb66455106a6c6bcd765d6b1ef71c2135
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "error: an MSI's version is three numbers; package.json says $version" >&2; exit 2; }

# What the app bakes in. The same rules as the app's own build check (a release stops without them), made here first so a
# missing key costs no upload. The values go on a command line below, so only these characters pass.
key=${GG_LICENSE_KEY:-} store=${GG_STORE_URL:-} site=${GG_SITE_URL:-}
origin='^(https://[A-Za-z0-9.-]+|http://(127\.0\.0\.1|localhost))(:[0-9]+)?/?$'
if [ "$unbaked" = 0 ]; then
  [[ "$key" =~ ^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$ ]] || { echo "error: a build needs the store's public key: GG_LICENSE_KEY=<base64url of the 32-byte key, 43 characters> (or --unbaked for a development build)" >&2; exit 2; }
  [ -z "$store" ] || [[ "$store" =~ $origin ]] || { echo "error: GG_STORE_URL '$store' is not an origin (https://host, or http://127.0.0.1 or http://localhost)" >&2; exit 2; }
  [ -z "$site" ] || [[ "$site" =~ $origin ]] || { echo "error: GG_SITE_URL '$site' is not an origin (https://host, or http://127.0.0.1 or http://localhost)" >&2; exit 2; }
else
  key= store= site=
fi

work=$(mktemp -d)
remote="gg-msi-$(date +%s)-$$"
trap 'rm -rf "$work"' EXIT

echo "== the installer's pictures, icon and license page"
swift "$here/render-art.swift" "$work" >/dev/null
cp "$here/glassgames.wxs" "$work/"
cp "$exe" "$work/ggd.exe"

echo "== the app's source (its icon is rendered afresh on the host from the same art)"
# macOS tar: no resource forks or extended attributes in the archive (they unpack as ._ files on Windows).
COPYFILE_DISABLE=1 tar --no-xattrs --exclude='._*' --exclude=bin --exclude=obj --exclude=.vs --exclude=TestResults -C "$here/app" -cf "$work/app.tar" .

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
echo "== the GitHub CLI (gh $gh_version)"
if [ ! -f "$cache/$gh_zip" ] || [ "$(shasum -a 256 "$cache/$gh_zip" | cut -d' ' -f1)" != "$gh_sha256" ]; then
  curl -fsSL --proto '=https' -o "$cache/$gh_zip.part" "https://github.com/cli/cli/releases/download/v$gh_version/$gh_zip"
  mv "$cache/$gh_zip.part" "$cache/$gh_zip"
fi
[ "$(shasum -a 256 "$cache/$gh_zip" | cut -d' ' -f1)" = "$gh_sha256" ] || { echo "error: $gh_zip doesn't match the SHA-256 GitHub published in gh_${gh_version}_checksums.txt" >&2; exit 1; }
mkdir -p "$work/gh"
unzip -q "$cache/$gh_zip" -d "$work/gh"
[ -f "$work/gh/bin/gh.exe" ] && [ -f "$work/gh/LICENSE" ] || { echo "error: $gh_zip has no bin/gh.exe or LICENSE" >&2; exit 1; }
cat > "$work/build.ps1" <<'EOF'
param([string]$Step, [string]$Version, [string]$Key = '', [string]$StoreUrl = '', [string]$SiteUrl = '', [switch]$Unbaked, [switch]$Signed)
$ErrorActionPreference = 'Stop'
if ($Step -notin 'publish', 'wix') { throw "-Step is publish or wix, not '$Step'" }
Set-Location $PSScriptRoot
$env:DOTNET_CLI_TELEMETRY_OPTOUT = '1'; $env:DOTNET_NOLOGO = '1'; $env:DOTNET_SKIP_FIRST_TIME_EXPERIENCE = '1'
# Every program file in the published app, as a path inside it, with Windows' verdict on its signature.
function Programs {
  $base = (Resolve-Path app).Path.TrimEnd('\') + '\'
  Get-ChildItem app -Recurse -File -Include *.exe, *.dll | ForEach-Object {
    [pscustomobject]@{ Name = $_.FullName.Substring($base.Length); Status = [string](Get-AuthenticodeSignature $_.FullName).Status }
  }
}
$dotnet = Join-Path $env:LOCALAPPDATA 'Microsoft\dotnet10\dotnet.exe'
if (-not (Test-Path $dotnet)) { $dotnet = 'dotnet' }
"dotnet $(& $dotnet --version)"
$wix = Join-Path $env:USERPROFILE '.dotnet\tools\wix.exe'
if (-not (Test-Path $wix)) {
  & $dotnet tool install --global wix --version 5.0.2 | Out-Null
  if (-not (Test-Path $wix)) { throw "WiX isn't installed here: dotnet tool install --global wix --version 5.0.2" }
}
# The wizard's extension lives in the user's WiX cache, which a cleanup can empty: put it back when it's gone.
if (-not ((& $wix extension list -g 2>$null) -match 'WixToolset\.UI\.wixext 5\.0\.2')) { & $wix extension add -g WixToolset.UI.wixext/5.0.2 | Out-Null }
if (-not ((& $wix extension list -g 2>$null) -match 'WixToolset\.Util\.wixext 5\.0\.2')) { & $wix extension add -g WixToolset.Util.wixext/5.0.2 | Out-Null }

if ($Step -eq 'publish') {
  # The app: its source arrives as a tar (macOS's tar can't write to a Windows folder), and is published self-contained.
  New-Item -ItemType Directory -Force -Path appsrc | Out-Null
  & "$env:SystemRoot\System32\tar.exe" -xf app.tar -C appsrc
  if ($LASTEXITCODE -ne 0) { throw "couldn't unpack the app's source ($LASTEXITCODE)" }
  Copy-Item glassgames.ico appsrc\src\GlassGames.App\Assets\GlassGames.ico -Force
  $props = @('-c', 'Release', '-p:Platform=x64', "-p:Version=$Version", '-p:DebugType=none', '-p:DebugSymbols=false', '-o', (Join-Path $PSScriptRoot 'app'), '--nologo')
  if ($Unbaked) { $props += '-p:GGUnbaked=true' }
  else {
    $props += "-p:GGLicenseKey=$Key"
    if ($StoreUrl) { $props += "-p:GGStoreUrl=$StoreUrl" }
    if ($SiteUrl) { $props += "-p:GGSiteUrl=$SiteUrl" }
  }
  "== dotnet publish the app"
  & $dotnet publish appsrc\src\GlassGames.App\GlassGames.App.csproj @props
  if ($LASTEXITCODE -ne 0) { throw "dotnet publish failed ($LASTEXITCODE)" }
  if (-not (Test-Path app\GlassGames.exe)) { throw 'the publish has no GlassGames.exe' }
  $files = Get-ChildItem app -Recurse -File
  "published $($files.Count) files, $([math]::Round(($files | Measure-Object Length -Sum).Sum / 1MB)) MB; GlassGames.exe $((Get-Item app\GlassGames.exe).VersionInfo.FileVersion)"
  # The ones with no signature at all, for the Mac to sign (or refuse).
  $unsigned = @(Programs | Where-Object Status -eq 'NotSigned' | ForEach-Object Name)
  [IO.File]::WriteAllLines((Join-Path $PSScriptRoot 'unsigned.txt'), [string[]]$unsigned)
  "unsigned program files: $(if ($unsigned) { $unsigned -join ', ' } else { 'none' })"
  return
}

if ($Signed) {
  # Nothing left unsigned and no signature Windows doesn't accept, ours or the runtime's, and ggd.exe is signed too.
  $bad = @(Programs | Where-Object Status -ne 'Valid' | ForEach-Object { "$($_.Name) ($($_.Status))" })
  $ggd = [string](Get-AuthenticodeSignature ggd.exe).Status
  if ($ggd -ne 'Valid') { $bad += "ggd.exe ($ggd)" }
  if ($bad) { throw "a signed build carries program files Windows doesn't accept as signed: $($bad -join ', ')" }
  "every program file in the app, and ggd.exe, has a valid signature"
}
"== wix build"
& $wix build -arch x64 -d "Version=$Version" -ext WixToolset.UI.wixext -ext WixToolset.Util.wixext -o ggd-win-x64.msi glassgames.wxs
if ($LASTEXITCODE -ne 0) { throw "wix build failed ($LASTEXITCODE)" }
"built ggd-win-x64.msi, $((Get-Item ggd-win-x64.msi).Length) bytes"
EOF

bake=-Unbaked
if [ "$unbaked" = 0 ]; then
  bake="-Key $key"
  [ -z "$store" ] || bake="$bake -StoreUrl $store"
  [ -z "$site" ] || bake="$bake -SiteUrl $site"
fi
on_host() { ssh -o BatchMode=yes "$host" "powershell -NoProfile -ExecutionPolicy Bypass -File \$env:USERPROFILE\\$remote\\build.ps1 $*"; }
# The app's unsigned files the host listed: ours (a name starting GlassGames, at the app's top) are signed here and put
# back. Any other is never signed: it stops a signed build, and an unsigned (test) build only says so.
sign_app() {
  local names=() ours=() other=() n files=()
  while IFS= read -r n || [ -n "$n" ]; do n=${n%$'\r'}; [ -z "$n" ] || names+=("$n"); done < "$work/unsigned.txt"
  for n in ${names[@]+"${names[@]}"}; do
    if [[ "$n" =~ ^GlassGames(\.[A-Za-z0-9]+)*\.(exe|dll)$ ]]; then ours+=("$n"); else other+=("$n"); fi
  done
  if [ "${#other[@]}" -gt 0 ]; then
    [ "$signed" = 1 ] || echo "note: the app's publish carries ${other[*]} unsigned, which isn't ours to sign: a signed build stops here"
    [ "$signed" = 0 ] || { echo "error: the app's publish carries ${other[*]} unsigned, and it isn't ours to sign: find where it comes from before releasing" >&2; return 1; }
  fi
  [ "${#ours[@]}" -gt 0 ] || { echo "the app has none of ours left to sign"; return 0; }
  echo "== sign the app's own files: ${ours[*]}"
  mkdir -p "$work/sign"
  for n in "${ours[@]}"; do
    scp -q -o BatchMode=yes "$host:$remote/app/$n" "$work/sign/$n" || return 1
    files+=("$work/sign/$n")
  done
  "$root/packaging/sign-windows.sh" ${sign[@]+"${sign[@]}"} "${files[@]}" || return 1
  for n in "${ours[@]}"; do scp -q -o BatchMode=yes "$work/sign/$n" "$host:$remote/app/$n" || return 1; done
}
ssh -o BatchMode=yes "$host" "New-Item -ItemType Directory -Force -Path \$env:USERPROFILE\\$remote | Out-Null" >/dev/null
scp -q -r -o BatchMode=yes "$work"/* "$host:$remote/"
status=0
{
  echo "== on $host: publish the app ($version)" &&
  on_host -Step publish -Version "$version" $bake &&
  scp -q -o BatchMode=yes "$host:$remote/unsigned.txt" "$work/unsigned.txt" &&
  sign_app &&
  echo "== on $host: wix build" &&
  on_host -Step wix -Version "$version" $([ "$signed" = 0 ] || echo -Signed) &&
  scp -q -o BatchMode=yes "$host:$remote/ggd-win-x64.msi" "$out"
} || status=$?
ssh -o BatchMode=yes "$host" "Remove-Item -Recurse -Force \$env:USERPROFILE\\$remote" >/dev/null || echo "note: couldn't remove $remote on $host"
[ "$status" = 0 ] && [ -f "$out" ] || { echo "error: the MSI wasn't built" >&2; exit 1; }
echo "wrote $out, $(wc -c < "$out" | tr -d ' ') bytes (unsigned: packaging/sign-windows.sh $out signs it)"
