import { Router } from '../lib/router.js';
import { pool } from '../db.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { approverCondition } from '../lib/approvals.js';
import { notifyCancel, notifyRequestDecided, notifyRequestEdited } from '../lib/slackNotify.js';
import { createRequest, daysBetweenInclusive } from '../lib/createRequest.js';
import { cancelRequest, decideCancellation, editRequest } from '../lib/changeRequest.js';
import { decideRequest } from '../lib/decide.js';
import { overBalance, overBalanceText } from '../lib/balances.js';

const router = Router();

/** Add a warning to each pending request that goes over its owner's balance. */
async function withWarnings(rows, ownerOf, nameOf) {
  for (const r of rows) {
    if (r.status !== 'pending') continue;
    const over = await overBalance({
      userId: ownerOf(r), leaveTypeId: r.leaveTypeId, startDate: r.startDate, days: r.daysRequested, requestId: r.id,
    });
    r.balanceWarning = overBalanceText(over, nameOf(r));
  }
  return rows;
}

router.get('/mine', requireAuth, async (req, res) => {
  const result = await pool.query(
    `SELECT r.id, r.leave_type_id AS "leaveTypeId", lt.name AS "leaveTypeName",
            r.start_date AS "startDate", r.end_date AS "endDate", r.days_requested AS "daysRequested",
            r.status, r.reason, r.created_at AS "createdAt", r.cancel_requested_at IS NOT NULL AS "cancelRequested",
            r.approved_before->>'start_date' AS "approvedStart", r.approved_before->>'end_date' AS "approvedEnd"
     FROM leave_requests r
     JOIN leave_types lt ON lt.id = r.leave_type_id
     WHERE r.user_id = $1
     ORDER BY r.created_at DESC`,
    [req.user.id]
  );
  res.json(await withWarnings(result.rows, () => req.user.id, () => null));
});

// Would these dates go over the caller's balance? Lets the form warn before sending. `requestId`: the one being changed.
router.get('/balance-warning', requireAuth, async (req, res) => {
  const { leaveTypeId, startDate, endDate, requestId } = req.query;
  const isDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(d));
  const isId = (n) => /^\d{1,9}$/.test(n);
  if (!isId(leaveTypeId) || !isDate(startDate) || !isDate(endDate) || (requestId && !isId(requestId))) {
    return res.status(400).json({ error: 'leaveTypeId, startDate, and endDate are required' });
  }
  if (endDate < startDate) return res.json({ warning: null });
  // An admin changing someone else's request is warned about that person's balance.
  let owner = { id: req.user.id };
  if (requestId && req.user.role === 'admin') {
    const found = await pool.query('SELECT u.id, u.name FROM leave_requests r JOIN users u ON u.id = r.user_id WHERE r.id = $1', [requestId]);
    owner = found.rows[0] || owner;
  }
  const over = await overBalance({
    userId: owner.id,
    leaveTypeId: Number(leaveTypeId),
    startDate,
    days: daysBetweenInclusive(startDate, endDate),
    requestId: requestId ? Number(requestId) : null,
  });
  res.json({ warning: overBalanceText(over, owner.id === req.user.id ? null : owner.name) });
});

router.post('/', requireAuth, async (req, res) => {
  const { leaveTypeId, startDate, endDate, reason } = req.body;
  const result = await createRequest(req.user.id, { leaveTypeId, startDate, endDate, reason });
  if (!result.ok) return res.status(result.code).json({ error: result.error });
  res.status(201).json(result.row);
});

const view = (row) => ({
  id: row.id,
  leaveTypeId: row.leave_type_id,
  startDate: row.start_date,
  endDate: row.end_date,
  daysRequested: row.days_requested,
  status: row.status,
  reason: row.reason,
  createdAt: row.created_at,
});

// Owners change their own requests; admins change anyone's.
router.put('/:id(\\d+)', requireAuth, async (req, res) => {
  const { leaveTypeId, startDate, endDate, reason } = req.body;
  const result = await editRequest(req.params.id, req.user, { leaveTypeId, startDate, endDate, reason });
  if (!result.ok) return res.status(result.code).json({ error: result.error });
  res.json(view(result.row));
  notifyRequestEdited(result.row.id, result.previousStatus, req.user.id);
});

router.put('/:id(\\d+)/cancel', requireAuth, async (req, res) => {
  const result = await cancelRequest(req.params.id, req.user);
  if (!result.ok) return res.status(result.code).json({ error: result.error });
  res.json({ outcome: result.outcome });
  notifyCancel(result.id, result.outcome, req.user.id);
});

