// The "Request leave" form inside Slack, opened by the /timeoff command or the "Request leave" shortcut.
import { pool } from '../db.js';
import { ensureBalances, overBalanceText } from './balances.js';
import { createRequest } from './createRequest.js';
import { appUrl } from './slack.js';
import { emailForSlackUser, slackApi } from './slackNotify.js';

export const FORM_ID = 'leave_request_form';
export const CONFIRM_ID = 'leave_request_confirm'; // shown on top of the form when the days go over the balance

const plain = (text) => ({ type: 'plain_text', text });

function modal(blocks, extra = {}) {
  return { type: 'modal', callback_id: FORM_ID, title: plain('Request leave'), close: plain('Close'), blocks, ...extra };
}

const SENT = ':white_check_mark: Your request was sent for approval. You’ll get a message here when it’s decided.';

const message = (text) => modal([{ type: 'section', text: { type: 'mrkdwn', text } }]);

/** The account of whoever is using Slack, matched by email. */
export async function accountForSlackUser(slackUserId) {
  const email = await emailForSlackUser(slackUserId);
  if (!email) return null;
  return (await pool.query('SELECT id, role FROM users WHERE lower(email) = lower($1)', [email])).rows[0] || null;
}

async function formView(userId) {
  const year = new Date().getFullYear();
  await ensureBalances(userId, year + 1); // also makes sure of this year
  const { rows } = await pool.query(
    `SELECT lt.id, lt.name, lt.is_unlimited, lt.is_default, b.year,
            b.allotted_days + b.carried_over_days - b.used_days AS days_left
     FROM leave_types lt
     JOIN leave_balances b ON b.leave_type_id = lt.id AND b.user_id = $1 AND b.year IN ($2, $3)
     ORDER BY lt.is_default DESC, lt.name, b.year`,
    [userId, year, year + 1]
  );
  const types = [...new Map(rows.map((r) => [r.id, r])).values()];
  if (!types.length) return message('There are no leave types to request yet. Please ask an admin.');

  const balances = [year, year + 1].map((y) => {
    const parts = rows.filter((r) => r.year === y).map((r) => `${r.name}: ${r.is_unlimited ? 'unlimited' : Number(r.days_left)}`);
    return `*Days left in ${y}*  ${parts.join('  |  ')}`;
  });
  const options = types.map((t) => ({ text: plain(t.name.slice(0, 75)), value: String(t.id) }));
  return modal(
    [
      {
        type: 'input',
        block_id: 'type',
        label: plain('Leave type'),
        element: { type: 'static_select', action_id: 'value', options, initial_option: options[0] },
      },
      { type: 'input', block_id: 'start', label: plain('First day'), element: { type: 'datepicker', action_id: 'value' } },
      { type: 'input', block_id: 'end', label: plain('Last day'), element: { type: 'datepicker', action_id: 'value' } },
      {
        type: 'input',
        block_id: 'reason',
        optional: true,
        label: plain('Reason'),
        element: { type: 'plain_text_input', action_id: 'value', multiline: true, max_length: 1000 },
      },
      { type: 'context', elements: [{ type: 'mrkdwn', text: balances.join('\n') }] },
    ],
    // Slack returns this unchanged in the signed submission, so the account need not be looked up again.
    { submit: plain('Send request'), close: plain('Cancel'), private_metadata: String(userId) }
  );
}

/** Open the form. Slack only allows this within 3 seconds, so a placeholder goes up first and is then filled in. */
export async function openLeaveForm(triggerId, slackUserId) {
  const opened = await slackApi('views.open', { trigger_id: triggerId, view: message('Loading...') });
  let view;
  try {
    const account = await accountForSlackUser(slackUserId);
    view = account
      ? await formView(account.id)
      : message(`:warning: Your Slack account isn’t linked to a Numrah Leaves account yet. <${appUrl()}|Sign in with Slack> once, then try again.`);
  } catch (err) {
    console.error('Slack leave form failed:', err);
    view = message(`:warning: Something went wrong. Please try again, or use <${appUrl()}/request|Numrah Leaves>.`);
  }
  await slackApi('views.update', { view_id: opened.view.id, view });
}

/** Handle "Send request". Returns the answer Slack expects: errors beside the fields, or a confirmation. */
export async function submitLeaveForm(view) {
  const values = view.state?.values || {};
  const request = {
    leaveTypeId: Number(values.type?.value?.selected_option?.value),
    startDate: values.start?.value?.selected_date,
    endDate: values.end?.value?.selected_date,
    reason: values.reason?.value?.value?.trim(),
  };
  const userId = Number(view.private_metadata);
  const result = await createRequest(userId, request, { stopIfOver: true });
  if (result.over) return { response_action: 'push', view: confirmView(userId, request, result.over) };
  if (!result.ok) return { response_action: 'errors', errors: { [result.field]: result.error } };
  return { response_action: 'update', view: message(SENT) };
}

function confirmView(userId, request, over) {
  const text = `:warning: *You don’t have enough days left.*\n${overBalanceText(over)}\n\nYou can still send it. Your approver will see this warning too.`;
  return {
    ...modal([{ type: 'section', text: { type: 'mrkdwn', text } }], { submit: plain('Send anyway'), close: plain('Back') }),
    callback_id: CONFIRM_ID,
    private_metadata: JSON.stringify({ userId, ...request }),
  };
}

/** Handle "Send anyway". There are no fields here to show errors beside, so any problem replaces the warning. */
export async function submitOverBalance(view) {
  let text = SENT;
  let sent = false;
  try {
    const { userId, ...request } = JSON.parse(view.private_metadata);
    const result = await createRequest(userId, request);
    sent = result.ok;
    if (!result.ok) text = `:warning: ${result.error}.`;
  } catch (err) {
    console.error('Slack leave form submission failed:', err);
    text = ':warning: Something went wrong. Please try again.';
  }
  // Once sent, closing this also closes the form underneath, so it can't be sent twice by mistake.
  return { response_action: 'update', view: { ...message(text), clear_on_close: sent } };
}
