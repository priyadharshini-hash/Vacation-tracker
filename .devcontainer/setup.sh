#!/usr/bin/env bash
# Runs once when a codespace is created: installs packages, writes server/.env, prepares the database.
set -euo pipefail
cd "$(dirname "$0")/.."

echo "==> Installing packages"
npm ci --prefix server
npm ci --prefix client

ENV_FILE="server/.env"
if [ -n "${CODESPACE_NAME:-}" ]; then
  # Codespaces forwards port 5173 as https://<codespace-name>-5173.<domain>
  APP_URL="https://${CODESPACE_NAME}-5173.${GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN:-app.github.dev}"
else
  APP_URL="http://localhost:5173"
fi

if [ ! -f "$ENV_FILE" ]; then
  echo "==> Writing $ENV_FILE"
  JWT_SECRET="$(node -e "console.log(require('crypto').randomBytes(32).toString('hex'))")"
  ADMIN_PASSWORD="$(node -e "console.log(require('crypto').randomBytes(9).toString('base64url'))")"
  cat > "$ENV_FILE" <<EOF
PORT=4000
DATABASE_URL=postgresql://vacation_admin:vacation_pw@localhost:5432/vacation_tracker
JWT_SECRET=${JWT_SECRET}
CLIENT_ORIGIN=${APP_URL}
APP_URL=${APP_URL}
SEED_ADMIN_EMAIL=admin@numrah.com
SEED_ADMIN_PASSWORD=${ADMIN_PASSWORD}
EOF
  # SLACK_CLIENT_ID, SLACK_CLIENT_SECRET and SLACK_TEAM_ID are not written here: when they exist as
  # Codespaces secrets they are already in the environment, and the server reads them from there.
else
  ADMIN_PASSWORD="(unchanged, see server/.env)"
fi

echo "==> Preparing the database"
for attempt in $(seq 1 30); do
  if (cd server && node src/migrate.js); then break; fi
  echo "    database not ready yet (attempt $attempt), waiting..."
  sleep 2
done
(cd server && node src/seed.js)

echo
echo "=============================================================="
echo " Setup finished."
echo " Start the app:   bash .devcontainer/start.sh"
echo " Site address:    ${APP_URL}"
echo " Slack redirect:  ${APP_URL}/api/auth/slack/callback"
echo "                  (add this under Redirect URLs in your Slack app)"
echo " Admin login:     admin@numrah.com  /  ${ADMIN_PASSWORD}"
if [ -z "${SLACK_CLIENT_ID:-}" ] || [ -z "${SLACK_CLIENT_SECRET:-}" ]; then
  echo " Slack login:     OFF (add SLACK_CLIENT_ID and SLACK_CLIENT_SECRET as Codespaces secrets, then rebuild)"
else
  echo " Slack login:     ON"
fi
echo "=============================================================="
