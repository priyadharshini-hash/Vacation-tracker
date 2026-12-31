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

/** Where the balance stands after an approval, when it is overdrawn. */
async function standingLine(r, whose) {
  const over = await overBalance({
    userId: r.user_id, leaveTypeId: r.leave_type_id, startDate: r.start_date, days: r.days_requested, requestId: r.id, countPending: false,
  });
  if (!over) return '';
  return `\n:warning: ${whose} ${clean(over.leaveType)} balance for ${over.year} is now ${over.overBy} ${over.overBy === 1 ? 'day' : 'days'} over.`;
}

const section = (text) => ({ type: 'section', text: { type: 'mrkdwn', text } });

/** Replace every approver's message about this request, buttons included, with `text`. */
async function closeApproverMessages(r, text, { forget = false } = {}) {
  const sent = await pool.query(
    forget
      ? 'DELETE FROM slack_request_messages WHERE request_id = $1 RETURNING channel, ts'
      : 'SELECT channel, ts FROM slack_request_messages WHERE request_id = $1',
    [r.id]
  );
  for (const m of sent.rows) {
    await slackApi('chat.update', { channel: m.channel, ts: m.ts, text, blocks: [section(text)] }).catch((err) =>
      console.error('Slack message update failed:', err.message)
    );
  }
}

/** Send a message to everyone who may decide the request, remembering it so it can be updated. Returns their names. */
async function askApprovers(r, text, buttons) {
  const approvers = await approversFor(r);
  const open = { type: 'button', action_id: 'leave_open', url: `${appUrl()}/team`, text: { type: 'plain_text', text: 'Open in Numrah Leaves' } };
  const blocks = [section(text), { type: 'actions', block_id: `leave_request_${r.id}`, elements: [...buttons, open] }];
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
  return approvers.length ? approvers.map((a) => a.name).join(', ') : 'an admin';
}

function button(r, action_id, label, style, confirm) {
  const b = { type: 'button', action_id, value: String(r.id), style, text: { type: 'plain_text', text: label } };
  if (confirm) {
    b.confirm = {
      title: { type: 'plain_text', text: confirm.title },
      text: { type: 'mrkdwn', text: confirm.text },
      confirm: { type: 'plain_text', text: label },
      deny: { type: 'plain_text', text: 'Go back' },
    };
  }
  return b;
}

const manageLink = (r) => `<${appUrl()}/request/${r.id}|Change or cancel it>`;

async function nameOf(userId) {
  return clean((await pool.query('SELECT name FROM users WHERE id = $1', [userId])).rows[0]?.name || 'An admin');
}

/** Ask the request's approvers to decide it (with buttons), and confirm to the employee who it went to. */
async function sendForApproval(r, previousStatus, changedBy) {
  const reason = r.reason ? `\n>${clean(r.reason)}` : '';
  const was = r.approved_before
    ? ` (it was approved before for ${dates(r.approved_before)}, so it needs approving again; if you reject the change, that leave stands)`
    : '';
  const warning = await warningLine(r, r.user_name);
  const whose = changedBy ? `*${changedBy}* changed *${clean(r.user_name)}*’s request` : `*${clean(r.user_name)}* changed their request`;
  const text = previousStatus
    ? `:pencil2: ${whose}${was}. It is now *${clean(r.leave_type)}*: ${dates(r)}${reason}${warning}`
    : `:palm_tree: *${clean(r.user_name)}* requested *${clean(r.leave_type)}*: ${dates(r)}${reason}${warning}`;
  const who = await askApprovers(r, text, [
    button(r, 'leave_approve', 'Approve', 'primary'),
    button(r, 'leave_reject', 'Reject', 'danger', {
      title: 'Reject this request?',
      text: `${clean(r.user_name)} will be told it was rejected.`,
    }),
  ]);
  const lead = changedBy ? `:pencil2: *${changedBy}* changed your request. Your changed` : `:outbox_tray: Your${previousStatus ? ' changed' : ''}`;
  await dm(
    r.user_email,
    `${lead} *${clean(r.leave_type)}* request for ${dates(r)} was sent to ${clean(who)} for approval.${await warningLine(r)}\n${manageLink(r)}`
  );
}

/** A new request. */
export function notifyRequestCreated(requestId) {
  run('new request', async () => {
    const r = await loadRequest(requestId);
    if (r) await sendForApproval(r, null);
  });
}

