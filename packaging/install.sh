#!/bin/sh
# GlassGames installer for macOS and Linux (POSIX sh, no sudo).
#
#   curl -fsSL https://glassgames.dev/install.sh | sh                       install, then run ggd setup
#   curl -fsSL https://glassgames.dev/install.sh | sh -s -- --join HOST --repo owner/name
#   sh install.sh [--prefix DIR] [--no-setup] [--pubkey FILE] [ggd setup flags...]
#
# It downloads ggd-<os>-<arch>, SHA256SUMS and SHA256SUMS.sig from the release location, then refuses to install unless:
#   1. the signature of SHA256SUMS verifies (openssl, P-256 / SHA-256) against the public key embedded below;
#   2. the binary's SHA-256 equals its line in SHA256SUMS;
#   3. on macOS, codesign --verify passes (and spctl accepts it).
# `ggd setup` then puts in place what is missing (the GitHub CLI, git's developer tools, Tailscale, Docker Engine on Linux), each one only after a
# yes in the terminal or --yes, and an administrator step only in a terminal where sudo asks for the password (`ggd deps` lists them).
# It installs into PREFIX/bin (default ~/.local/bin), never uses sudo, and ends by running `ggd setup`, passing every
# argument it doesn't use itself (--join, --repo, ...) through.
#
# It downloads from the latest GitHub release of ozx4/glassgames. For tests only, GGD_INSTALL_BASE points it at a
# local http server (127.0.0.1 or localhost only) and then --pubkey FILE (or GGD_INSTALL_PUBKEY) must name the key that signed it; both are announced loudly, and
# neither the key override nor GGD_INSTALL_PUBKEY works against the release location, so a release install can never
# be pointed at another key.
set -eu

# The release download location (https): the latest release's assets.
RELEASE_BASE="https://github.com/ozx4/glassgames/releases/latest/download"

# Drycraf's Apple Developer ID team: the macOS build must carry its signature, notarized.
APPLE_TEAM=VL2TD4J8XF

# The release signing public key: the AWS KMS key alias/glassgames-release (ECC P-256), as PEM. It is the same file as
# packaging/glassgames-release.pub in this repository.
embedded_key() {
  cat <<'KEY'
-----BEGIN PUBLIC KEY-----
MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEvUTsbm4pNMfY5vecZroVGX1IBTHv
UAmtkFt4xHPe+FbCkjarCulCI08wnhBTszfozG3WN4k4abmYqjOSBk0eSw==
-----END PUBLIC KEY-----
KEY
}

die() { printf 'ggd installer: %s\n' "$*" >&2; exit 1; }
say() { printf '%s\n' "$*"; }

prefix="${HOME:-}/.local"
pubkey=""
run_setup=1
n=$#
while [ "$n" -gt 0 ]; do
  a=$1; shift; n=$((n - 1))
  case $a in
    --prefix) [ "$n" -gt 0 ] || die "--prefix needs a folder"; prefix=$1; shift; n=$((n - 1)) ;;
    --prefix=*) prefix=${a#--prefix=} ;;
    --pubkey) [ "$n" -gt 0 ] || die "--pubkey needs a file"; pubkey=$1; shift; n=$((n - 1)) ;;
    --pubkey=*) pubkey=${a#--pubkey=} ;;
    --no-setup) run_setup=0 ;;
    *) set -- "$@" "$a" ;;
  esac
done
[ -n "$prefix" ] && [ "$prefix" != "/.local" ] || die "can't tell where your home folder is: pass --prefix DIR"

command -v openssl >/dev/null 2>&1 || die "openssl is needed to verify the download"
if command -v curl >/dev/null 2>&1; then have=curl; elif command -v wget >/dev/null 2>&1; then have=wget; else die "curl or wget is needed"; fi

