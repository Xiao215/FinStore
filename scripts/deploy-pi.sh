#!/usr/bin/env bash
# Deploy the committed HEAD to the Raspberry Pi, from the Mac:
#
#   scripts/deploy-pi.sh [ssh-host]       (default host: pi)
#
# 1. Refuses a dirty tree: what runs on the Pi is exactly a commit.
# 2. Runs the tests and builds the web bundle here.
# 3. Packs the release (named <commit>-<UTC time>, so redeploying a commit never
#    touches the running copy) and copies it to a temporary directory on the Pi
#    with scripts/deploy-remote.sh.
# 4. Runs deploy-remote.sh there as the transient unit finstore-deploy: it
#    installs, backs up, switches and checks health, and rolls back (database
#    included) if the new release doesn't come up. It keeps going if this SSH
#    connection drops; follow it with: ssh pi journalctl -u finstore-deploy -f
#
# Needs scripts/pi-setup.sh to have run (again, after a change to the unit).
set -euo pipefail

HOST="${1:-${FINSTORE_PI:-pi}}"
cd "$(dirname "$0")/.."
SSH=(ssh -o BatchMode=yes -o ConnectTimeout=15 -o ServerAliveInterval=15 -o ServerAliveCountMax=4)

if [[ -n "$(git status --porcelain)" ]]; then
  echo "Uncommitted changes — commit first, so the Pi runs a known commit." >&2
  exit 1
fi
ID="$(git rev-parse --short=12 HEAD)-$(date -u +%Y%m%d%H%M%S)"
echo "→ deploying $ID to $HOST"

npm test >/dev/null 2>&1 || { echo "Tests fail — not deploying. Run npm test to see why." >&2; exit 1; }
npm run build >/dev/null 2>&1 || { echo "Web build failed — run npm run build to see why." >&2; exit 1; }

# The release: the committed tree plus the built bundle and its own name.
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT
mkdir "$STAGE/tree"
git archive --format=tar HEAD | tar -x -C "$STAGE/tree"
mkdir -p "$STAGE/tree/web/dist" && cp -R web/dist/. "$STAGE/tree/web/dist/"
echo "$ID" > "$STAGE/tree/RELEASE"
# No macOS extended attributes in the archive (GNU tar on the Pi warns about each).
TAR_FLAGS=()
if [[ "$(uname -s)" == "Darwin" ]]; then
  TAR_FLAGS=(--no-xattrs --no-mac-metadata)
fi
COPYFILE_DISABLE=1 tar "${TAR_FLAGS[@]}" -czf "$STAGE/release.tgz" -C "$STAGE/tree" .

REMOTE_DIR="$("${SSH[@]}" "$HOST" 'mktemp -d /tmp/finstore-deploy.XXXXXX')"
scp -q -o BatchMode=yes "$STAGE/release.tgz" scripts/deploy-remote.sh "$HOST:$REMOTE_DIR/"

# The wrapper shows the unit's output as it happens. If the connection drops,
# only the wrapper dies; the unit carries on.
set +e
"${SSH[@]}" "$HOST" "sudo -n bash -s -- '$ID' '$REMOTE_DIR'" <<'WRAP'
ID="$1"; DIR="$2"; LOG="$DIR/deploy.log"
: > "$LOG"
tail -n +1 -f "$LOG" & tailer=$!
systemd-run --unit=finstore-deploy --quiet --wait --collect \
  -p StandardOutput="append:$LOG" -p StandardError="append:$LOG" \
  /bin/bash "$DIR/deploy-remote.sh" "$ID" "$DIR"
rc=$?
sleep 1; kill "$tailer" 2>/dev/null
rm -rf "$DIR"
exit "$rc"
WRAP
rc=$?
set -e

case "$rc" in
  0) echo "✓ deployed $ID" ;;
  255) echo "Lost the connection to $HOST. The deploy carries on there; see: ssh $HOST journalctl -u finstore-deploy" >&2; exit 1 ;;
  *) echo "✗ $ID not deployed (see above). Another deploy running shows as 'Unit finstore-deploy.service already exists'." >&2; exit 1 ;;
esac
