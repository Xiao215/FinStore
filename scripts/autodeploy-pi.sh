#!/usr/bin/env bash
# Deploy FinStore from the Pi itself: what scripts/deploy-pi.sh does from the
# Mac, for pi-dash's auto-update when main on GitHub moves.
#
#   autodeploy-pi.sh <checkout> [--ref <rev>] [--dry-run]
#
# <checkout> is the clone pi-dash watches (~/services/finstore/repo, on main).
# Runs as the Pi's own user (the one pi-dash runs as), never as root: only the
# hand-over in step 4 uses sudo. pi-dash runs this script as it is in the commit
# being deployed, not the checkout's older copy (see the finstore entry in
# ~/services/services.json), so a change here applies to the deploy of the
# commit that makes it.
#
# 1. Exports <rev> (default: the checkout's upstream, origin/main as last
#    fetched) into a scratch directory beside the checkout: a clean tree, never
#    the checkout's own files.
# 2. Installs every dependency and runs the tests, with a scratch database
#    directory and keys file and no other environment. A failing test: no deploy.
# 3. Builds web/ and packs the release, named <commit>-<UTC time> as
#    deploy-pi.sh names it.
# 4. Hands it to that commit's scripts/deploy-remote.sh, as root, in the
#    transient unit finstore-deploy: the same install, exposure check, database
#    backup, health check and rollback as a deploy from the Mac.
# 5. Only once that worked, fast-forwards the checkout to <rev>, so pi-dash
#    shows the commit that is running and never retries one that failed.
#    (With --ref the checkout is left alone.)
#
# --dry-run stops after step 3: the commit builds and passes, nothing changes.
set -euo pipefail

usage() { echo "usage: autodeploy-pi.sh <checkout> [--ref <rev>] [--dry-run]" >&2; exit 2; }
fail() { echo "✗ $*" >&2; exit 1; }
[[ $# -ge 1 ]] || usage
CHECKOUT="$(cd "$1" && pwd)"; shift
REF=""; DRY=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --ref) [[ $# -ge 2 ]] || usage; REF="$2"; shift 2 ;;
    --dry-run) DRY=1; shift ;;
    *) usage ;;
  esac
done

NODE_BIN=/opt/finstore/node/bin
[[ $EUID -ne 0 ]] || fail "run this as the Pi's user, not root: tests and package installs never run as root"
[[ -x "$NODE_BIN/node" ]] || fail "no Node at $NODE_BIN — run scripts/pi-setup.sh"

# One build at a time (pi-dash's Update button and the auto-update can't
# overlap, but a run by hand could).
exec 9>"$(dirname "$CHECKOUT")/.autodeploy.lock"
flock -n 9 || fail "another FinStore build is running here"
WORK="$(dirname "$CHECKOUT")/build"
rm -rf "$WORK"; mkdir -m 0700 "$WORK"
trap 'rm -rf "$WORK"' EXIT

rev="$REF"; [[ -n "$rev" ]] || rev='@{u}'
SHA="$(git -C "$CHECKOUT" rev-parse --verify --quiet "$rev^{commit}")" || fail "no commit $rev in $CHECKOUT"
ID="$(git -C "$CHECKOUT" rev-parse --short=12 "$SHA")-$(date -u +%Y%m%d%H%M%S)"
echo "→ $ID: $(git -C "$CHECKOUT" log -1 --format=%s "$SHA")"

# Two copies of the commit: one to build and test in, one that becomes the
# release (the committed tree plus the built bundle, as from the Mac).
mkdir "$WORK/build" "$WORK/tree" "$WORK/testdata"
git -C "$CHECKOUT" archive --format=tar "$SHA" | tar -x -C "$WORK/build"
git -C "$CHECKOUT" archive --format=tar "$SHA" | tar -x -C "$WORK/tree"

# Nothing from the caller's environment: no FinStore or Plaid settings, so the
# tests can only see their own scratch files.
E=(env -i HOME="$HOME" PATH="$NODE_BIN:/usr/local/bin:/usr/bin:/bin" LANG=C.UTF-8
   npm_config_update_notifier=false npm_config_fund=false npm_config_audit=false)
quiet() {  # run a step; show its output only if it fails
  local what="$1"; shift
  if ! (cd "$WORK/build" && "$@") >"$WORK/step.log" 2>&1; then
    tail -n 60 "$WORK/step.log" >&2
    fail "$what failed — not deploying"
  fi
}

echo "→ installing dependencies (Node $("$NODE_BIN/node" -v))"
quiet "npm ci" "${E[@]}" npm ci --loglevel=error
quiet "npm ci in web/" "${E[@]}" npm ci --prefix web --loglevel=error

echo "→ testing"
quiet "the tests" "${E[@]}" FINSTORE_DB_DIR="$WORK/testdata" FINSTORE_KEYS_FILE="$WORK/testdata/keys.env" npm test
grep -E '^ℹ (tests|pass|fail) ' "$WORK/step.log" | tr '\n' ' ' | sed 's/ℹ //g; s/ $/\n/' || true

echo "→ building web/"
quiet "the web build" "${E[@]}" npm run build

mkdir -p "$WORK/tree/web/dist" && cp -R "$WORK/build/web/dist/." "$WORK/tree/web/dist/"
echo "$ID" > "$WORK/tree/RELEASE"
tar -czf "$WORK/release.tgz" -C "$WORK/tree" .

if (( DRY )); then
  echo "✓ $ID builds and passes its tests (dry run: nothing deployed)"
  exit 0
fi

# --- the deploy itself: deploy-remote.sh as root, exactly as from the Mac ---
# Its output goes to a file, not a pipe, so the deploy carries on if this
# script is stopped (a pi-dash restart). FinStore's own log lines, which it
# prints when a release doesn't come up, are left out: pi-dash posts the end of
# a failed update to Discord, and that log can name accounts.
echo "→ deploying"
set +e
sudo -n /bin/bash -s -- "$ID" "$WORK/release.tgz" "$WORK/tree/scripts/deploy-remote.sh" <<'ROOT'
set -u
ID="$1"
DIR="$(mktemp -d /tmp/finstore-deploy.XXXXXX)"
install -m 0600 "$2" "$DIR/release.tgz"
install -m 0700 "$3" "$DIR/deploy-remote.sh"
LOG="$DIR/deploy.log"; : > "$LOG"
systemd-run --unit=finstore-deploy --quiet --wait --collect \
  -p StandardOutput="append:$LOG" -p StandardError="append:$LOG" \
  /bin/bash "$DIR/deploy-remote.sh" "$ID" "$DIR"
rc=$?
awk '/last log lines:$/ { print; print "  (left out here: they can name accounts — sudo journalctl -u finstore -n 50)"; skip = 1; next }
     skip && /^  / { skip = 0 }
     !skip' "$LOG"
rm -rf "$DIR"
exit "$rc"
ROOT
rc=$?
set -e
(( rc == 0 )) || fail "$ID not deployed (above). Another deploy running shows as 'Unit finstore-deploy.service already exists'."

if [[ -z "$REF" ]]; then
  git -C "$CHECKOUT" merge --ff-only -q "$SHA" \
    || fail "$ID is running, but $CHECKOUT couldn't fast-forward to it — fix the checkout, or pi-dash will show the wrong commit"
fi
echo "✓ deployed $ID"
