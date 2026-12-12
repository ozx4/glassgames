#!/usr/bin/env bash
# Sign the Linux binaries and SHA256SUMS with cosign and a key in AWS KMS; sign the container image. Dry run unless --apply.
#
#   packaging/sign-linux.sh [--apply] [--image REPO@sha256:DIGEST] [FILE...]
#
# Settings (packaging/signing.env.example):
#   GGD_COSIGN_KEY      awskms:///alias/NAME: the private key never leaves KMS
#   GGD_AWS_PROFILE     the AWS profile whose login can use that key (aws sso login first)
#   GGD_COSIGN_PUBKEY   optional: the public key file, to verify each signature straight after making it
#
# cosign runs from its own image, pinned by digest, so nothing needs installing; the AWS login reaches it as
# environment variables by name, never on a command line. Each FILE (default dist/ggd-linux-* and dist/SHA256SUMS)
# gets FILE.sigstore.json beside it. packaging/signing-config.json names no transparency log, so nothing about a
# signature is published anywhere but here. The image is signed by digest only (a tag can move), so it has to be in a
# registry first: this script never pushes one.
set -euo pipefail
cd "$(dirname "$0")/.."
COSIGN=ghcr.io/sigstore/cosign/cosign:v3.0.5@sha256:be924970ba7438c22e18067dec5637946d6566eac711f5bedd1584e7137008fb
image=""
args=()
while [ $# -gt 0 ]; do
  case "$1" in
    --image) image=${2:?--image needs REPO@sha256:DIGEST}; shift 2 ;;
    *) args+=("$1"); shift ;;
  esac
done
. packaging/lib.sh "${args[@]+"${args[@]}"}"
need GGD_COSIGN_KEY GGD_AWS_PROFILE
case "${GGD_COSIGN_KEY:-awskms:///}" in awskms:///*) ;; *) echo "error: GGD_COSIGN_KEY must be an awskms:/// key" >&2; exit 2 ;; esac
case "${GGD_COSIGN_KEY:-}" in *YOUR-RELEASE-KEY*) echo "error: GGD_COSIGN_KEY is still the example's placeholder" >&2; exit 2 ;; esac
case "$image" in "" | *@sha256:*) ;; *) echo "error: --image must name a digest (REPO@sha256:...), not a tag" >&2; exit 2 ;; esac
# The binaries, not the .sigstore.json bundles an earlier run left beside them (those would get bundles of their own).
if [ "${#FILES[@]}" = 0 ]; then
  for f in dist/ggd-linux-*; do case $f in *.sigstore.json) ;; *) FILES+=("$f") ;; esac; done
  FILES+=(dist/SHA256SUMS)
fi
# Only files in dist/: that is the folder cosign's container sees, so a file elsewhere would sign dist/'s namesake.
for f in "${FILES[@]}"; do
  [ -f "$f" ] || { echo "no such file: $f (npm run build first)" >&2; exit 2; }
  [ "$(cd "$(dirname "$f")" && pwd -P)" = "$(cd dist && pwd -P)" ] || { echo "error: $f isn't in dist/" >&2; exit 2; }
done

work=""
if [ "$APPLY" = 1 ]; then
  command -v docker >/dev/null || { echo "error: cosign runs in Docker, which isn't here" >&2; exit 2; }
  aws_login "$GGD_AWS_PROFILE"
  AWS_REGION=${GGD_AWS_REGION:-us-east-1}
  work=$(mktemp -d); trap 'rm -rf "$work"' EXIT; chmod 700 "$work"
  cp packaging/signing-config.json "$work/"
  [ -z "${GGD_COSIGN_PUBKEY:-}" ] || cp "$GGD_COSIGN_PUBKEY" "$work/cosign.pub"
  if [ -n "$image" ]; then
    # The registry login goes straight into the file cosign reads; never held in a variable or an argument. Only to
    # GitHub's registry: the login is the gh one.
    registry=${image%%/*}
    [ "$registry" = ghcr.io ] || { echo "error: --image must be in ghcr.io (the registry login is GitHub's)" >&2; exit 2; }
    gh_user=$(gh api user -q .login) && [ -n "$gh_user" ] || { echo "error: gh isn't signed in" >&2; exit 2; }
    gh auth token >/dev/null || { echo "error: gh has no token" >&2; exit 2; }
    mkdir -p "$work/.docker"
    printf '%s:%s' "$gh_user" "$(gh auth token)" | openssl base64 -A |
      { read -r basic; printf '{"auths":{"%s":{"auth":"%s"}}}\n' "$registry" "$basic"; } > "$work/.docker/config.json"
    chmod 600 "$work/.docker/config.json"
  fi
fi
# cosign in its pinned image: dist/ at /d, the settings at /w; the AWS login by NAME (-e NAME reads this shell's).
cosign() {
  with_aws docker run --rm --cap-drop ALL --security-opt no-new-privileges -u "$(id -u):$(id -g)" -e HOME=/w \
    -e AWS_ACCESS_KEY_ID -e AWS_SECRET_ACCESS_KEY -e AWS_SESSION_TOKEN -e AWS_REGION \
    -v "$work:/w" -v "$PWD/dist:/d" -w /d "$COSIGN" "$@"
}

for f in "${FILES[@]}"; do
  b=$(basename "$f")
  step "cosign sign-blob --yes --signing-config packaging/signing-config.json --key \$GGD_COSIGN_KEY --bundle $f.sigstore.json $f" \
    cosign sign-blob --yes --signing-config /w/signing-config.json --key "$GGD_COSIGN_KEY" --bundle "/d/$b.sigstore.json" "/d/$b"
  # SHA256SUMS also gets a plain signature (DER) beside it, taken from its bundle (cosign 3 writes no separate one):
  # what packaging/install.sh checks with openssl alone.
  if [ "$b" = SHA256SUMS ]; then
    step "the signature in $f.sigstore.json, as DER, to $f.sig" \
      node -e 'const fs = require("fs"); const b = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); fs.writeFileSync(process.argv[2], Buffer.from(b.messageSignature.signature, "base64"));' "$f.sigstore.json" "$f.sig"
    if [ -n "${GGD_COSIGN_PUBKEY:-}" ]; then
      step "openssl dgst -sha256 -verify \$GGD_COSIGN_PUBKEY -signature $f.sig $f   (the installer's own check)" \
        openssl dgst -sha256 -verify "$GGD_COSIGN_PUBKEY" -signature "$f.sig" "$f"
    fi
  fi
  if [ -n "${GGD_COSIGN_PUBKEY:-}" ]; then
    step "cosign verify-blob --key \$GGD_COSIGN_PUBKEY --insecure-ignore-tlog=true --bundle $f.sigstore.json $f" \
      cosign verify-blob --key /w/cosign.pub --insecure-ignore-tlog=true --bundle "/d/$b.sigstore.json" "/d/$b"
  fi
done
if [ -n "$image" ]; then
  step "cosign sign --yes --signing-config packaging/signing-config.json --key \$GGD_COSIGN_KEY $image   (registry login from gh)" \
    cosign sign --yes --signing-config /w/signing-config.json --key "$GGD_COSIGN_KEY" "$image"
else
  echo "No --image given: the container image is not signed (push it by digest first, then pass REPO@sha256:DIGEST)."
fi
