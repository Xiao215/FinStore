#!/usr/bin/env bash
# One-time preparation of the Raspberry Pi for FinStore, run from the Mac:
#
#   scripts/pi-setup.sh [ssh-host]        (default host: pi)
#
# Idempotent: re-running changes nothing that is already in place, and never
# touches the database, the keys or an existing /etc/finstore/finstore.env.
#
# What it sets up on the Pi (needs passwordless sudo there):
#   /opt/finstore/node        Node, the exact version in .nvmrc, checksum-verified
#   /opt/finstore/releases/   one directory per deployed commit (root-owned)
#   /var/lib/finstore         database, backups, keys — finstore user, 0700
#   /etc/finstore/finstore.env  non-secret settings (from deploy/finstore.env.example)
#   finstore.service          systemd unit (deploy/finstore.service)
#   tailscale serve           HTTPS 4701 → unix:/run/finstore/finstore.sock, tailnet only;
#                             HTTP 4700 → the same socket (the short address, http://pi:4700)
#   ~/services/finstore/repo  (as the SSH user, only if pi-dash is there) a clone of main,
#                             and a "finstore" entry in ~/services/services.json, so
#                             pi-dash deploys each new commit (scripts/autodeploy-pi.sh)
#
# After a change to the unit or the serve target, deploy (scripts/deploy-pi.sh):
# the site answers again once a release that serves the socket is running.
set -euo pipefail

HOST="${1:-${FINSTORE_PI:-pi}}"
cd "$(dirname "$0")/.."
NODE_VERSION="$(tr -d '[:space:]v' < .nvmrc)"
WEB_PORT=4701
SOCKET=/run/finstore/finstore.sock

[[ "$NODE_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo ".nvmrc must hold an exact Node version (like 26.13.1)" >&2; exit 1; }

echo "→ preparing $HOST (Node $NODE_VERSION)"
# The unit, env template and exposure check travel inside the same SSH session.
UNIT_B64="$(base64 < deploy/finstore.service | tr -d '\n')"
ENV_B64="$(base64 < deploy/finstore.env.example | tr -d '\n')"
CHECK_B64="$(base64 < scripts/check-exposure.js | tr -d '\n')"

ssh -o BatchMode=yes -o ConnectTimeout=15 "$HOST" "sudo -n bash -s -- '$NODE_VERSION' '$UNIT_B64' '$ENV_B64' '$CHECK_B64' '$WEB_PORT' '$SOCKET'" <<'REMOTE'
set -euo pipefail
NODE_VERSION="$1"; UNIT_B64="$2"; ENV_B64="$3"; CHECK_B64="$4"; WEB_PORT="$5"; SOCKET="$6"

# --- service user and directories ---
if ! id finstore >/dev/null 2>&1; then
  useradd --system --home-dir /var/lib/finstore --no-create-home --shell /usr/sbin/nologin finstore
  echo "  created user finstore"
fi
install -d -o root -g root -m 0755 /opt/finstore /opt/finstore/releases
install -d -o finstore -g finstore -m 0700 /var/lib/finstore
install -d -o root -g finstore -m 0750 /etc/finstore

# --- Node, from nodejs.org, verified against the published checksums ---
arch="$(uname -m)"; case "$arch" in aarch64) narch=arm64 ;; x86_64) narch=x64 ;; *) echo "unsupported arch $arch" >&2; exit 1 ;; esac
have="$(/opt/finstore/node/bin/node -v 2>/dev/null || true)"
if [[ "$have" != "v$NODE_VERSION" ]]; then
  tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
  base="https://nodejs.org/dist/v${NODE_VERSION}"
  curl -fsSL "$base/SHASUMS256.txt" -o "$tmp/SHASUMS256.txt"
  name="node-v${NODE_VERSION}-linux-${narch}.tar.xz"
  grep -q " $name\$" "$tmp/SHASUMS256.txt" || { echo "no $name listed for Node ${NODE_VERSION}" >&2; exit 1; }
  curl -fsSL "$base/$name" -o "$tmp/$name"
  (cd "$tmp" && grep " $name\$" SHASUMS256.txt | sha256sum -c -)
  rm -rf /opt/finstore/node.new && mkdir /opt/finstore/node.new
  tar -xJf "$tmp/$name" -C /opt/finstore/node.new --strip-components=1 --no-same-owner
  rm -rf /opt/finstore/node.old
  [[ -d /opt/finstore/node ]] && mv /opt/finstore/node /opt/finstore/node.old
  mv /opt/finstore/node.new /opt/finstore/node
  rm -rf /opt/finstore/node.old
  echo "  installed $(/opt/finstore/node/bin/node -v)"
  if [[ -n "$have" && "${have%%.*}" != "v${NODE_VERSION%%.*}" ]]; then
    echo "  Node's major version changed ($have → v$NODE_VERSION): the running release's native modules were built for the old one. Deploy now (scripts/deploy-pi.sh)." >&2
  fi
else
  echo "  node $have already installed"
fi

