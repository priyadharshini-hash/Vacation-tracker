// Import the Slack workspace's members as users ("Sync from Slack").
// Needs a bot token (SLACK_BOT_TOKEN, xoxb-...) with the users:read and users:read.email scopes.
import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { pool } from '../db.js';
import { createDefaultBalances } from './balances.js';

const SIX_HOURS = 6 * 60 * 60 * 1000;

function botToken() {
  return process.env.SLACK_BOT_TOKEN || '';
}

function slackBase() {
  return (process.env.SLACK_BASE_URL || 'https://slack.com').replace(/\/$/, '');
}

export function slackSyncConfigured() {
  return Boolean(botToken());
}

/** Every real, active, full member of the workspace (no bots, guests or deactivated accounts). */
async function listWorkspaceMembers() {
  const members = [];
  let cursor = '';
  do {
    const params = new URLSearchParams({ limit: '200' });
    if (cursor) params.set('cursor', cursor);
    const res = await fetch(`${slackBase()}/api/users.list?${params}`, {
      headers: { Authorization: `Bearer ${botToken()}` },
      signal: AbortSignal.timeout(15000),
    });
    const data = await res.json().catch(() => null);
    if (!data || data.ok === false) throw new Error(`Slack error: ${data?.error || res.status}`);

    const team = process.env.SLACK_TEAM_ID || '';
    for (const m of data.members || []) {
      if (m.deleted || m.is_bot || m.is_app_user || m.id === 'USLACKBOT') continue;
      if (m.is_restricted || m.is_ultra_restricted) continue; // guests
      if (team && m.team_id && m.team_id !== team) continue;
      const email = String(m.profile?.email || '').trim();
      if (!email) continue;
      const name = m.profile?.real_name || m.real_name || m.profile?.display_name || email.split('@')[0];
      members.push({ email, name: String(name).trim() });
    }
    cursor = data.response_metadata?.next_cursor || '';
  } while (cursor);
  return members;
}

/** Add any workspace member who has no account yet, as an employee with default balances. Existing users are left as they are. */
export async function syncSlackMembers() {
  if (!slackSyncConfigured()) {
    const err = new Error('Slack sync is not set up: add SLACK_BOT_TOKEN to the server settings.');
    err.status = 400;
    throw err;
  }
  const members = await listWorkspaceMembers();
  const added = [];
  for (const m of members) {
    const placeholderHash = await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 10);
    const created = await pool.query(
      `INSERT INTO users (name, email, password_hash, role)
       SELECT $1, $2, $3, 'employee'
       WHERE NOT EXISTS (SELECT 1 FROM users WHERE lower(email) = lower($2))
       ON CONFLICT DO NOTHING
       RETURNING id, name, email`,
      [m.name, m.email, placeholderHash]
    );
    if (created.rows[0]) {
      await createDefaultBalances(created.rows[0].id);
      added.push(created.rows[0]);
    }
  }
  return { found: members.length, added: added.length, addedUsers: added };
}

/** Keep the user list in step with Slack: once shortly after start, then every six hours. */
export function startSlackSyncSchedule() {
  if (!slackSyncConfigured()) return;
  const run = () =>
    syncSlackMembers()
      .then((r) => r.added && console.log(`Slack sync: added ${r.added} of ${r.found} members`))
      .catch((err) => console.error('Slack sync failed:', err.message));
  setTimeout(run, 10000).unref();
  setInterval(run, SIX_HOURS).unref();
}
