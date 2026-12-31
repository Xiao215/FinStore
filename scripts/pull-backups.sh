#!/usr/bin/env bash
# Copy FinStore's backups off the Pi onto this Mac. The SD card in the Pi is
# the one part most likely to die; these copies are what survives it.
#
#   scripts/pull-backups.sh [ssh-host] [dest]
#     host default: pi       dest default: ~/FinStoreBackups
#
# - Pulls each copy once. A ledger (.pulled) remembers what came over, so a
#   copy pruned here is not fetched again while the Pi still has it.
# - Checks every new copy opens as a whole SQLite database (quick_check);
#   a bad one goes to damaged/ and is tried again next hour.
# - Also copies the Pi's keys.env: a database restored without the Plaid keys
#   that issued its bank tokens can't sync.
# - Keeps, per kind: 60 nightly (two months), and as many of the others as
#   the Pi does. Never deletes anything on the Pi.
# - Tells the Pi when copies last arrived (backups/.offsite), which Settings
#   shows as "Off-device backup".
#
# Everything here holds bank tokens: the folder is owner-only, and it is only as
# safe as this Mac's disk (use FileVault) and wherever Time Machine puts it.
# Install it to run hourly while the Mac is awake: scripts/install-backup-pull.sh
set -euo pipefail
HOST="${1:-${FINSTORE_PI:-pi}}"
DEST="${2:-$HOME/FinStoreBackups}"
REMOTE=/var/lib/finstore
SSH="ssh -o BatchMode=yes -o ConnectTimeout=20 -o ServerAliveInterval=15 -o ServerAliveCountMax=4"
NAME_RE='^finstore-production-[0-9]{8}-[0-9]{6}-[a-z]+\.db$'

umask 077
mkdir -p "$DEST" "$DEST/damaged"
# One pull at a time (launchd's hourly run and a manual one can overlap); a
# second one exits with lockf's "already locked".
if [[ -z "${FINSTORE_PULL_LOCKED:-}" ]] && command -v lockf >/dev/null; then
  FINSTORE_PULL_LOCKED=1 exec lockf -t 0 "$DEST/.lock" "$BASH" "$0" "$HOST" "$DEST"
fi
chmod 700 "$DEST"
LEDGER="$DEST/.pulled"
touch "$LEDGER"
log() { echo "$(date '+%Y-%m-%d %H:%M') $*"; }

# The backups are owner-only on the Pi (they hold bank tokens), so the remote
# side reads them with sudo; nothing on the Pi needs credentials for the Mac.
# Filter order matters: anything in the ledger is excluded before the include.
rsync -a --ignore-existing --timeout=120 -e "$SSH" \
  --exclude-from="$LEDGER" \
  --include='finstore-production-*.db' --exclude='*' \
  --rsync-path='sudo -n rsync' \
  "$HOST:$REMOTE/backups/" "$DEST/"
rsync -a --timeout=60 -e "$SSH" --rsync-path='sudo -n rsync' "$HOST:$REMOTE/keys.env" "$DEST/keys.env" 2>/dev/null \
  || log "no keys.env on $HOST (not logged in yet?)"
# macOS's openrsync has no --chmod; the copies are owner-only either way.
chmod 600 "$DEST"/finstore-production-*.db "$DEST/keys.env" 2>/dev/null || true

# Anything not yet in the ledger (new arrivals, and copies from before the
# ledger existed): whole databases go in, broken ones aside.
bad=0
while read -r f; do
  [[ -n "$f" ]] || continue
  if grep -qxF "$f" "$LEDGER"; then continue; fi
  if [[ -s "$DEST/$f" ]] \
    && [[ "$(sqlite3 -batch -noheader -list -init /dev/null -readonly "$DEST/$f" 'PRAGMA quick_check;' 2>&1 | head -1)" == "ok" ]] \
    && [[ "$(sqlite3 -batch -noheader -list -init /dev/null -readonly "$DEST/$f" "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='items';" 2>&1 | head -1)" == "1" ]]; then
    echo "$f" >> "$LEDGER"
  else
    mv -f "$DEST/$f" "$DEST/damaged/$f"
    log "DAMAGED: $f failed its integrity check — moved to damaged/"
    bad=1
  fi
done < <(ls -1 "$DEST" | grep -E "$NAME_RE" || true)
# The ledger only has to outlast the Pi's own retention (well under 100 files).
tail -n 1000 "$LEDGER" > "$LEDGER.tmp" && mv "$LEDGER.tmp" "$LEDGER"

# Retention per kind, newest first by the timestamp in the name.
keep_for() { case "$1" in nightly) echo 60 ;; deploy|manual) echo 10 ;; *) echo 5 ;; esac; }
for kind in nightly migrate deploy manual restore; do
  { ls -1 "$DEST" | grep -E "^finstore-production-[0-9]{8}-[0-9]{6}-${kind}\.db$" || true; } \
    | sort -r | tail -n +$(( $(keep_for "$kind") + 1 )) | while read -r f; do rm -f "$DEST/$f"; done
done

# The copy to rebuild from: nightly, deploy or manual. A -restore copy holds
# what a restore replaced (often the bad state), a -migrate one an older schema.
newest="$({ ls -1 "$DEST" | grep -E '^finstore-production-[0-9]{8}-[0-9]{6}-(nightly|deploy|manual)\.db$' || true; } | sort -t- -k3,4 -r | head -1)"
if [[ -n "$newest" && "$bad" == 0 ]]; then
  # Written as the service user, into its own directory, owner-only.
  printf '%s\n' "$newest" | $SSH "$HOST" "sudo -n -u finstore sh -c 'umask 077; cat > $REMOTE/backups/.offsite.tmp && chmod 600 $REMOTE/backups/.offsite.tmp && mv -f $REMOTE/backups/.offsite.tmp $REMOTE/backups/.offsite'" \
    || log "couldn't tell $HOST about this pull"
fi
log "newest copy to rebuild from: ${newest:-none}"
[[ "$bad" == 0 ]]
