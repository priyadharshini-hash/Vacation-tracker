// What people do in Slack: button clicks and the leave form ("Interactivity"), and the /timeoff command. Slack signs every call with the app's signing secret
// (SLACK_SIGNING_SECRET); unsigned or stale calls are refused. The clicker is matched to their account by email,
// and the decision follows the same rules as the web app.
import crypto from 'node:crypto';
import express from 'express';
import { Router } from '../lib/router.js';
import { decideCancellation } from '../lib/changeRequest.js';
import { decideRequest } from '../lib/decide.js';
import { CONFIRM_ID, FORM_ID, accountForSlackUser, openLeaveForm, submitLeaveForm, submitOverBalance } from '../lib/slackForm.js';
import { notifyCancel, notifyRequestDecided, replyPrivately } from '../lib/slackNotify.js';

const router = Router();

// What each button in an approver's message does. Each one decides, then tells everyone.
const decideLeave = (status) => async (id, decider) => {
  const result = await decideRequest(id, decider, status);
  if (result.ok) notifyRequestDecided(id, result.changeRefused && decider.id);
  return result;
};
const decideCancel = (accept) => async (id, decider) => {
  const result = await decideCancellation(id, decider, accept);
  if (result.ok) notifyCancel(id, accept ? 'cancelled' : 'refused', decider.id);
  return result;
};
const DECISIONS = {
  leave_approve: decideLeave('approved'),
  leave_reject: decideLeave('rejected'),
  leave_cancel_accept: decideCancel(true),
  leave_cancel_refuse: decideCancel(false),
};

export function validSlackSignature(secret, timestamp, rawBody, signature) {
  if (!secret || !timestamp || !signature) return false;
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > 60 * 5) return false;
  const expected = `v0=${crypto.createHmac('sha256', secret).update(`v0:${timestamp}:${rawBody}`).digest('hex')}`;
  const a = Buffer.from(expected);
  const b = Buffer.from(String(signature));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Parses the form body and refuses anything Slack did not sign.
const fromSlack = [
  express.urlencoded({ extended: false, verify: (req, res, buf) => (req.rawBody = buf.toString('utf8')) }),
  (req, res, next) => {
    const ok = validSlackSignature(
      process.env.SLACK_SIGNING_SECRET,
      req.get('X-Slack-Request-Timestamp'),
      req.rawBody || '',
      req.get('X-Slack-Signature')
    );
    if (!ok) return res.status(401).send('Invalid signature');
    next();
  },
];

router.post('/commands', fromSlack, (req, res) => {
  res.status(200).end();
  openLeaveForm(req.body.trigger_id, req.body.user_id).catch((err) => {
    console.error('Slack command failed:', err);
    replyPrivately(req.body.response_url, ':warning: The leave form could not be opened. Please try again.').catch(() => {});
  });
});

router.post('/actions', fromSlack, async (req, res) => {
  let payload;
  try {
    payload = JSON.parse(req.body.payload);
  } catch {
    return res.status(400).send('Bad payload');
  }

  // Sending the form is answered with the result, so mistakes show beside the field.
  if (payload.type === 'view_submission' && payload.view?.callback_id === FORM_ID) {
    try {
      return res.json(await submitLeaveForm(payload.view));
    } catch (err) {
      console.error('Slack leave form submission failed:', err);
      return res.json({ response_action: 'errors', errors: { end: 'Something went wrong. Please try again.' } });
    }
  }

  if (payload.type === 'view_submission' && payload.view?.callback_id === CONFIRM_ID) {
    return res.json(await submitOverBalance(payload.view));
  }

  // Slack wants an answer within 3 seconds; the work happens after.
  res.status(200).end();

  if (payload.type === 'shortcut' && payload.callback_id === 'request_leave') {
    openLeaveForm(payload.trigger_id, payload.user?.id).catch((err) => console.error('Slack shortcut failed:', err));
    return;
  }

  const action = payload.type === 'block_actions' ? payload.actions?.[0] : null;
  const decide = DECISIONS[action?.action_id];
  if (!decide) return;
  const say = (text) => replyPrivately(payload.response_url, text).catch(() => {});

  try {
    const decider = await accountForSlackUser(payload.user?.id);
    if (!decider) return say(':warning: Your Slack account isn’t linked to a Numrah Leaves account.');

    const result = await decide(Number(action.value), decider);
    if (!result.ok) return say(`:warning: ${result.error}.`);
  } catch (err) {
    console.error('Slack action failed:', err);
    say(':warning: Something went wrong. Please decide it in Numrah Leaves instead.');
  }
});

export default router;
