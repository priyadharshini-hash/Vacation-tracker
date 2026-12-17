#!/usr/bin/env bash
# Starts the API (port 4000) and the website (port 5173) inside a codespace. Press Ctrl+C to stop both.
set -euo pipefail
cd "$(dirname "$0")/.."
trap 'kill 0' EXIT
(cd server && npm run dev) &
cd client
exec npm run dev