# ---- where from, and which key ----
work=$(mktemp -d "${TMPDIR:-/tmp}/ggd-install.XXXXXX") || die "can't make a temporary folder"
trap 'rm -rf "$work"' EXIT HUP INT TERM
test_mode=0
if [ -n "${GGD_INSTALL_BASE:-}" ]; then
  test_mode=1
  base=${GGD_INSTALL_BASE%/}
  # Exactly http://127.0.0.1 or http://localhost, an optional port, then a path or nothing: no "@" (127.0.0.1:1@other is
  # another host), nothing after the name but a port.
  case $base in *@*) die "GGD_INSTALL_BASE is for tests and must be a local address (http://127.0.0.1:PORT)" ;; esac
  # One line only: grep would pass a value if any one of its lines matched.
  [ "$(printf '%s' "$base" | wc -l | tr -d ' ')" = 0 ] || die "GGD_INSTALL_BASE is for tests and must be a local address (http://127.0.0.1:PORT)"
  printf '%s\n' "$base" | grep -Eq '^http://(127\.0\.0\.1|localhost)(:[0-9]{1,5})?(/[A-Za-z0-9._/-]*)?$' ||
    die "GGD_INSTALL_BASE is for tests and must be a local address (http://127.0.0.1:PORT)"
  [ -n "$pubkey" ] || pubkey=${GGD_INSTALL_PUBKEY:-}
  [ -n "$pubkey" ] || die "GGD_INSTALL_BASE needs --pubkey FILE: the key that signed that SHA256SUMS"
  [ -f "$pubkey" ] || die "no such key file: $pubkey"
  keyfile=$pubkey
  say "WARNING: TEST MODE. Installing from $base and trusting the key in $pubkey, not the release location and key." >&2
else
  [ -z "$pubkey" ] && [ -z "${GGD_INSTALL_PUBKEY:-}" ] || die "--pubkey and GGD_INSTALL_PUBKEY are for tests: a release install uses only the key built into this script"
  base=$RELEASE_BASE
  case $base in *TODO*|*.invalid*) die "there is no published release yet (this script's release location is still a placeholder)" ;; esac
  case $base in https://*) ;; *) die "the release location must be https" ;; esac
  keyfile=$work/release.pub
  embedded_key > "$keyfile"
  grep -q 'BEGIN PUBLIC KEY' "$keyfile" || die "this script has no release signing key: nothing can be verified, so nothing is installed"
fi

# ---- which build ----
case $(uname -s) in
  Darwin) os=darwin ;;
  Linux) os=linux ;;
  *) die "this installer is for macOS and Linux (Windows: install.ps1)" ;;
esac
case $(uname -m) in
  arm64|aarch64) arch=arm64 ;;
  x86_64|amd64) arch=x64 ;;
  *) die "no build for the processor $(uname -m)" ;;
esac
name=ggd-$os-$arch

fetch() { # url file
  if [ "$have" = curl ]; then
    if [ "$test_mode" = 1 ]; then curl -fsS --max-redirs 0 -o "$2" "$1"; else curl -fsSL --proto '=https' --proto-redir '=https' --tlsv1.2 -o "$2" "$1"; fi
  else
    if [ "$test_mode" = 1 ]; then wget -q --max-redirect=0 -O "$2" "$1"; else wget -q --https-only -O "$2" "$1"; fi
  fi
}

say "Downloading $name from $base ..."
fetch "$base/SHA256SUMS" "$work/SHA256SUMS" || die "couldn't download SHA256SUMS"
fetch "$base/SHA256SUMS.sig" "$work/SHA256SUMS.sig" || die "couldn't download SHA256SUMS.sig"
fetch "$base/$name" "$work/$name" || die "couldn't download $name"

# ---- verify: the signature, then the checksum, then the platform's own signature ----
openssl dgst -sha256 -verify "$keyfile" -signature "$work/SHA256SUMS.sig" "$work/SHA256SUMS" >/dev/null 2>&1 \
  || die "REFUSED: the signature of SHA256SUMS doesn't verify against the release key. Nothing was installed."
say "ok  SHA256SUMS is signed by the release key"

want=$(awk -v f="$name" '$2 == f || $2 == "*" f { print $1 }' "$work/SHA256SUMS")
[ -n "$want" ] && [ "$(printf '%s\n' "$want" | wc -l | tr -d ' ')" = 1 ] || die "REFUSED: SHA256SUMS has no single line for $name. Nothing was installed."
got=$(openssl dgst -sha256 "$work/$name" | awk '{ print $NF }')
[ "$got" = "$want" ] || die "REFUSED: $name doesn't match its checksum in SHA256SUMS (got $got, signed list says $want). Nothing was installed."
say "ok  $name matches its signed checksum"

