#!/bin/bash
# One-command FinStore setup: ./setup.sh
set -e
cd "$(dirname "$0")"

if ! command -v node >/dev/null 2>&1; then
  echo "FinStore needs Node.js (v22+). Install it from https://nodejs.org and re-run ./setup.sh"
  exit 1
fi

echo "Installing dependencies…"
npm install --no-fund --no-audit
npm install --prefix web --no-fund --no-audit

echo
echo "Starting FinStore — open https://localhost:4701 in your browser."
echo "(First visit shows a certificate warning for the locally-generated cert: Advanced → Proceed.)"
echo "The app opens with a setup wizard that walks you through free Plaid keys."
echo
npm run dev
