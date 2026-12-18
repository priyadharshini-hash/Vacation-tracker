// Button clicks in Slack messages (Slack "Interactivity"). Slack signs every call with the app's signing secret
// (SLACK_SIGNING_SECRET); unsigned or stale calls are refused. The clicker is matched to their account by email,
// and the decision follows the same rules as the web app.
import crypto from 'node:crypto';
import express, { Router } from 'express';
import { pool } from '../db.js';
import { decideRequest } from '../lib/decide.js';
import { emailForSlackUser, notifyRequestDecided, replyPrivately } from '../lib/slackNotify.js';

const router = Router();

export function validSlackSignature(secret, timestamp, rawBody, signature) {
  if (!secret || !timestamp || !signature) return false;
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > 60 * 5) return false;
  const expected = `v0=${crypto.createHmac('sha256', secret).update(`v0:${timestamp}:${rawBody}`).digest('hex')}`;
  const a = Buffer.from(expected);
  const b = Buffer.from(String(signature));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

router.post(
  '/actions',
  express.urlencoded({ extended: false, verify: (req, res, buf) => (req.rawBody = buf.toString('utf8')) }),
  async (req, res) => {
    const ok = validSlackSignature(
      process.env.SLACK_SIGNING_SECRET,
      req.get('X-Slack-Request-Timestamp'),
      req.rawBody || '',
      req.get('X-Slack-Signature')
    );
    if (!ok) return res.status(401).send('Invalid signature');

    let payload;
    try {
      payload = JSON.parse(req.body.payload);
    } catch {
      return res.status(400).send('Bad payload');
    }
    // Slack wants an answer within 3 seconds; the work happens after.
    res.status(200).end();

    const action = payload.type === 'block_actions' ? payload.actions?.[0] : null;
    if (!action || !['leave_approve', 'leave_reject'].includes(action.action_id)) return;
    const status = action.action_id === 'leave_approve' ? 'approved' : 'rejected';
    const say = (text) => replyPrivately(payload.response_url, text).catch(() => {});

    try {
      const email = await emailForSlackUser(payload.user?.id);
      const found = email
        ? await pool.query('SELECT id, role FROM users WHERE lower(email) = lower($1)', [email])
        : { rows: [] };
      const decider = found.rows[0];
      if (!decider) return say(':warning: Your Slack account isn’t linked to a Numrah Leaves account.');

      const result = await decideRequest(Number(action.value), decider, status);
      if (!result.ok) return say(`:warning: ${result.error}.`);
      notifyRequestDecided(result.row.id);
    } catch (err) {
      console.error('Slack action failed:', err);
      say(':warning: Something went wrong. Please decide it in Numrah Leaves instead.');
    }
  }
);

export default router;
