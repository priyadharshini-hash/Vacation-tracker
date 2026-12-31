import { pool } from '../db.js';
import { approverCondition } from './approvals.js';
import { useDays } from './balances.js';
import { restoreApproved } from './changeRequest.js';

/**
 * Approve or reject a pending leave request on behalf of `decider` ({ id, role }).
 * Used by the web app and by the Slack buttons, so both follow exactly the same rules.
 * `changeRefused` is set when this refused a change to approved leave, which then stands as it was.
 * Returns { ok: true, row, changeRefused } or { ok: false, code, error }.
 */
export async function decideRequest(requestId, decider, status) {
  if (!['approved', 'rejected'].includes(status)) {
    return { ok: false, code: 400, error: "status must be 'approved' or 'rejected'" };
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const reqResult = await client.query(
      `SELECT r.*, (${approverCondition(decider, 2)}) AS "canDecide"
       FROM leave_requests r
       JOIN users u ON u.id = r.user_id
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

    // Refusing a change to approved leave leaves that leave as it was.
    if (status === 'rejected' && request.approved_before) {
      const row = await restoreApproved(client, request);
      await client.query('COMMIT');
      return { ok: true, row: { id: row.id, status: row.status }, changeRefused: true };
    }

    // Approving more days than are left is allowed: the approver has been warned, and the balance goes below zero.
    if (status === 'approved') await useDays(request, client);

    const updated = await client.query(
      `UPDATE leave_requests
       SET status = $1, decided_by = $2, decided_at = now(), approved_before = NULL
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
