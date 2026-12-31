import { pool } from '../db.js';
import { approverCondition } from './approvals.js';
import { returnDays, useDays, yearNotOpen } from './balances.js';
import { daysBetweenInclusive } from './createRequest.js';

const refuse = (code, error) => ({ ok: false, code, error });

/** Run `work` in a transaction. Anything it returns that is not ok is rolled back. */
async function transaction(work) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query(result.ok ? 'COMMIT' : 'ROLLBACK');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/** The request, locked, if `actor` ({ id, role }) owns it or is an admin. */
async function lockOwn(client, requestId, actor) {
  const { rows } = await client.query(
    `SELECT * FROM leave_requests WHERE id = $1 AND (user_id = $2 OR $3) FOR UPDATE`,
    [requestId, actor.id, actor.role === 'admin']
  );
  return rows[0];
}

/** Put approved leave back as it was before a change that was refused or withdrawn. */
export async function restoreApproved(client, request) {
  const was = request.approved_before;
  const { rows } = await client.query(
    `UPDATE leave_requests
     SET leave_type_id = $2, start_date = $3, end_date = $4, days_requested = $5, reason = $6, decided_by = $7,
         decided_at = $8, status = 'approved', approved_before = NULL, cancel_requested_at = NULL
     WHERE id = $1 RETURNING *`,
    [request.id, was.leave_type_id, was.start_date, was.end_date, was.days_requested, was.reason, was.decided_by, was.decided_at]
  );
  await useDays(rows[0], client);
  return rows[0];
}

/**
 * Change a request. An admin's change to approved leave applies at once. Any other change goes back to 'pending' to be
 * approved again; if the leave had been approved, its days are returned meanwhile and the approved version is kept.
 * Returns { ok: true, row, previousStatus } or { ok: false, code, error }.
 */
export async function editRequest(requestId, actor, { leaveTypeId, startDate, endDate, reason }) {
  if (!leaveTypeId || !startDate || !endDate) return refuse(400, 'leaveTypeId, startDate, and endDate are required');
  if (new Date(endDate) < new Date(startDate)) return refuse(400, 'endDate must be on or after startDate');

  return transaction(async (client) => {
    const old = await lockOwn(client, requestId, actor);
    if (!old) return refuse(404, 'Request not found');
    if (old.status === 'cancelled') return refuse(409, 'This leave was cancelled. Please make a new request');
    const type = await client.query('SELECT 1 FROM leave_types WHERE id = $1', [leaveTypeId]);
    if (type.rows.length === 0) return refuse(400, 'Unknown leave type');

    const wasApproved = old.status === 'approved';
    if (wasApproved) await returnDays(old, client);
    const notOpen = await yearNotOpen(old.user_id, leaveTypeId, startDate, client);
    if (notOpen) return refuse(400, notOpen);

    const staysApproved = wasApproved && actor.role === 'admin';
    let before = old.approved_before;
    if (staysApproved) before = null;
    else if (wasApproved) {
      const { leave_type_id, start_date, end_date, days_requested, reason: why, decided_by, decided_at } = old;
      before = { leave_type_id, start_date, end_date, days_requested, reason: why, decided_by, decided_at };
    }
    const { rows } = await client.query(
      `UPDATE leave_requests
       SET leave_type_id = $1, start_date = $2, end_date = $3, days_requested = $4, reason = $5, status = $6,
           decided_by = $7, decided_at = CASE WHEN $7::int IS NULL THEN NULL ELSE now() END,
           approved_before = $8, cancel_requested_at = NULL
       WHERE id = $9 RETURNING *`,
      [
        leaveTypeId, startDate, endDate, daysBetweenInclusive(startDate, endDate), reason || null,
        staysApproved ? 'approved' : 'pending', staysApproved ? actor.id : null, before && JSON.stringify(before), old.id,
      ]
    );
    if (staysApproved) await useDays(rows[0], client);
    return { ok: true, row: rows[0], previousStatus: old.status };
  });
}

/**
 * Cancel a request. `outcome` says what happened:
 * - 'cancelled': an admin cancelled it, or its owner cancelled one that was never approved;
 * - 'asked': its owner asked for approved leave to be cancelled, which an approver now decides;
 * - 'withdrawn': its owner took back a change to approved leave, which stands as it was.
 */
export async function cancelRequest(requestId, actor) {
  return transaction(async (client) => {
    const old = await lockOwn(client, requestId, actor);
    if (!old) return refuse(404, 'Request not found');
    if (!['pending', 'approved'].includes(old.status)) return refuse(409, `This request is already ${old.status}`);

    if (actor.role !== 'admin') {
      if (old.status === 'approved') {
        if (old.cancel_requested_at) return refuse(409, 'You have already asked for this leave to be cancelled');
        await client.query('UPDATE leave_requests SET cancel_requested_at = now() WHERE id = $1', [old.id]);
        return { ok: true, outcome: 'asked', id: old.id };
      }
      if (old.approved_before) {
        await restoreApproved(client, old);
        return { ok: true, outcome: 'withdrawn', id: old.id };
      }
    }
    await markCancelled(client, old, actor.id);
    return { ok: true, outcome: 'cancelled', id: old.id };
  });
}

async function markCancelled(client, request, actorId) {
  if (request.status === 'approved') await returnDays(request, client);
  await client.query(
    `UPDATE leave_requests SET status = 'cancelled', decided_by = $2, decided_at = now(), cancel_requested_at = NULL,
            approved_before = NULL WHERE id = $1`,
    [request.id, actorId]
  );
}

/** Agree to, or refuse, an employee's request to cancel approved leave. The same people decide as for the leave itself. */
export async function decideCancellation(requestId, decider, accept) {
  if (typeof accept !== 'boolean') return refuse(400, 'accept must be true or false');
  return transaction(async (client) => {
    const { rows } = await client.query(
      `SELECT r.*, (${approverCondition(decider, 2)}) AS "canDecide"
       FROM leave_requests r JOIN users u ON u.id = r.user_id WHERE r.id = $1 FOR UPDATE OF r`,
      decider.role === 'admin' ? [requestId] : [requestId, decider.id]
    );
    const request = rows[0];
    if (!request) return refuse(404, 'Request not found');
    if (!request.canDecide) {
      return refuse(403, 'You can only decide requests for your direct reports or the teams you approve for');
    }
    if (request.status !== 'approved' || !request.cancel_requested_at) {
      return refuse(409, 'This cancellation has already been decided');
    }
    if (accept) await markCancelled(client, request, decider.id);
    else await client.query('UPDATE leave_requests SET cancel_requested_at = NULL WHERE id = $1', [request.id]);
    return { ok: true, id: request.id, accepted: accept };
  });
}
