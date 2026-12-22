import { pool } from '../db.js';
import { approverCondition } from './approvals.js';
import { ensureBalances } from './balances.js';

/**
 * Approve or reject a pending leave request on behalf of `decider` ({ id, role }).
 * Used by the web app and by the Slack buttons, so both follow exactly the same rules.
 * Returns { ok: true, row } or { ok: false, code, error }.
 */
export async function decideRequest(requestId, decider, status) {
  if (!['approved', 'rejected'].includes(status)) {
    return { ok: false, code: 400, error: "status must be 'approved' or 'rejected'" };
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const reqResult = await client.query(
      `SELECT r.*, lt.is_unlimited AS "isUnlimited", (${approverCondition(decider, 2)}) AS "canDecide"
       FROM leave_requests r
       JOIN users u ON u.id = r.user_id
       JOIN leave_types lt ON lt.id = r.leave_type_id
       WHERE r.id = $1
       FOR UPDATE OF r`,
      decider.role === 'admin' ? [requestId] : [requestId, decider.id]
    );
    const request = reqResult.rows[0];
    const fail = async (code, error) => {
      await client.query('ROLLBACK');
      return { ok: false, code, error };
    };
    if (!request) return fail(404, 'Request not found');
    if (request.status !== 'pending') return fail(409, 'Request has already been decided');
    if (!request.canDecide) {
      return fail(403, 'You can only decide requests for your direct reports or the teams you approve for');
    }

    if (status === 'approved') {
      const year = new Date(request.start_date).getFullYear();
      await ensureBalances(request.user_id, year, client);
      const balanceResult = await client.query(
        `SELECT allotted_days + carried_over_days AS "availableDays", used_days AS "usedDays"
         FROM leave_balances WHERE user_id = $1 AND leave_type_id = $2 AND year = $3
         FOR UPDATE`,
        [request.user_id, request.leave_type_id, year]
      );
      const balance = balanceResult.rows[0] || { availableDays: 0, usedDays: 0 };
      const remaining = Number(balance.availableDays) - Number(balance.usedDays);
      if (!request.isUnlimited && Number(request.days_requested) > remaining) {
        return fail(400, `Cannot approve: only ${remaining} day(s) remaining for this employee`);
      }

      // Upsert so unlimited types still track days taken even without a pre-created balance row.
      await client.query(
        `INSERT INTO leave_balances (user_id, leave_type_id, year, allotted_days, used_days)
         VALUES ($2, $3, $4, 0, $1)
         ON CONFLICT (user_id, leave_type_id, year)
         DO UPDATE SET used_days = leave_balances.used_days + EXCLUDED.used_days`,
        [request.days_requested, request.user_id, request.leave_type_id, year]
      );
    }

    const updated = await client.query(
      `UPDATE leave_requests
       SET status = $1, decided_by = $2, decided_at = now()
       WHERE id = $3
       RETURNING id, user_id AS "userId", leave_type_id AS "leaveTypeId", start_date AS "startDate",
                 end_date AS "endDate", days_requested AS "daysRequested", status, reason,
                 decided_by AS "decidedBy", decided_at AS "decidedAt"`,
      [status, decider.id, requestId]
    );

    await client.query('COMMIT');
    return { ok: true, row: updated.rows[0] };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}
