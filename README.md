# Numrah Leaves Tracker

A team vacation/leave tracker. Employees submit leave requests, managers approve/reject requests
from their direct reports, and admins manage users, leave types, and per-employee allowances.

## Stack

- **Client**: React + Vite, React Router
- **Server**: Node.js + Express, JWT auth
- **Database**: PostgreSQL (via Docker)

## Prerequisites

- [Node.js](https://nodejs.org/en/download) (LTS)
- [Docker Desktop](https://www.docker.com/products/docker-desktop/)

## 1. Start the database

From the project root:

```bash
docker compose up -d
```

This starts Postgres on `localhost:5432` with a persistent volume.

## 2. Set up and run the server

```bash
cd server
copy .env.example .env
npm install
npm run migrate
npm run seed
npm run dev
```

The API runs on `http://localhost:4000`. `npm run seed` creates:

- An admin user: `admin@numrah.com` / `Admin123!` (override via `SEED_ADMIN_EMAIL` / `SEED_ADMIN_PASSWORD` in `.env`)
- Three leave types: Personal Leave (10 days/year, pinned default), Travel Work Leave (10), Sick Leave (unlimited) — days, the unlimited flag and the pinned default are editable under Admin > Leave types

## 3. Set up and run the client

In a separate terminal:

```bash
cd client
npm install
npm run dev
```

The app runs on `http://localhost:5173` and proxies `/api` requests to the server.

## 4. Log in

Open `http://localhost:5173`, log in as the seeded admin, then:

1. Go to **Users** and create a manager, then an employee assigned to that manager.
2. Go to **Leave Types** to adjust default allowances if needed.
3. Log out and log in as the employee to submit a leave request.
4. Log out and log in as the manager to approve/reject it under **Team Requests**.

## 5. Optional: Sign in with Slack

Lets the team log in with their Slack account, like "Sign in with Google". The button only shows up
once Slack is configured.

1. Go to <https://api.slack.com/apps> and choose **Create New App** > **From scratch** (name it e.g.
   "Numrah Leaves Tracker", pick the Numrah workspace).
2. Under **OAuth & Permissions** > **Redirect URLs**, add `<APP_URL>/api/auth/slack/callback` and click
   **Save URLs**. Slack only accepts `https://` addresses (it rejects `http://localhost` with "invalid
   redirect_uri"), so locally use `https://localhost:5173/api/auth/slack/callback` and set
   `APP_URL=https://localhost:5173` (see "Local HTTPS" below). In production use your real `https://` address.
3. Under **OAuth & Permissions** > **User Token Scopes**, add `openid`, `email` and `profile`.
4. Under **Basic Information** > **App Credentials**, copy the Client ID and Client Secret.
5. Put these in `server/.env` (this file is git-ignored; never commit the secret) and restart the server:

   ```
   APP_URL=http://localhost:5173
   SLACK_CLIENT_ID=...
   SLACK_CLIENT_SECRET=...
   SLACK_TEAM_ID=T...   # optional but recommended: your workspace ID
   ```

**Local HTTPS.** If `client/certs/localhost.pfx` exists, the Vite dev server serves the app on
`https://localhost:5173`. Create a throwaway certificate once (PowerShell), then restart the client; the browser
shows a one-time "not private" warning for it (choose Advanced > Proceed to localhost):

```powershell
New-Item -ItemType Directory -Force client\certs | Out-Null
$c = New-SelfSignedCertificate -DnsName localhost -CertStoreLocation Cert:\CurrentUser\My -NotAfter (Get-Date).AddYears(1) -KeyExportPolicy Exportable
Export-PfxCertificate -Cert $c -FilePath client\certs\localhost.pfx -Password (ConvertTo-SecureString 'localhost-dev' -AsPlainText -Force)
Remove-Item "Cert:\CurrentUser\My\$($c.Thumbprint)"
```

`client/certs/` is git-ignored. Without the file the app runs on plain `http://localhost:5173` as before.

How it behaves:

- A person signs in with the Slack email; it is matched (case-insensitive) to an existing user.
- With `SLACK_TEAM_ID` set, only people in that workspace can sign in, and anyone without an account is
  created automatically as an **employee** (with default balances). An admin can change their role later.
- Without `SLACK_TEAM_ID`, only people who already have an account can sign in (nobody is auto-created).
- Email and password login keeps working alongside Slack.

**Sync Slack members into Users (optional).** To list everyone in the workspace without waiting for them to sign in:

1. In the Slack app, under **OAuth & Permissions** > **Bot Token Scopes**, add `users:read`, `users:read.email` and `chat:write`.
2. Click **Install to Workspace** (or **Reinstall**) and approve, then copy the **Bot User OAuth Token** (`xoxb-...`).
3. Set it as `SLACK_BOT_TOKEN` (in `server/.env`, as a Codespaces secret, or in the host's settings) and restart the server.

The server then adds every active full member (no bots, guests or deactivated accounts) as an **employee** with default
balances, shortly after it starts and every six hours. Admins also get a **Sync from Slack** button on the Users page.
People who already have an account are never changed, and nobody is removed.

**Slack notifications.** With the same bot token and the extra bot scope `chat:write` (add it, then **Reinstall**),
the app sends direct messages from "Numrah Leaves":

- a new request goes to its approvers (the team's approvers and the person's manager, or the admins if there is
  nobody else), with a link to Team Requests, and the employee gets a confirmation saying who it went to;
- when a request is approved or rejected, the employee is told and by whom.

People are matched to Slack by email. A Slack problem never blocks a request; it is only logged.

**Changing or cancelling leave.** People change or cancel their own leave from **Profile**, the dashboard or the link in
their Slack messages:

- a change goes to the approvers. If the leave was already approved, its days return to the balance meanwhile, and if the
  change is rejected or withdrawn the approved leave stands as it was;
- leave that isn't approved yet is cancelled at once. For approved leave they *ask* to cancel: approvers get
  **Cancel the leave** / **Keep the leave** in Slack and on Team Requests, and the leave stands until one of them agrees.

Admins change or cancel anyone's leave under **All Leaves**, even after approval. It applies at once and the employee is
told in Slack. Cancelled leave gives its days back.

**Request leave in Slack.** `/timeoff`, or the **Request leave** shortcut, opens a form with the person's days left. It
uses the same bot token, signing secret and rules as the rest. In the Slack app (after the Approve / Reject setup below):

1. **Slash Commands** > **Create New Command**: `/timeoff`, Request URL `https://<your-site>/api/slack/commands`.
   (`/leave` can't be used: Slack has its own.)
2. **Interactivity & Shortcuts** > **Create New Shortcut** > **Global**: name "Request leave", callback ID `request_leave`.
3. **Reinstall** the app, because this adds the `commands` scope.

**Approve / Reject in Slack.** Approvers' messages carry **Approve** and **Reject** buttons. To turn them on:

1. In the Slack app, open **Interactivity & Shortcuts**, switch it on and set the Request URL to
   `https://<your-site>/api/slack/actions`.
2. Copy the **Signing Secret** from **Basic Information** into `SLACK_SIGNING_SECRET` on the server.

The person who clicks is matched to their account by email and must be allowed to decide the request (the same rules
as the website). Once a request is decided, in Slack or on the website, every approver's message is updated to show
the outcome and the buttons disappear.

## 6. Deploy from GitHub (run it without your own computer)

The server can serve the built website itself, so one service hosts everything at one address. Any host
that deploys from a GitHub repository works (Render, Railway, Fly.io, Azure App Service, ...). Deploy the
`main` branch.

**Commands the host needs** (the repo root has a `package.json` for this):

| Step | Command |
|---|---|
| Build | `npm run build` (installs both parts and builds the client into `client/dist`) |
| Start | `npm start` (runs migrations, creates the first admin if missing, then starts the server) |
| Health check path | `/api/health` |
| Node version | 20 or newer |

**Resources:** one web service plus one PostgreSQL database.

**Environment variables** (enter them in the host's dashboard; never commit them):

| Variable | Value |
|---|---|
| `NODE_ENV` | `production` |
| `DATABASE_URL` | the hosted database's connection string |
| `DATABASE_SSL` | `true` (if the database requires an encrypted connection) |
| `JWT_SECRET` | a new long random value |
| `APP_URL` and `CLIENT_ORIGIN` | the public `https://` address of the site |
| `SEED_ADMIN_EMAIL` and `SEED_ADMIN_PASSWORD` | the first admin; use a strong password. With `NODE_ENV=production` the default password is refused and no admin is created |
| `SLACK_CLIENT_ID`, `SLACK_CLIENT_SECRET`, `SLACK_TEAM_ID`, `SLACK_BOT_TOKEN` | see section 5 (`SLACK_BOT_TOKEN` is optional) |

After the first deploy:

1. In your Slack app (**OAuth & Permissions > Redirect URLs**) add `<APP_URL>/api/auth/slack/callback` and click **Save URLs**.
2. Open the site and sign in with Slack, or with the seeded admin at `<APP_URL>/login?email=1`.
3. Under **Users**, give the right people the manager or admin role, and set each person's manager.
4. Delete any test accounts and change the seeded admin password if it was ever shared.

Every merge into `main` redeploys automatically on most hosts. New database migrations run on start.

## 7. Try it in GitHub Codespaces (no own computer needed)

A codespace is a temporary cloud computer that GitHub builds from this repository (Node plus a PostgreSQL
database, configured in `.devcontainer/`). It is good for trying the app, including Sign in with Slack. It sleeps
when idle and has a monthly free allowance, so use a hosting service (section 6) for the real team rollout.

1. **Add the Slack secrets first** (so Slack login is ON when the codespace is created). On GitHub open
   **Settings > Codespaces > Secrets** (your account settings, not the repo's), add `SLACK_CLIENT_ID`,
   `SLACK_CLIENT_SECRET` and `SLACK_TEAM_ID`, and give each access to this repository.
2. On the repository page click **Code > Codespaces > Create codespace on main** and wait until the terminal
   shows "Setup finished". It prints the site address, the Slack redirect address and a random admin password.
3. **Register the redirect address in Slack:** in your Slack app (**OAuth & Permissions > Redirect URLs**) add the
   `.../api/auth/slack/callback` address printed in the terminal and click **Save URLs**. A codespace's address is
   fixed for the life of that codespace, but a new codespace gets a new address.
4. **The app starts by itself** every time the codespace starts (its output goes to `/tmp/leaves-app.log`). To run it
   by hand instead, stop it and use `bash .devcontainer/start.sh`.
5. Open the **Ports** tab, find port **5173 (Leaves Tracker)** and open its address in the browser (sign in to
   GitHub if asked), then click **Sign in with Slack**. Admin email login is at `<address>/login?email=1`.

Ports are private by default (only you, signed in to GitHub, can open them). Setting port 5173 to **Public**
exposes the app to anyone with the link; Slack sign-in still only admits your workspace, but do not leave it public
longer than needed. Stop the codespace when you are done (**Codespaces > Stop**) to save your free hours.

## Teams and approvers

Admins manage teams under **Teams**: give each team a name, one or more **approvers**, and its **members**. A person
belongs to at most one team (adding them to a team moves them out of their previous one); anyone can be an approver,
whatever their role.

A leave request can be approved or rejected by an admin, by the requester's manager, or by any approver of the
requester's team. Nobody but an admin decides their own request. Approvers see **Team Requests** in the sidebar even if
their role is employee. A person's team can also be set from the pen on the Users page.

## Notes on the leave balance model

- Each employee has one balance row per (leave type, year), with an `allotted_days` and `used_days` count.
- **Unlimited** leave types (Sick Leave by default) skip the balance check; days taken are still counted.
- A request may go **over the balance**. The employee is warned before sending it, and approvers see the warning in Slack
  and on Team Requests (requests already waiting count as used). If approved, the balance goes below zero and the extra
  days come off next year, unless an admin forgives them.
- `used_days` is only incremented when a request is **approved**.
- Rejected requests never affect the balance.
- Day counts are calendar-day inclusive (start date through end date); weekends are not excluded.

## Tests and monitoring

- `npm test --prefix server` runs every test against a throwaway database and a stand-in for Slack; nothing real is
  touched. GitHub runs the same tests, and the production build, on every push (**Actions** > **Checks**).
- `/api/health` says whether the server is running; the host uses it to decide on restarts.
- `/api/ready` says whether the whole site works, database included. Point an uptime monitor at this one.

## Project structure

```
server/   Express API, Postgres access, migrations, seed script
client/   React app (Vite)
docker-compose.yml   Local Postgres instance
```

## Live hosting on Render

`render.yaml` sets up the whole site on [Render](https://render.com): one always-on web service and a Postgres
database, deployed from the branch the Blueprint is connected to (normally `main`) on every push.

1. In Render choose **New > Blueprint**, connect this GitHub repository and apply it.
2. Fill in the values it asks for: `SEED_ADMIN_EMAIL` / `SEED_ADMIN_NAME` (the first admin, who signs in with Slack),
   `SLACK_CLIENT_ID`, `SLACK_TEAM_ID`, `SLACK_CLIENT_SECRET`, `SLACK_BOT_TOKEN`.
3. In the Slack app, add `https://<your-service>.onrender.com/api/auth/slack/callback` as a redirect URL.

The public address is picked up automatically (`RENDER_EXTERNAL_URL`); set `APP_URL` only for a custom domain.
