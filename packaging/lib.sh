# Shared by the sign-*.sh scripts (sourced). Dry run unless --apply (or GGD_SIGN_APPLY=1).
#
# Every identity, key and credential comes from an environment variable, or from a settings file outside the repo
# (GGD_SIGNING_ENV, default ~/.config/glassgames/signing.env; see packaging/signing.env.example). The scripts show a
# variable's NAME in the commands they print, never its value, and hand secrets to the tools by reference (a keychain
# profile, a KMS key URI, file:PATH), never on a command line.
# A file's permission bits and owner's uid, as "MODE UID": BSD stat on macOS, GNU stat elsewhere (GNU `stat -f` means
# something else and still prints, so the platform picks, not a fallback).
# -L: a link is judged by what it points to (the link's own mode says nothing about the file that gets read).
mode_uid() { if [ "$(uname)" = Darwin ]; then stat -L -f '%Lp %u' "$1"; else stat -L -c '%a %u' "$1"; fi; }
# private_enough FILE MASK: owned by this user and with none of MASK's bits set; anything unreadable fails closed.
private_enough() {
  local m u
  read -r m u <<< "$(mode_uid "$1" 2>/dev/null)" || return 1
  [[ "$m" =~ ^[0-7]{3,4}$ && "$u" =~ ^[0-9]+$ ]] || return 1
  [ "$u" = "$(id -u)" ] && ! (( 8#$m & $2 ))
}
settings=${GGD_SIGNING_ENV:-$HOME/.config/glassgames/signing.env}
if [ -f "$settings" ]; then
  # Only paths and names belong in it, but it is still the owner's: refuse one others can write to.
  private_enough "$settings" 8#022 || { echo "error: $settings must be yours and writable by you alone" >&2; exit 2; }
  # The file fills in what the environment doesn't set: a GGD_ variable given on the command line wins.
  saved=()
  for v in $(compgen -v | grep '^GGD_'); do saved+=("$v"); eval "saved_$v=\${$v}"; done
  # shellcheck disable=SC1090
  . "$settings"
  for v in ${saved[@]+"${saved[@]}"}; do eval "$v=\$saved_$v"; done
fi
APPLY=${GGD_SIGN_APPLY:-0}
PAID_OK=0
FILES=()
for arg in "$@"; do
  case "$arg" in
    --apply) APPLY=1 ;;
    --dry-run) APPLY=0 ;;
    --paid-ok) PAID_OK=1 ;;
    -h | --help) sed -n '2,/^$/p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    -*) echo "unknown option: $arg" >&2; exit 2 ;;
    *) FILES+=("$arg") ;;
  esac
done

# need NAME...: every variable must be set when applying; a dry run only says which are missing.
need() {
  local missing=0 v
  for v in "$@"; do
    if [ -z "${!v:-}" ]; then
      missing=1
      if [ "$APPLY" = 1 ]; then echo "error: $v is not set" >&2; else echo "[dry run] note: $v is not set (needed with --apply)"; fi
    fi
  done
  if [ "$APPLY" = 1 ] && [ "$missing" = 1 ]; then exit 2; fi
}

# need_file NAME...: the variable names a file only its owner can read (a secret's file).
need_file() {
  local v
  for v in "$@"; do
    [ -n "${!v:-}" ] || { need "$v"; continue; }
    if [ ! -f "${!v}" ]; then
      if [ "$APPLY" = 1 ]; then echo "error: $v names no file" >&2; exit 2; else echo "[dry run] note: $v names no file"; fi
    elif ! private_enough "${!v}" 8#077; then
      echo "error: the file $v names must be yours and readable by you alone (chmod 600 it)" >&2; exit 2
    fi
  done
}

# step "what is shown" command args...: shows the first, runs the rest only when applying.
step() {
  local shown=$1
  shift
  if [ "$APPLY" = 1 ]; then
    echo "+ $shown"
    "$@"
  else
    echo "[dry run] $shown"
  fi
}

# aws_login PROFILE: the profile's short-lived login into plain (not exported) shell variables; a failed login stops
# here (eval of an empty string would carry on). with_aws CMD...: runs one command with that login in its environment.
aws_login() {
  local creds
  creds=$(AWS_PROFILE=$1 aws configure export-credentials --format env-no-export) && [ -n "$creds" ] || { echo "error: no AWS login for $1 (aws sso login)" >&2; exit 2; }
  eval "$creds"
}
with_aws() { AWS_ACCESS_KEY_ID=$AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY=$AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN=${AWS_SESSION_TOKEN:-} AWS_REGION=${AWS_REGION:-us-east-1} "$@"; }

[ "$APPLY" = 1 ] || echo "[dry run] nothing is signed or uploaded; add --apply to do it for real"
