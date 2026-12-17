import { pool } from '../db.js';

/**
 * Who may decide a leave request: an admin, the requester's direct manager, or an approver of the requester's team.
 * Nobody decides their own request, except an admin (there may be no one else to do it).
 * Returned as a SQL condition on `u` (the requester) and `r` (the request), with the caller's id as the given parameter.
 */
export function approverCondition(user, paramIndex) {
  if (user.role === 'admin') return 'TRUE';
  const me = `$${paramIndex}`;
  return `(r.user_id <> ${me} AND (u.manager_id = ${me}
           OR u.team_id IN (SELECT team_id FROM team_approvers WHERE user_id = ${me})))`;
}

/** Whether this person approves for at least one team. */
export async function isTeamApprover(userId) {
  const result = await pool.query('SELECT 1 FROM team_approvers WHERE user_id = $1 LIMIT 1', [userId]);
  return result.rowCount > 0;
}