chmod 755 "$work/$name"
if [ "$os" = darwin ]; then
  command -v codesign >/dev/null 2>&1 || die "codesign is missing (the Xcode command line tools): can't verify the binary's signature"
  codesign --verify --strict "$work/$name" >/dev/null 2>&1 || die "REFUSED: codesign --verify fails for $name. Nothing was installed."
  say "ok  codesign verifies it"
  # Signed by Drycraf's Apple Developer ID team and notarized by Apple. (spctl --assess can't say: it rejects every
  # command-line tool, notarized or not, as "not an app".)
  if codesign --verify --strict --test-requirement="=anchor apple generic and certificate leaf[subject.OU] = \"$APPLE_TEAM\" and notarized" "$work/$name" >/dev/null 2>&1; then
    say "ok  signed by Drycraf's Developer ID ($APPLE_TEAM) and notarized by Apple"
  elif [ "$test_mode" = 1 ]; then say "note: not signed by Drycraf's Developer ID and notarized (a test build isn't)" >&2
  else die "REFUSED: $name isn't signed by Drycraf's Developer ID ($APPLE_TEAM) and notarized. Nothing was installed."; fi
fi

# ---- a Linux build needs the C++ runtime's libatomic: a minimal image (Debian slim, Ubuntu, Fedora base) doesn't have it ----
# ldd also reports a C library too old ("version `GLIBC_2.34' not found"): that is a different problem with a different fix,
# so a missing library is only a "NAME => not found" line, and the version lines are read on their own.
missing=
oldlibc=
if [ "$os" = linux ] && command -v ldd >/dev/null 2>&1; then
  deps=$(ldd "$work/$name" 2>&1 || true)
  missing=$(printf '%s\n' "$deps" | awk '$2 == "=>" && $3 == "not" && $4 == "found" { print $1 }' | tr '\n' ' ')
  oldlibc=$(printf '%s\n' "$deps" | sed -n "s/.*version \`\(GLIBC_[0-9.]*\)' not found.*/\1/p" | sort -u | tr '\n' ' ')
fi

# ---- install, with no sudo ----
bindir=$prefix/bin
mkdir -p "$bindir" || die "can't make $bindir (pick another with --prefix DIR)"
cp "$work/$name" "$bindir/.ggd.$$" && chmod 755 "$bindir/.ggd.$$" && mv -f "$bindir/.ggd.$$" "$bindir/ggd" || die "couldn't write $bindir/ggd"
say "Installed $bindir/ggd"
case ":${PATH:-}:" in
  *":$bindir:"*) ;;
  *) say "Add it to your PATH: put  export PATH=\"$bindir:\$PATH\"  in your shell's startup file (~/.zshrc or ~/.bashrc), then open a new terminal." ;;
esac

# Installed, but it can't run here: say exactly why and exit non-zero, so a script or a Dockerfile doesn't carry on as if it worked.
if [ -n "$oldlibc" ]; then
  say "ggd is installed but can't run here: this Linux's C library (glibc) is too old; ggd needs ${oldlibc% }. Use a newer release (for example Debian 12, Ubuntu 22.04 or Fedora 38), then run ggd setup." >&2
  exit 1
fi
if [ -n "$missing" ]; then
  say "ggd is installed but can't run yet: this computer lacks the shared library ${missing% }." >&2
  case "$missing" in
    *libatomic*) say "Install it, then run ggd setup:  Debian or Ubuntu: sudo apt-get install libatomic1   Fedora or RHEL: sudo dnf install libatomic   Alpine isn't supported (ggd needs glibc)." >&2 ;;
    *) say "Install the package that provides it, then run ggd setup. Alpine isn't supported (ggd needs glibc)." >&2 ;;
  esac
  exit 1
fi

# ---- setup ----
[ "$run_setup" = 1 ] || { say "Next: ggd setup"; exit 0; }
trap - EXIT HUP INT TERM
rm -rf "$work"
if [ -t 0 ] && [ -t 1 ]; then
  exec "$bindir/ggd" setup "$@"
elif ( : < /dev/tty ) 2>/dev/null; then
  # curl ... | sh: stdin is the script, but the person's terminal is still there.
  exec "$bindir/ggd" setup "$@" < /dev/tty
fi
say "No terminal here, so setup wasn't started. Run it yourself: ggd setup${*:+ $*}"
