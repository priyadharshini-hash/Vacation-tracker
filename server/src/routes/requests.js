import { Router } from 'express';
import { pool } from '../db.js';
import { requireAuth } from '../middleware/auth.js';
import { approverCondition } from '../lib/approvals.js';
import { notifyRequestDecided, notifyRequestEdited } from '../lib/slackNotify.js';
import { createRequest, daysBetweenInclusive } from '../lib/createRequest.js';
import { decideRequest } from '../lib/decide.js';
import { overBalance, overBalanceText, yearNotOpen } from '../lib/balances.js';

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
            r.status, r.reason, r.created_at AS "createdAt"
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
  const over = await overBalance({
    userId: req.user.id,
    leaveTypeId: Number(leaveTypeId),
    startDate,
    days: daysBetweenInclusive(startDate, endDate),
    requestId: requestId ? Number(requestId) : null,
  });
  res.json({ warning: overBalanceText(over) });
});

router.post('/', requireAuth, async (req, res) => {
  const { leaveTypeId, startDate, endDate, reason } = req.body;
  const result = await createRequest(req.user.id, { leaveTypeId, startDate, endDate, reason });
  if (!result.ok) return res.status(result.code).json({ error: result.error });
  res.status(201).json(result.row);
});

// An employee changes their own request (any status). It goes back to 'pending' so it is approved again; if it had
// been approved, its days are first given back to the balance.
router.put('/:id', requireAuth, async (req, res) => {
  const { leaveTypeId, startDate, endDate, reason } = req.body;
  if (!leaveTypeId || !startDate || !endDate) {
    return res.status(400).json({ error: 'leaveTypeId, startDate, and endDate are required' });
  }
  if (new Date(endDate) < new Date(startDate)) {
    return res.status(400).json({ error: 'endDate must be on or after startDate' });
  }
  const daysRequested = daysBetweenInclusive(startDate, endDate);

  const client = await pool.connect();
  let previousStatus;
  let row;
  try {
    await client.query('BEGIN');
    const found = await client.query('SELECT * FROM leave_requests WHERE id = $1 AND user_id = $2 FOR UPDATE', [
      req.params.id,
      req.user.id,
    ]);
    const old = found.rows[0];
    if (!old) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Request not found' });
    }
    previousStatus = old.status;

    const typeResult = await client.query('SELECT 1 FROM leave_types WHERE id = $1', [leaveTypeId]);
    if (typeResult.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Unknown leave type' });
    }

    if (old.status === 'approved') {
      await client.query(
        `UPDATE leave_balances SET used_days = GREATEST(used_days - $1, 0)
         WHERE user_id = $2 AND leave_type_id = $3 AND year = $4`,
        [old.days_requested, old.user_id, old.leave_type_id, new Date(old.start_date).getFullYear()]
      );
    }

    const notOpen = await yearNotOpen(req.user.id, leaveTypeId, startDate, client);
    if (notOpen) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: notOpen });
    }

    const updated = await client.query(
      `UPDATE leave_requests
       SET leave_type_id = $1, start_date = $2, end_date = $3, days_requested = $4, reason = $5,
           status = 'pending', decided_by = NULL, decided_at = NULL
       WHERE id = $6
       RETURNING id, leave_type_id AS "leaveTypeId", start_date AS "startDate", end_date AS "endDate",
                 days_requested AS "daysRequested", status, reason, created_at AS "createdAt"`,
      [leaveTypeId, startDate, endDate, daysRequested, reason || null, req.params.id]
    );
    await client.query('COMMIT');
    row = updated.rows[0];
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
  res.json(row);
  notifyRequestEdited(row.id, previousStatus);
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

// Pending requests the caller may decide: everyone's for admins; for others, their direct reports and the
// members of every team they approve for.
router.get('/team', requireAuth, async (req, res) => {
  const params = req.user.role === 'admin' ? [] : [req.user.id];
  const whereClause = `r.status = 'pending' AND ${approverCondition(req.user, 1)}`;

  const result = await pool.query(
    `SELECT r.id, r.user_id AS "userId", u.name AS "userName", t.name AS "teamName", r.leave_type_id AS "leaveTypeId",
            lt.name AS "leaveTypeName", r.start_date AS "startDate", r.end_date AS "endDate",
            r.days_requested AS "daysRequested", r.status, r.reason, r.created_at AS "createdAt"
     FROM leave_requests r
     JOIN users u ON u.id = r.user_id
     LEFT JOIN teams t ON t.id = u.team_id
     JOIN leave_types lt ON lt.id = r.leave_type_id
     WHERE ${whereClause}
     ORDER BY r.created_at ASC`,
    params
  );
  res.json(await withWarnings(result.rows, (r) => r.userId, (r) => r.userName));
});

router.put('/:id/decide', requireAuth, async (req, res) => {
  const result = await decideRequest(req.params.id, req.user, req.body.status);
  if (!result.ok) return res.status(result.code).json({ error: result.error });
  res.json(result.row);
  notifyRequestDecided(result.row.id);
});

export default router;
