#!/usr/bin/env bash
# Authenticode-sign the Windows binary (dist/ggd-win-x64.exe) with jsign. Dry run unless --apply.
#
#   packaging/sign-windows.sh [--apply [--paid-ok]] [FILE...]
#
# The key stays in the cloud: SSL.com eSigner (GGD_WIN_STORETYPE=ESIGNER, the code-signing certificate Drycraf, Inc.
# signs with), or a key in AWS KMS (AWS) with its certificate chain in a file. Settings: packaging/signing.env.example.
# Secrets are handed to jsign as file:PATH, never on its command line.
#
# eSigner signatures count against the SSL.com plan, so a real ESIGNER run also needs --paid-ok, and only a cut release is
# signed (Drycraf, 2026-12-14): release candidates, betas and test builds ship unsigned. The signing machines' jsign refuses
# an eSigner run that doesn't name its release (ESIGNER_RELEASE), so this script names it from package.json, and stops when
# that version is a pre-release.
set -euo pipefail
cd "$(dirname "$0")/.."
. packaging/lib.sh
need GGD_WIN_STORETYPE GGD_WIN_KEYSTORE
store=${GGD_WIN_STORETYPE:-}
case "$store" in
  ESIGNER)
    # The credential id names the key; it isn't a secret, so only its file must exist. The passwords' files are secrets.
    need GGD_WIN_ALIAS_FILE; [ -z "${GGD_WIN_ALIAS_FILE:-}" ] || [ -f "$GGD_WIN_ALIAS_FILE" ] || { echo "error: GGD_WIN_ALIAS_FILE names no file" >&2; exit 2; }
    need_file GGD_WIN_STOREPASS_FILE GGD_WIN_KEYPASS_FILE
    if [ "$APPLY" = 1 ] && [ "$PAID_OK" != 1 ]; then echo "error: eSigner signatures may cost on the SSL.com plan: add --paid-ok to sign for real" >&2; exit 2; fi
    version=$(node -p 'require("./package.json").version')
    case "$version" in
      *-*)
        if [ "$APPLY" = 1 ]; then echo "error: $version is a pre-release: only a cut release is signed, so it ships unsigned" >&2; exit 2; fi
        echo "[dry run] note: $version is a pre-release, which is never signed" ;;
    esac
    if [ -n "${ESIGNER_RELEASE:-}" ] && [ "${ESIGNER_RELEASE#v}" != "$version" ]; then
      echo "error: ESIGNER_RELEASE=$ESIGNER_RELEASE but package.json is $version" >&2; exit 2
    fi
    export ESIGNER_RELEASE=$version
    ;;
  AWS) need GGD_WIN_CERTFILE; [ -n "${GGD_WIN_ALIAS:-}" ] || need GGD_WIN_ALIAS_FILE ;;
  "") ;;
  *) echo "error: GGD_WIN_STORETYPE must be ESIGNER or AWS" >&2; exit 2 ;;
esac
[ "$APPLY" != 1 ] || command -v jsign >/dev/null || { echo "error: jsign is not installed (brew install jsign)" >&2; exit 2; }
[ "${#FILES[@]}" -gt 0 ] || FILES=(dist/ggd-win-*.exe)

# The key's name: an identifier, not a secret (jsign has no file form for it).
alias_name=${GGD_WIN_ALIAS:-}
[ -n "$alias_name" ] || [ ! -f "${GGD_WIN_ALIAS_FILE:-/nonexistent}" ] || alias_name=$(tr -d '[:space:]' < "$GGD_WIN_ALIAS_FILE")
tsa=${GGD_WIN_TSA:-http://ts.ssl.com}
extra=()
shown_extra=""
case "$store" in
  ESIGNER) extra=(--storepass "file:${GGD_WIN_STOREPASS_FILE:-}" --keypass "file:${GGD_WIN_KEYPASS_FILE:-}"); shown_extra='--storepass file:$GGD_WIN_STOREPASS_FILE --keypass file:$GGD_WIN_KEYPASS_FILE' ;;
  AWS) extra=(--certfile "${GGD_WIN_CERTFILE:-}"); shown_extra='--certfile $GGD_WIN_CERTFILE   (AWS login: GGD_AWS_PROFILE)' ;;
esac
if [ "$store" = AWS ] && [ "$APPLY" = 1 ]; then
  # jsign reads the AWS login from the environment, as the SDK does; it comes from the profile, not a file in the repo.
  aws_login "${GGD_AWS_PROFILE:-${AWS_PROFILE:-}}"
  AWS_REGION=${GGD_WIN_KEYSTORE:-us-east-1}
fi
signer=(jsign)
[ "$store" != AWS ] || signer=(with_aws jsign)

for f in "${FILES[@]}"; do
  [ -f "$f" ] || { echo "no such file: $f (npm run build first)" >&2; exit 2; }
  step "jsign --storetype $store --keystore \$GGD_WIN_KEYSTORE --alias <the key> $shown_extra --alg SHA-256 --tsaurl $tsa --tsmode RFC3161 --name GlassGames --replace $f" \
    "${signer[@]}" --storetype "$store" --keystore "${GGD_WIN_KEYSTORE:-}" --alias "$alias_name" ${extra[@]+"${extra[@]}"} \
      --alg SHA-256 --tsaurl "$tsa" --tsmode RFC3161 --name GlassGames --replace "$f"
  # Read the signature back (osslsigncode, if present): a signature that didn't take shows up here, not on a user's PC.
  if command -v osslsigncode >/dev/null; then step "osslsigncode verify -in $f" osslsigncode verify -in "$f"; fi
done
step "node packaging/build.ts --sums   (the checksums now cover the signed file)" node packaging/build.ts --sums
