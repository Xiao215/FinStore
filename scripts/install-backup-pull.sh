#!/usr/bin/env bash
# Run scripts/pull-backups.sh every hour while this Mac is awake (launchd).
#
#   scripts/install-backup-pull.sh            install / update
#   scripts/install-backup-pull.sh --remove   uninstall
#
# The script is copied out of the checkout, so moving or deleting the repo
# doesn't silently stop the backups.
set -euo pipefail
LABEL=com.finstore.pull-backups
SUPPORT="$HOME/Library/Application Support/FinStore"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
LOG="$HOME/Library/Logs/finstore-pull-backups.log"

if [[ "${1:-}" == "--remove" ]]; then
  launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
  rm -f "$PLIST" "$SUPPORT/pull-backups.sh"
  echo "removed"
  exit 0
fi

mkdir -p "$SUPPORT" "$HOME/Library/LaunchAgents" "$HOME/Library/Logs"
install -m 0755 "$(dirname "$0")/pull-backups.sh" "$SUPPORT/pull-backups.sh"
cat > "$PLIST" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>$SUPPORT/pull-backups.sh</string>
  </array>
  <key>StartInterval</key><integer>3600</integer>
  <key>RunAtLoad</key><true/>
  <key>StandardOutPath</key><string>$LOG</string>
  <key>StandardErrorPath</key><string>$LOG</string>
  <key>EnvironmentVariables</key>
  <dict><key>PATH</key><string>/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin</string></dict>
</dict>
</plist>
PLIST
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"
echo "installed: hourly pull to ~/FinStoreBackups (log: $LOG)"
