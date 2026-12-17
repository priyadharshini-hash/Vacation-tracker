// Slack direct messages about leave requests, sent by the app's bot (SLACK_BOT_TOKEN, scopes chat:write and
// users:read.email). Everything here is best effort: a Slack problem is logged and never fails the request itself.
import { pool } from '../db.js';
import { appUrl } from './slack.js';

const slackIds = new Map(); // email -> Slack user id (or null when not found)

function botToken() {
  return process.env.SLACK_BOT_TOKEN || '';
}

function slackBase() {
  return (process.env.SLACK_BASE_URL || 'https://slack.com').replace(/\/$/, '');
}

async function slackApi(method, params) {
  const res = await fetch(`${slackBase()}/api/${method}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${botToken()}`, 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify(params),
    signal: AbortSignal.timeout(10000),
  });
  const data = await res.json().catch(() => null);
  if (!data || data.ok === false) throw new Error(`${method}: ${data?.error || res.status}`);
  return data;
}

async function slackIdFor(email) {
  const key = String(email || '').toLowerCase();
  if (!key) return null;
  if (slackIds.has(key)) return slackIds.get(key);
  try {
    // users.lookupByEmail only accepts GET-style form params.
    const res = await fetch(`${slackBase()}/api/users.lookupByEmail?email=${encodeURIComponent(key)}`, {
      headers: { Authorization: `Bearer ${botToken()}` },
      signal: AbortSignal.timeout(10000),
    });
    const data = await res.json().catch(() => null);
    const id = data?.ok ? data.user.id : null;
    if (data?.ok || data?.error === 'users_not_found') slackIds.set(key, id);
    return id;
  } catch {
    return null;
  }
}

async function dm(email, text) {
  const id = await slackIdFor(email);
  if (!id) return false;
  await slackApi('chat.postMessage', { channel: id, text, unfurl_links: false });
  return true;
}

function formatDate(d) {
  const [y, m, day] = String(d).slice(0, 10).split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, day)).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
}

function dates(r) {
  const start = formatDate(r.start_date);
  const end = formatDate(r.end_date);
  const days = Number(r.days_requested);
  const span = start === end ? start : `${start} to ${end}`;
  return `${span} (${days} ${days === 1 ? 'day' : 'days'})`;
}

const clean = (s) => String(s || '').replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' })[c]);

async function loadRequest(requestId) {
  const result = await pool.query(
    `SELECT r.*, u.name AS user_name, u.email AS user_email, u.manager_id, u.team_id,
            lt.name AS leave_type, d.name AS decider_name
     FROM leave_requests r
     JOIN users u ON u.id = r.user_id
     JOIN leave_types lt ON lt.id = r.leave_type_id
     LEFT JOIN users d ON d.id = r.decided_by
     WHERE r.id = $1`,
    [requestId]
  );
  return result.rows[0];
}

/** People who should decide this request: the team's approvers and the manager; admins if there is nobody else. */
async function approversFor(r) {
  const result = await pool.query(
    `SELECT DISTINCT u.name, u.email FROM users u
     WHERE u.id <> $1 AND (u.id = $2 OR u.id IN (SELECT user_id FROM team_approvers WHERE team_id = $3))`,
    [r.user_id, r.manager_id, r.team_id]
  );
  if (result.rows.length) return result.rows;
  return (await pool.query(`SELECT name, email FROM users WHERE role = 'admin' AND id <> $1`, [r.user_id])).rows;
}

function run(label, fn) {
  if (!botToken()) return;
  fn().catch((err) => console.error(`Slack notification (${label}) failed:`, err.message));
}

/** A new request: tell its approvers, and confirm to the employee who it went to. */
export function notifyRequestCreated(requestId) {
  run('new request', async () => {
    const r = await loadRequest(requestId);
    if (!r) return;
    const approvers = await approversFor(r);
    const reason = r.reason ? `\n>${clean(r.reason)}` : '';
    const review = `<${appUrl()}/team|Review it in Numrah Leaves>`;
    for (const a of approvers) {
      await dm(a.email, `:palm_tree: *${clean(r.user_name)}* requested *${clean(r.leave_type)}*: ${dates(r)}${reason}\n${review}`).catch((err) =>
        console.error('Slack notification to approver failed:', err.message)
      );
    }
    const who = approvers.length ? approvers.map((a) => a.name).join(', ') : 'an admin';
    await dm(r.user_email, `:outbox_tray: Your *${clean(r.leave_type)}* request for ${dates(r)} was sent to ${clean(who)} for approval.`);
  });
}

/** A decision: tell the employee. */
export function notifyRequestDecided(requestId) {
  run('decision', async () => {
    const r = await loadRequest(requestId);
    if (!r) return;
    const by = r.decider_name ? ` by ${clean(r.decider_name)}` : '';
    const text =
      r.status === 'approved'
        ? `:white_check_mark: Your *${clean(r.leave_type)}* request for ${dates(r)} was *approved*${by}.`
        : `:x: Your *${clean(r.leave_type)}* request for ${dates(r)} was *rejected*${by}.`;
    await dm(r.user_email, `${text}\n<${appUrl()}/|Open Numrah Leaves>`);
  });
}