# --- settings file: written once, then the person's to edit ---
if [[ ! -f /etc/finstore/finstore.env ]]; then
  echo "$ENV_B64" | base64 -d > /etc/finstore/finstore.env
  # Fill in this machine's tailnet name so the template is nearly right.
  # Fill in this machine's tailnet name and its owner's login, so the template
  # is right for the usual case: the person who owns the Pi uses FinStore.
  ts="$(tailscale status --json 2>/dev/null || true)"
  read_ts() { printf '%s' "$ts" | /opt/finstore/node/bin/node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{try{const j=JSON.parse(s);process.stdout.write(String($1))}catch{}})"; }
  dns="$(read_ts 'j.Self.DNSName.replace(/\.$/,"")')"
  login="$(read_ts 'j.User[j.Self.UserID].LoginName')"
  [[ -n "$dns" ]] && sed -i "s#https://YOUR-PI.YOUR-TAILNET.ts.net#https://${dns}#" /etc/finstore/finstore.env
  [[ -n "$login" && "$login" != *"#"* ]] && sed -i "s#^FINSTORE_ALLOWED_LOGINS=.*#FINSTORE_ALLOWED_LOGINS=${login}#" /etc/finstore/finstore.env
  echo "  wrote /etc/finstore/finstore.env (public URL and allowed login filled from tailscale status; check them)"
fi
chown root:finstore /etc/finstore/finstore.env
chmod 0640 /etc/finstore/finstore.env

# --- systemd unit ---
echo "$UNIT_B64" | base64 -d > /etc/systemd/system/finstore.service.new
if ! cmp -s /etc/systemd/system/finstore.service.new /etc/systemd/system/finstore.service 2>/dev/null; then
  mv /etc/systemd/system/finstore.service.new /etc/systemd/system/finstore.service
  systemctl daemon-reload
  systemctl try-restart finstore.service
  echo "  installed finstore.service"
else
  rm /etc/systemd/system/finstore.service.new
fi
systemctl enable finstore.service >/dev/null 2>&1 || true

# --- tailnet exposure: HTTPS 4701 from the socket, never Funnel ---
check="$(mktemp --suffix=.mjs)"; echo "$CHECK_B64" | base64 -d > "$check"
pub="$(sed -n 's/^FINSTORE_PUBLIC_URL=//p' /etc/finstore/finstore.env | tail -1)"
if ! /opt/finstore/node/bin/node "$check" "$pub" "$SOCKET" >/dev/null 2>&1; then
  current="$(tailscale serve status --json | /opt/finstore/node/bin/node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const w=JSON.parse(s||'{}').Web||{};const k=Object.keys(w).find(k=>k.endsWith(':'+process.argv[1]));process.stdout.write(String(w[k]?.Handlers?.['/']?.Proxy||''))})" "$WEB_PORT")"
  if [[ "$current" != "unix:$SOCKET" ]]; then
    [[ -n "$current" ]] && tailscale serve --https="${WEB_PORT}" off >/dev/null
    tailscale serve --bg --https="${WEB_PORT}" "unix:$SOCKET" >/dev/null
    echo "  tailscale serve: https :${WEB_PORT} → unix:$SOCKET (was ${current:-nothing})"
  fi
fi
if ! /opt/finstore/node/bin/node "$check" "$pub" "$SOCKET"; then
  rm -f "$check"
  echo "FinStore's tailnet exposure isn't right (above). Not finished." >&2
  exit 1
fi
rm -f "$check"

# --- the short address: http://pi:4700/ (tailnet only) ---
# A full name and a port are what HTTPS needs, and they're tedious to type, so
# tailscaled also serves the app itself on plain HTTP 4700, from the same
# socket: http://pi:4700 is FinStore, no redirect. On the tailnet the traffic
# is still encrypted (WireGuard), but the browser calls the page "not secure",
# and OAuth banks (Plaid sends them back to FINSTORE_PUBLIC_URL) only finish
# linking at the https address. The app accepts the short names because
# FINSTORE_EXTRA_URLS lists them; that line is added to the settings file if
# it has none (an existing one is left as the person wrote it). Never on
# Funnel. Tailscale answers on the tailnet address only, so 4700 here doesn't
# touch FinStore's own 127.0.0.1:4700 (health checks for the Pi's own
# programs). Left alone if the port already serves something else; the
# redirect earlier versions put there is replaced.
SHORT_PORT=4700
if [[ "$pub" =~ ^https://([A-Za-z0-9.-]+)(:[0-9]+)?/?$ ]]; then
  full="${BASH_REMATCH[1]}"
  if ! grep -q '^FINSTORE_EXTRA_URLS=' /etc/finstore/finstore.env; then
    printf '\n# Other addresses the app answers at: the short one, plain http on the tailnet.\nFINSTORE_EXTRA_URLS=http://%s:%s,http://%s:%s\n' "${full%%.*}" "$SHORT_PORT" "$full" "$SHORT_PORT" >> /etc/finstore/finstore.env
    systemctl try-restart finstore.service
    echo "  added FINSTORE_EXTRA_URLS to /etc/finstore/finstore.env"
  fi
  serving="$(tailscale serve status --json | /opt/finstore/node/bin/node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const w=JSON.parse(s||'{}').Web||{};const k=Object.keys(w).find(k=>k.endsWith(':'+process.argv[1]));const h=k&&w[k].Handlers?.['/'];process.stdout.write(h?(h.Redirect?'redirect':String(h.Path||h.Proxy||h.Text||'other')):'')})" "$SHORT_PORT")"
  case "$serving" in
    "unix:$SOCKET") ;;
    ""|redirect|/opt/finstore/shortcut)
      [[ -n "$serving" ]] && tailscale serve --http="$SHORT_PORT" off >/dev/null
      tailscale serve --bg --http="$SHORT_PORT" "unix:$SOCKET" >/dev/null
      echo "  tailscale serve: http :$SHORT_PORT → unix:$SOCKET (the short address)"
      ;;
    *) echo "  port $SHORT_PORT already serves $serving; no short address there" ;;
  esac
  rm -rf /opt/finstore/shortcut  # the page the short address once was
