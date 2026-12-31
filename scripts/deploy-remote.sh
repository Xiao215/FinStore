#!/usr/bin/env bash
# The Pi half of scripts/deploy-pi.sh (from the Mac) and scripts/autodeploy-pi.sh
# (pi-dash, on the Pi). Not run by hand: either one puts it with the release
# tarball in a temporary directory and starts it as the transient unit
# finstore-deploy, so a dropped SSH connection can't stop it
# half-way, and the unit name means two deploys never run at once.
#
#   deploy-remote.sh <release-id> <dir holding release.tgz>
#
# 1. Unpacks the release to /opt/finstore/releases/<id> and installs its
#    production dependencies there (as nobody: package install scripts never
#    run as root), then makes the tree root-owned and read-only.
# 2. Checks the tailnet exposure (scripts/check-exposure.js) before switching.
# 3. Backs up the database (reason "deploy") and notes its schema version.
# 4. Switches /opt/finstore/current, restarts, and waits up to 90 s for
#    /api/health to name the new release.
# 5. If it doesn't: stops it, puts the deploy backup back if the new code had
#    already migrated the database (the old code can't read a newer schema),
#    and starts the previous release again.
set -euo pipefail
ID="$1"; DIR="$2"

NODE=/opt/finstore/node/bin/node
NPM=/opt/finstore/node/bin/npm
RELEASES=/opt/finstore/releases
REL="$RELEASES/$ID"
DB=/var/lib/finstore/finstore.db
SOCKET=/run/finstore/finstore.sock
export PATH="/opt/finstore/node/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
as_finstore() { (cd / && runuser -u finstore -- env FINSTORE_DB_DIR=/var/lib/finstore FINSTORE_KEYS_FILE=/var/lib/finstore/keys.env "$@"); }
fail() { echo "  $*" >&2; exit 1; }

PREV="$(readlink -f /opt/finstore/current 2>/dev/null || true)"
[[ -n "$PREV" && -d "$PREV" ]] || PREV=""
[[ -e "$REL" ]] && fail "release $ID already exists"

# --- the Pi has to be set up for this release ---
grep -q '^Environment=FINSTORE_SOCKET=' /etc/systemd/system/finstore.service \
  || fail "finstore.service predates the socket — run scripts/pi-setup.sh first"
PUB="$(sed -n 's/^FINSTORE_PUBLIC_URL=//p' /etc/finstore/finstore.env | tail -1)"
[[ -n "$PUB" ]] || fail "FINSTORE_PUBLIC_URL is missing from /etc/finstore/finstore.env"

# --- unpack and install ---
rm -rf "$RELEASES"/*.tmp
mkdir "$REL.tmp"
tar -xzf "$DIR/release.tgz" -C "$REL.tmp" --no-same-owner
rm -f "$DIR/release.tgz"
"$NODE" "$REL.tmp/scripts/check-exposure.js" "$PUB" "$SOCKET" \
  || fail "not deploying until the tailnet exposure above is fixed"
home="$(mktemp -d)"
chown -R nobody "$REL.tmp" "$home"
(cd "$REL.tmp" && runuser -u nobody -- env HOME="$home" PATH="$PATH" \
  "$NPM" ci --omit=dev --no-audit --no-fund --no-update-notifier --loglevel=error)
(cd "$REL.tmp" && runuser -u nobody -- env HOME="$home" "$NODE" -e "require('better-sqlite3')(':memory:').close()")
rm -rf "$home"
chown -R root:root "$REL.tmp" && chmod -R u=rwX,go=rX "$REL.tmp"
mv "$REL.tmp" "$REL"

# --- a copy of the database before the new code opens it ---
schema() {
  as_finstore "$NODE" -e "const D=require(process.argv[1]+'/node_modules/better-sqlite3');const d=new D(process.argv[2],{readonly:true,fileMustExist:true});process.stdout.write(String(d.pragma('user_version',{simple:true})));d.close()" "$REL" "$DB" 2>/dev/null || echo unknown
}
BACKUP=""; SCHEMA_BEFORE=""
if [[ -n "$PREV" && -f "$DB" ]]; then
  BACKUP="$(as_finstore "$NODE" "$REL/scripts/backup.js" production --reason deploy | tail -1)"
  [[ -f "$BACKUP" ]] || fail "the deploy backup didn't happen — not deploying"
  SCHEMA_BEFORE="$(schema)"
  echo "  backed up the database (schema $SCHEMA_BEFORE)"
fi

switch_to() { ln -sfn "$1" /opt/finstore/current.new && mv -T /opt/finstore/current.new /opt/finstore/current; }
healthy() {
  for _ in $(seq 1 90); do
    got="$(curl -fsS --max-time 2 http://127.0.0.1:4700/api/health 2>/dev/null || true)"
    [[ "$got" == *"\"release\":\"$1\""* ]] && return 0
    sleep 1
  done
  return 1
}

switch_to "$REL"
systemctl restart finstore
if healthy "$ID"; then
  echo "  $ID is up"
else
  echo "  $ID did not come up — last log lines:" >&2
  journalctl -u finstore -n 30 --no-pager >&2 || true
  [[ -n "$PREV" ]] || exit 1
  systemctl stop finstore
  if [[ -n "$BACKUP" ]]; then
    now="$(schema)"
    if [[ "$now" != "$SCHEMA_BEFORE" ]]; then
      echo "  the new release changed the database (schema $SCHEMA_BEFORE → $now); restoring the deploy backup" >&2
      as_finstore "$NODE" "$PREV/scripts/restore.js" "$BACKUP" --mode production >&2 \
        || echo "  restore failed — the database may be newer than $(basename "$PREV") understands" >&2
    fi
  fi
  switch_to "$PREV"
  systemctl start finstore
  if healthy "$(cat "$PREV/RELEASE" 2>/dev/null || echo unknown)"; then
    echo "  rolled back to $(basename "$PREV")" >&2
  else
    echo "  the rollback did not come up either — check: journalctl -u finstore" >&2
  fi
  exit 1
fi

# --- still never on Funnel ---
"$NODE" "$REL/scripts/check-exposure.js" "$PUB" "$SOCKET" || fail "the release is up, but see the exposure problem above"

# --- keep the five newest releases besides the running one ---
ls -1dt "$RELEASES"/*/ 2>/dev/null | sed 's#/$##' | { grep -vxF "$REL" || true; } | tail -n +6 | xargs -r rm -rf
