// Slack direct messages about leave requests, sent by the app's bot (SLACK_BOT_TOKEN, scopes chat:write and
// users:read.email). Everything here is best effort: a Slack problem is logged and never fails the request itself.
import { pool } from '../db.js';
import { overBalance, overBalanceText } from './balances.js';
import { appUrl } from './slack.js';

const slackIds = new Map(); // email -> Slack user id (or null when not found)

function botToken() {
  return process.env.SLACK_BOT_TOKEN || '';
}

function slackBase() {
  return (process.env.SLACK_BASE_URL || 'https://slack.com').replace(/\/$/, '');
}

export async function slackApi(method, params) {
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

/** Send a direct message; returns { channel, ts } of the message, or null when the person isn't on Slack. */
async function dm(email, text, blocks) {
  const id = await slackIdFor(email);
  if (!id) return null;
  const sent = await slackApi('chat.postMessage', { channel: id, text, blocks, unfurl_links: false });
  return { channel: sent.channel, ts: sent.ts };
}

/** The email of a Slack user (used to match whoever clicked a button to their account here). */
export async function emailForSlackUser(slackUserId) {
  // users.info (like other read methods) ignores JSON bodies; its arguments must be form/query parameters.
  const res = await fetch(`${slackBase()}/api/users.info?user=${encodeURIComponent(slackUserId)}`, {
    headers: { Authorization: `Bearer ${botToken()}` },
    signal: AbortSignal.timeout(10000),
  });
  const data = await res.json().catch(() => null);
  if (!data?.ok) throw new Error(`users.info: ${data?.error || res.status}`);
  return data.user?.profile?.email || null;
}

/** Reply to a button click with a message only the clicker sees. */
export async function replyPrivately(responseUrl, text) {
  if (!responseUrl) return;
  await fetch(responseUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ response_type: 'ephemeral', replace_original: false, text }),
    signal: AbortSignal.timeout(10000),
  });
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

/** A line warning that the request goes over the balance, or nothing. `name` is given when writing to an approver. */
async function warningLine(r, name, options) {
  const over = await overBalance({
    userId: r.user_id, leaveTypeId: r.leave_type_id, startDate: r.start_date, days: r.days_requested, requestId: r.id, ...options,
  });
  return over ? `\n:warning: ${clean(overBalanceText(over, name))}` : '';
}

function run(label, fn) {
  if (!botToken()) return;
  fn().catch((err) => console.error(`Slack notification (${label}) failed:`, err.message));
}

/** Ask the request's approvers to decide it (with buttons), and confirm to the employee who it went to. */
async function sendForApproval(r, previousStatus) {
  const approvers = await approversFor(r);
  const reason = r.reason ? `\n>${clean(r.reason)}` : '';
  const was = previousStatus === 'approved' ? ' (it was approved before, so it needs approving again)' : '';
  const warning = await warningLine(r, r.user_name);
  const text = previousStatus
    ? `:pencil2: *${clean(r.user_name)}* changed their request${was}. It is now *${clean(r.leave_type)}*: ${dates(r)}${reason}${warning}`
    : `:palm_tree: *${clean(r.user_name)}* requested *${clean(r.leave_type)}*: ${dates(r)}${reason}${warning}`;
  const blocks = [
    { type: 'section', text: { type: 'mrkdwn', text } },
    {
      type: 'actions',
      block_id: `leave_request_${r.id}`,
      elements: [
        { type: 'button', action_id: 'leave_approve', value: String(r.id), style: 'primary', text: { type: 'plain_text', text: 'Approve' } },
        {
          type: 'button',
          action_id: 'leave_reject',
          value: String(r.id),
          style: 'danger',
          text: { type: 'plain_text', text: 'Reject' },
          confirm: {
            title: { type: 'plain_text', text: 'Reject this request?' },
            text: { type: 'mrkdwn', text: `${clean(r.user_name)} will be told it was rejected.` },
            confirm: { type: 'plain_text', text: 'Reject' },
            deny: { type: 'plain_text', text: 'Cancel' },
          },
        },
        { type: 'button', action_id: 'leave_open', url: `${appUrl()}/team`, text: { type: 'plain_text', text: 'Open in Numrah Leaves' } },
      ],
    },
  ];
  for (const a of approvers) {
    try {
      const sent = await dm(a.email, text, blocks);
      if (sent) {
        await pool.query(
          'INSERT INTO slack_request_messages (request_id, channel, ts) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
          [r.id, sent.channel, sent.ts]
        );
      }
    } catch (err) {
      console.error('Slack notification to approver failed:', err.message);
    }
  }
  const who = approvers.length ? approvers.map((a) => a.name).join(', ') : 'an admin';
  await dm(
    r.user_email,
    `:outbox_tray: Your ${previousStatus ? 'changed ' : ''}*${clean(r.leave_type)}* request for ${dates(r)} was sent to ${clean(who)} for approval.${await warningLine(r)}`
  );
}