fi
echo "  done"
REMOTE

# --- auto-deploy through pi-dash, when the Pi runs it ---
# As the SSH user (who runs pi-dash), not root. A clone of GitHub's main that
# pi-dash fetches, with the same GitHub key the Pi's other checkouts use, and
# a "finstore" entry in pi-dash's ~/services/services.json whose update step
# runs that commit's scripts/autodeploy-pi.sh. Left alone if already there.
REPO_URL="$(git remote get-url origin)"
ssh -o BatchMode=yes -o ConnectTimeout=15 "$HOST" "bash -s -- '$REPO_URL' '$WEB_PORT'" <<'AUTODEPLOY'
set -euo pipefail
REPO_URL="$1"; WEB_PORT="$2"
REG="$HOME/services/services.json"; DIR="$HOME/services/finstore"
if [[ ! -f "$REG" ]]; then
  echo "  no $REG (pi-dash isn't set up): deploys stay manual, with scripts/deploy-pi.sh"
  exit 0
fi
if [[ ! -d "$DIR/repo/.git" ]]; then
  mkdir -p "$DIR"
  git clone -q -b main "$REPO_URL" "$DIR/repo" </dev/null
  # Start at the commit that is running, so pi-dash shows that, and deploys
  # whatever main has beyond it. Nothing running (or not from main): start at
  # main, and the next push is the first deploy pi-dash does.
  running="$(cut -d- -f1 /opt/finstore/current/RELEASE 2>/dev/null || true)"
  if [[ -n "$running" ]] && git -C "$DIR/repo" merge-base --is-ancestor "$running" origin/main 2>/dev/null; then
    git -C "$DIR/repo" reset -q --hard "$running"
  fi
  echo "  cloned $REPO_URL to $DIR/repo, at $(git -C "$DIR/repo" rev-parse --short HEAD)"
fi
dns="$(tailscale status --json 2>/dev/null | python3 -c 'import json,sys; print(json.load(sys.stdin)["Self"]["DNSName"].rstrip("."))' 2>/dev/null || true)"
python3 - "$REG" "${dns:+https://$dns:$WEB_PORT/}" <<'PY'
import json, os, sys, time
reg, url = sys.argv[1], sys.argv[2]
with open(reg) as f:
    data = json.load(f)
services = data.setdefault("services", [])
if any(s.get("name") == "finstore" for s in services):
    print("  pi-dash already lists finstore")
    sys.exit(0)
entry = {
    "name": "finstore",
    "kind": "systemd",
    "description": "FinStore, personal finance (tailnet only). Deploys main from GitHub: tests, build, backup, health check, rollback",
    "dir": "~/services/finstore",
    "repo": "repo",
    "unit": "finstore.service",
    "health": "http://127.0.0.1:4700/api/health",
    # Its log can name banks and accounts: alerts (Discord) carry none of its
    # lines, and pi-dash's assistant asks before reading it.
    "private_logs": True,
    **({"url": url} if url else {}),
    # The commit being deployed brings its own deploy script.
    "update": [
        "git -C repo fetch -q",
        "bash <(git -C repo show '@{u}:scripts/autodeploy-pi.sh') repo",
    ],
}
services.append(entry)
backup = f"{reg}.bak-{time.strftime('%Y%m%d-%H%M%S')}"
with open(reg) as src, open(backup, "w") as dst:
    dst.write(src.read())
tmp = reg + ".tmp"
with open(tmp, "w") as f:
    json.dump(data, f, indent=2, ensure_ascii=False)
    f.write("\n")
os.replace(tmp, reg)
print(f"  added finstore to {reg} (previous copy: {os.path.basename(backup)})")
PY
curl -fsS -X POST -H 'X-Pi-Dash: 1' http://127.0.0.1:9000/api/reload >/dev/null </dev/null \
  && echo "  pi-dash reloaded its services" \
  || echo "  couldn't reach pi-dash to reload; restart it: sudo systemctl restart pi-dash" >&2
AUTODEPLOY