router.put('/:id(\\d+)/decide-cancellation', requireAuth, async (req, res) => {
  const result = await decideCancellation(req.params.id, req.user, req.body.accept);
  if (!result.ok) return res.status(result.code).json({ error: result.error });
  res.json({ accepted: result.accepted });
  notifyCancel(result.id, result.accepted ? 'cancelled' : 'refused', req.user.id);
});

const DETAILS = `r.id, r.user_id AS "userId", u.name AS "userName", t.name AS "teamName", r.leave_type_id AS "leaveTypeId",
            lt.name AS "leaveTypeName", r.start_date AS "startDate", r.end_date AS "endDate",
            r.days_requested AS "daysRequested", r.status, r.reason, r.created_at AS "createdAt",
            r.cancel_requested_at IS NOT NULL AS "cancelRequested",
            r.approved_before->>'start_date' AS "approvedStart", r.approved_before->>'end_date' AS "approvedEnd"
     FROM leave_requests r
     JOIN users u ON u.id = r.user_id
     LEFT JOIN teams t ON t.id = u.team_id
     JOIN leave_types lt ON lt.id = r.leave_type_id`;

// Everyone's leave, newest first, for admins to change or cancel.
router.get('/all', requireAuth, requireRole('admin'), async (req, res) => {
  const result = await pool.query(`SELECT ${DETAILS} ORDER BY r.start_date DESC, r.id DESC`);
  res.json(result.rows);
});

// One request, for its owner or an admin.
router.get('/:id(\\d+)', requireAuth, async (req, res) => {
  const result = await pool.query(`SELECT ${DETAILS} WHERE r.id = $1 AND (r.user_id = $2 OR $3)`, [
    req.params.id,
    req.user.id,
    req.user.role === 'admin',
  ]);
  if (!result.rows[0]) return res.status(404).json({ error: 'Request not found' });
  res.json(result.rows[0]);
});

router.get('/calendar', requireAuth, async (req, res) => {
  const { start, end } = req.query;
  if (!start || !end) {
    return res.status(400).json({ error: 'start and end query params are required' });
  }

  // department / location may be repeated query params (multi-select filters); 'all' means no filter.
  const listParam = (value) => [].concat(value || []).map(String).filter((v) => v && v !== 'all');
  const departments = listParam(req.query.department);
  const locations = listParam(req.query.location);

  const params = [start, end];
  let filterClause = '';

  if (req.user.role === 'admin') {
    if (departments.length > 0) {
      params.push(departments);
      filterClause += ` AND u.department = ANY($${params.length}::text[])`;
    }
  } else {
    // Non-admins only ever see their own department.
    params.push(req.user.id);
    filterClause += ` AND u.department IS NOT DISTINCT FROM (SELECT department FROM users WHERE id = $${params.length})`;
  }
  if (locations.length > 0) {
    params.push(locations);
    filterClause += ` AND u.location = ANY($${params.length}::text[])`;
  }

  const result = await pool.query(
    `SELECT r.id, r.user_id AS "userId", u.name AS "userName", u.department, u.location,
            r.leave_type_id AS "leaveTypeId",
            lt.name AS "leaveTypeName", r.start_date AS "startDate", r.end_date AS "endDate", r.status
     FROM leave_requests r
     JOIN users u ON u.id = r.user_id
     JOIN leave_types lt ON lt.id = r.leave_type_id
     WHERE r.status = 'approved' AND r.start_date <= $2 AND r.end_date >= $1 ${filterClause}
     ORDER BY r.start_date, u.name`,
    params
  );
  res.json(result.rows);
});

// Requests, and requests to cancel approved leave, that the caller may decide: everyone's for admins; for others, their direct reports and the
// members of every team they approve for.
router.get('/team', requireAuth, async (req, res) => {
  const params = req.user.role === 'admin' ? [] : [req.user.id];
  const whereClause = `(r.status = 'pending' OR (r.status = 'approved' AND r.cancel_requested_at IS NOT NULL)) AND ${approverCondition(req.user, 1)}`;

  const result = await pool.query(
    `SELECT ${DETAILS}
     WHERE ${whereClause}
     ORDER BY r.created_at ASC`,
    params
  );
  res.json(await withWarnings(result.rows, (r) => r.userId, (r) => r.userName));
});

router.put('/:id(\\d+)/decide', requireAuth, async (req, res) => {
  const result = await decideRequest(req.params.id, req.user, req.body.status);
  if (!result.ok) return res.status(result.code).json({ error: result.error });
  res.json(result.row);
  notifyRequestDecided(result.row.id, result.changeRefused && req.user.id);
});

export default router;