/** A new request. */
export function notifyRequestCreated(requestId) {
  run('new request', async () => {
    const r = await loadRequest(requestId);
    if (r) await sendForApproval(r, null);
  });
}

/** An employee changed a request: retire the old approver messages, then ask for approval again. */
export function notifyRequestEdited(requestId, previousStatus) {
  run('changed request', async () => {
    const r = await loadRequest(requestId);
    if (!r) return;
    const old = await pool.query('DELETE FROM slack_request_messages WHERE request_id = $1 RETURNING channel, ts', [r.id]);
    const note = `:pencil2: ${clean(r.user_name)} changed this request. See the updated request in the next message.`;
    for (const m of old.rows) {
      await slackApi('chat.update', {
        channel: m.channel,
        ts: m.ts,
        text: note,
        blocks: [{ type: 'section', text: { type: 'mrkdwn', text: note } }],
      }).catch((err) => console.error('Slack message update failed:', err.message));
    }
    await sendForApproval(r, previousStatus);
  });
}


/** A decision: tell the employee, and replace the buttons in every approver's message with the outcome. */
export function notifyRequestDecided(requestId) {
  run('decision', async () => {
    const r = await loadRequest(requestId);
    if (!r) return;
    const by = r.decider_name ? ` by ${clean(r.decider_name)}` : '';
    // The balance may have changed since the approver was asked, so an approval says where it stands now.
    const over =
      r.status === 'approved' &&
      (await overBalance({
        userId: r.user_id, leaveTypeId: r.leave_type_id, startDate: r.start_date, days: r.days_requested, requestId: r.id, countPending: false,
      }));
    const standing = (whose) =>
      over ? `\n:warning: ${whose} ${clean(over.leaveType)} balance for ${over.year} is now ${over.overBy} ${over.overBy === 1 ? 'day' : 'days'} over.` : '';
    const outcome = r.status === 'approved' ? `:white_check_mark: *Approved*${by}${standing('Their')}` : `:x: *Rejected*${by}`;
    const summary = `*${clean(r.user_name)}* requested *${clean(r.leave_type)}*: ${dates(r)}`;
    const sent = await pool.query('SELECT channel, ts FROM slack_request_messages WHERE request_id = $1', [r.id]);
    for (const m of sent.rows) {
      await slackApi('chat.update', {
        channel: m.channel,
        ts: m.ts,
        text: `${summary}\n${outcome}`,
        blocks: [{ type: 'section', text: { type: 'mrkdwn', text: `${summary}\n${outcome}` } }],
      }).catch((err) => console.error('Slack message update failed:', err.message));
    }
    const text =
      r.status === 'approved'
        ? `:white_check_mark: Your *${clean(r.leave_type)}* request for ${dates(r)} was *approved*${by}.${standing('Your')}`
        : `:x: Your *${clean(r.leave_type)}* request for ${dates(r)} was *rejected*${by}.`;
    await dm(r.user_email, `${text}\n<${appUrl()}/|Open Numrah Leaves>`);
  });
}
