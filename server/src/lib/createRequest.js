import { pool } from '../db.js';
import { ensureBalances } from './balances.js';
import { notifyRequestCreated } from './slackNotify.js';

export function daysBetweenInclusive(start, end) {
  const ms = new Date(end) - new Date(start);
  return Math.round(ms / (1000 * 60 * 60 * 24)) + 1;
}

/**
 * Submit a leave request for `userId` and tell its approvers.
 * Used by the web app and by the Slack form, so both follow exactly the same rules.
 * Returns { ok: true, row } or { ok: false, code, error, field } (field: the input the error is about).
 */
export async function createRequest(userId, { leaveTypeId, startDate, endDate, reason }) {
  const fail = (error, field) => ({ ok: false, code: 400, error, field });
  if (!leaveTypeId || !startDate || !endDate) return fail('leaveTypeId, startDate, and endDate are required', 'type');
  if (new Date(endDate) < new Date(startDate)) return fail('The end date must be on or after the start date', 'end');

  const daysRequested = daysBetweenInclusive(startDate, endDate);
  const year = new Date(startDate).getFullYear();

  const typeResult = await pool.query('SELECT is_unlimited FROM leave_types WHERE id = $1', [leaveTypeId]);
  if (typeResult.rows.length === 0) return fail('Unknown leave type', 'type');

  // Unlimited leave types (e.g. Sick Leave) have no balance to check.
  if (!typeResult.rows[0].is_unlimited) {
    await ensureBalances(userId, year);
    const balanceResult = await pool.query(
      `SELECT allotted_days + carried_over_days AS "availableDays", used_days AS "usedDays"
       FROM leave_balances WHERE user_id = $1 AND leave_type_id = $2 AND year = $3`,
      [userId, leaveTypeId, year]
    );
    const balance = balanceResult.rows[0] || { availableDays: 0, usedDays: 0 };
    const remaining = Number(balance.availableDays) - Number(balance.usedDays);
    if (daysRequested > remaining) {
      return fail(`Insufficient balance: requested ${daysRequested} day(s), ${remaining} day(s) remaining`, 'end');
    }
  }

  const result = await pool.query(
    `INSERT INTO leave_requests (user_id, leave_type_id, start_date, end_date, days_requested, reason)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING id, leave_type_id AS "leaveTypeId", start_date AS "startDate", end_date AS "endDate",
               days_requested AS "daysRequested", status, reason, created_at AS "createdAt"`,
    [userId, leaveTypeId, startDate, endDate, daysRequested, reason || null]
  );
  notifyRequestCreated(result.rows[0].id);
  return { ok: true, row: result.rows[0] };
}
