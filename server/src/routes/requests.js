import { Router } from 'express';
import { pool } from '../db.js';
import { requireAuth } from '../middleware/auth.js';
import { approverCondition } from '../lib/approvals.js';
import { notifyRequestCreated, notifyRequestDecided, notifyRequestEdited } from '../lib/slackNotify.js';
import { decideRequest } from '../lib/decide.js';
import { ensureBalances } from '../lib/balances.js';

const router = Router();

function daysBetweenInclusive(start, end) {
  const ms = new Date(end) - new Date(start);
  return Math.round(ms / (1000 * 60 * 60 * 24)) + 1;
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
  res.json(result.rows);
});

router.post('/', requireAuth, async (req, res) => {
  const { leaveTypeId, startDate, endDate, reason } = req.body;
  if (!leaveTypeId || !startDate || !endDate) {
    return res.status(400).json({ error: 'leaveTypeId, startDate, and endDate are required' });
  }
  if (new Date(endDate) < new Date(startDate)) {
    return res.status(400).json({ error: 'endDate must be on or after startDate' });
  }

  const daysRequested = daysBetweenInclusive(startDate, endDate);
  const year = new Date(startDate).getFullYear();

  const typeResult = await pool.query('SELECT is_unlimited FROM leave_types WHERE id = $1', [leaveTypeId]);
  if (typeResult.rows.length === 0) {
    return res.status(400).json({ error: 'Unknown leave type' });
  }

  // Unlimited leave types (e.g. Sick Leave) have no balance to check.
  if (!typeResult.rows[0].is_unlimited) {
    await ensureBalances(req.user.id, year);
    const balanceResult = await pool.query(
      `SELECT allotted_days + carried_over_days AS "availableDays", used_days AS "usedDays"
       FROM leave_balances WHERE user_id = $1 AND leave_type_id = $2 AND year = $3`,
      [req.user.id, leaveTypeId, year]
    );
    const balance = balanceResult.rows[0] || { availableDays: 0, usedDays: 0 };
    const remaining = Number(balance.availableDays) - Number(balance.usedDays);
    if (daysRequested > remaining) {
      return res.status(400).json({
        error: `Insufficient balance: requested ${daysRequested} day(s), ${remaining} day(s) remaining`,
      });
    }
  }

  const result = await pool.query(
    `INSERT INTO leave_requests (user_id, leave_type_id, start_date, end_date, days_requested, reason)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING id, leave_type_id AS "leaveTypeId", start_date AS "startDate", end_date AS "endDate",
               days_requested AS "daysRequested", status, reason, created_at AS "createdAt"`,
    [req.user.id, leaveTypeId, startDate, endDate, daysRequested, reason || null]
  );
  res.status(201).json(result.rows[0]);
  notifyRequestCreated(result.rows[0].id);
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
  const year = new Date(startDate).getFullYear();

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

    const typeResult = await client.query('SELECT is_unlimited FROM leave_types WHERE id = $1', [leaveTypeId]);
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

    if (!typeResult.rows[0].is_unlimited) {
      await ensureBalances(req.user.id, year, client);
      const balanceResult = await client.query(
        `SELECT allotted_days + carried_over_days AS "availableDays", used_days AS "usedDays"
         FROM leave_balances WHERE user_id = $1 AND leave_type_id = $2 AND year = $3`,
        [req.user.id, leaveTypeId, year]
      );
      const balance = balanceResult.rows[0] || { availableDays: 0, usedDays: 0 };
      const remaining = Number(balance.availableDays) - Number(balance.usedDays);
      if (daysRequested > remaining) {
        await client.query('ROLLBACK');
        return res.status(400).json({
          error: `Insufficient balance: requested ${daysRequested} day(s), ${remaining} day(s) remaining`,
        });
      }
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
  res.json(result.rows);
});

router.put('/:id/decide', requireAuth, async (req, res) => {
  const result = await decideRequest(req.params.id, req.user, req.body.status);
  if (!result.ok) return res.status(result.code).json({ error: result.error });
  res.json(result.row);
  notifyRequestDecided(result.row.id);
});

export default router;