/** A request was changed: retire the old approver messages, then ask again, unless an admin's change applied at once. */
export function notifyRequestEdited(requestId, previousStatus, editorId) {
  run('changed request', async () => {
    const r = await loadRequest(requestId);
    if (!r) return;
    const byOther = editorId && editorId !== r.user_id ? await nameOf(editorId) : null;
    if (r.status === 'approved') {
      const now = `*${clean(r.leave_type)}*: ${dates(r)}`;
      await closeApproverMessages(
        r,
        `:pencil2: *${await nameOf(editorId)}* changed *${clean(r.user_name)}*’s approved leave. It is now ${now}${await standingLine(r, 'Their')}`
      );
      if (byOther) {
        await dm(r.user_email, `:pencil2: *${byOther}* changed your approved leave. It is now ${now}.${await standingLine(r, 'Your')}\n${manageLink(r)}`);
      }
      return;
    }
    await closeApproverMessages(
      r,
      `:pencil2: ${byOther || clean(r.user_name)} changed this request. See the updated request in the next message.`,
      { forget: true }
    );
    await sendForApproval(r, previousStatus, byOther);
  });
}

/**
 * Something about cancelling. `outcome`: 'asked' (approvers decide, with buttons), 'cancelled', 'refused' (the leave
 * stands), or 'withdrawn' (the employee took back a change, so the approved leave stands).
 */
export function notifyCancel(requestId, outcome, actorId) {
  run('cancellation', async () => {
    const r = await loadRequest(requestId);
    if (!r) return;
    const leave = `*${clean(r.leave_type)}*: ${dates(r)}`;
    const person = `*${clean(r.user_name)}*`;
    if (outcome === 'asked') {
      await closeApproverMessages(r, `:grey_question: ${person} asked to cancel this leave. See the next message.\n${leave}`, { forget: true });
      const who = await askApprovers(r, `:grey_question: ${person} asks to *cancel* their approved leave. ${leave}`, [
        button(r, 'leave_cancel_accept', 'Cancel the leave', 'danger', {
          title: 'Cancel this leave?',
          text: `The days go back to ${clean(r.user_name)}’s balance.`,
        }),
        button(r, 'leave_cancel_refuse', 'Keep the leave', undefined),
      ]);
      await dm(r.user_email, `:outbox_tray: Your request to cancel ${leave} was sent to ${clean(who)}. The leave stands until they agree.`);
      return;
    }
    const actor = await nameOf(actorId);
    const own = actorId === r.user_id;
    if (outcome === 'withdrawn') {
      await closeApproverMessages(r, `:leftwards_arrow_with_hook: ${person} withdrew their change. The approved leave stands. ${leave}`);
    } else if (outcome === 'refused') {
      await closeApproverMessages(r, `:x: *Not cancelled*: ${actor} kept ${person}’s leave. ${leave}`);
      await dm(r.user_email, `:x: Your request to cancel was *refused* by ${actor}. The leave stands. ${leave}`);
    } else {
      await closeApproverMessages(r, `:no_entry_sign: *Cancelled* by ${actor}. ${person}, ${leave}`);
      if (!own) await dm(r.user_email, `:no_entry_sign: Your leave was *cancelled* by ${actor}. ${leave}\n<${appUrl()}/|Open Numrah Leaves>`);
    }
  });
}

/**
 * A decision: tell the employee, and replace the buttons in every approver's message with the outcome.
 * `changeRefusedBy` is who refused a change to approved leave; the leave is then back as it was approved.
 */
export function notifyRequestDecided(requestId, changeRefusedBy) {
  run('decision', async () => {
    const r = await loadRequest(requestId);
    if (!r) return;
    if (changeRefusedBy) {
      const by = await nameOf(changeRefusedBy);
      const stands = `The approved leave stands: *${clean(r.leave_type)}*, ${dates(r)}`;
      await closeApproverMessages(r, `*${clean(r.user_name)}* asked to change their leave.\n:x: *Change rejected* by ${by}. ${stands}`);
      await dm(r.user_email, `:x: Your change was *rejected* by ${by}. ${stands}\n${manageLink(r)}`);
      return;
    }
    const by = r.decider_name ? ` by ${clean(r.decider_name)}` : '';
    // The balance may have changed since the approver was asked, so an approval says where it stands now.
    const approved = r.status === 'approved';
    const outcome = approved ? `:white_check_mark: *Approved*${by}${await standingLine(r, 'Their')}` : `:x: *Rejected*${by}`;
    await closeApproverMessages(r, `*${clean(r.user_name)}* requested *${clean(r.leave_type)}*: ${dates(r)}\n${outcome}`);
    const text = approved
      ? `:white_check_mark: Your *${clean(r.leave_type)}* request for ${dates(r)} was *approved*${by}.${await standingLine(r, 'Your')}\n${manageLink(r)}`
      : `:x: Your *${clean(r.leave_type)}* request for ${dates(r)} was *rejected*${by}.\n<${appUrl()}/|Open Numrah Leaves>`;
    await dm(r.user_email, text);
  });
}
