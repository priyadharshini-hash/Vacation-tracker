import { Router } from '../lib/router.js';
import bcrypt from 'bcryptjs';
import { pool } from '../db.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { createDefaultBalances, ensureBalances } from '../lib/balances.js';
import { slackSyncConfigured, syncSlackMembers } from '../lib/slackSync.js';

const router = Router();

router.get('/', requireAuth, requireRole('admin'), async (req, res) => {
  const result = await pool.query(`
    SELECT u.id, u.name, u.email, u.role, u.department, u.location,
           u.manager_id AS "managerId", m.name AS "managerName",
           u.team_id AS "teamId", t.name AS "teamName"
    FROM users u
    LEFT JOIN users m ON m.id = u.manager_id
    LEFT JOIN teams t ON t.id = u.team_id
    ORDER BY u.name
  `);
  res.json(result.rows);
});

// Whether the "Sync from Slack" button can work.
router.get('/slack-sync', requireAuth, requireRole('admin'), (req, res) => {
  res.json({ configured: slackSyncConfigured() });
});

// Add workspace members who don't have an account yet.
router.post('/slack-sync', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const result = await syncSlackMembers();
    res.json({ found: result.found, added: result.added, addedNames: result.addedUsers.map((u) => u.name) });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    console.error('Slack sync failed:', err.message);
    res.status(502).json({ error: `Could not read the Slack member list (${err.message}).` });
  }
});

router.post('/', requireAuth, requireRole('admin'), async (req, res) => {
  const { name, email, password, role, managerId, department, location, teamId } = req.body;
  if (!name || !email || !password || !role) {
    return res.status(400).json({ error: 'name, email, password, and role are required' });
  }
  if (!['employee', 'manager', 'admin'].includes(role)) {
    return res.status(400).json({ error: 'role must be employee, manager, or admin' });
  }

  try {
    const hash = await bcrypt.hash(password, 10);
    const result = await pool.query(
      `INSERT INTO users (name, email, password_hash, role, manager_id, department, location, team_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING id, name, email, role, manager_id AS "managerId", department, location, team_id AS "teamId"`,
      [name, email, hash, role, managerId || null, department || null, location || null, teamId || null]
    );

    await createDefaultBalances(result.rows[0].id);

    res.status(201).json(result.rows[0]);
  } catch (err) {
    if (err.code === '23505') {
      return res.status(409).json({ error: 'A user with that email already exists' });
    }
    throw err;
  }
});

router.put('/:id', requireAuth, requireRole('admin'), async (req, res) => {
  const { name, role, managerId, department, location } = req.body;
  if (role && !['employee', 'manager', 'admin'].includes(role)) {
    return res.status(400).json({ error: 'role must be employee, manager, or admin' });
  }
  const targetId = Number(req.params.id);
  if (name !== undefined && !String(name).trim()) {
    return res.status(400).json({ error: 'name cannot be empty' });
  }
  if (role && targetId === req.user.id && role !== 'admin') {
    return res.status(400).json({ error: "You can't remove your own admin role. Ask another admin to do it." });
  }
  if (managerId != null && Number(managerId) === targetId) {
    return res.status(400).json({ error: "A person can't be their own manager" });
  }

  // managerId, department and location may legitimately be cleared (set to null), so each is only
  // touched when its key is present in the request body, unlike the COALESCE fields below.
  const has = (key) => Object.prototype.hasOwnProperty.call(req.body, key);
  const clean = (value) => (value == null || String(value).trim() === '' ? null : String(value).trim());

  const result = await pool.query(
    `UPDATE users SET
       name = COALESCE($1, name),
       role = COALESCE($2, role),
       manager_id = CASE WHEN $3 THEN $4 ELSE manager_id END,
       department = CASE WHEN $5 THEN $6 ELSE department END,
       location = CASE WHEN $7 THEN $8 ELSE location END,
       team_id = CASE WHEN $10 THEN $11 ELSE team_id END
     WHERE id = $9
     RETURNING id, name, email, role, manager_id AS "managerId", department, location, team_id AS "teamId"`,
    [
      name !== undefined ? String(name).trim() : null,
      role,
      has('managerId'),
      managerId ?? null,
      has('department'),
      clean(department),
      has('location'),
      clean(location),
      targetId,
      has('teamId'),
      req.body.teamId ? Number(req.body.teamId) : null,
    ]
  );
  if (result.rows.length === 0) {
    return res.status(404).json({ error: 'User not found' });
  }
  res.json(result.rows[0]);
});

router.get('/:id/balances', requireAuth, async (req, res) => {
  const targetId = Number(req.params.id);
  if (req.user.role !== 'admin' && req.user.id !== targetId) {
    return res.status(403).json({ error: 'Insufficient permissions' });
  }

  const year = Number(req.query.year) || new Date().getFullYear();
  await ensureBalances(targetId, year);
  const result = await pool.query(
    `SELECT lt.id AS "leaveTypeId", lt.name, lt.is_unlimited AS "isUnlimited",
            b.allotted_days AS "allottedDays", b.used_days AS "usedDays",
            b.carried_over_days AS "carriedOverDays",
            b.overdraft_forgiven AS "overdraftForgiven"
     FROM leave_types lt
     LEFT JOIN leave_balances b ON b.leave_type_id = lt.id AND b.user_id = $1 AND b.year = $2
     ORDER BY lt.name`,
    [targetId, year]
  );
  res.json(result.rows);
});

// Set a person's yearly allowance and, optionally, the days they have used (e.g. leave taken before this tracker)
// and whether overdrawn days are forgiven instead of coming off next year.
router.put('/:id/balances', requireAuth, requireRole('admin'), async (req, res) => {
  const targetId = Number(req.params.id);
  const { leaveTypeId, year, allottedDays, usedDays, overdraftForgiven } = req.body;
  if (!leaveTypeId || !year || allottedDays == null) {
    return res.status(400).json({ error: 'leaveTypeId, year, and allottedDays are required' });
  }

  const valid = (days) => Number.isFinite(Number(days)) && Number(days) >= 0 && Number(days) <= 999;
  if (!valid(allottedDays) || (usedDays != null && !valid(usedDays))) {
    return res.status(400).json({ error: 'allottedDays and usedDays must be numbers between 0 and 999' });
  }

  const result = await pool.query(
    `INSERT INTO leave_balances (user_id, leave_type_id, year, allotted_days, used_days, overdraft_forgiven)
     VALUES ($1, $2, $3, $4, COALESCE($5::numeric, 0), COALESCE($6::boolean, false))
     ON CONFLICT (user_id, leave_type_id, year)
     DO UPDATE SET allotted_days = $4, used_days = COALESCE($5::numeric, leave_balances.used_days),
                   overdraft_forgiven = COALESCE($6::boolean, leave_balances.overdraft_forgiven)
     RETURNING *`,
    [targetId, leaveTypeId, year, allottedDays, usedDays ?? null, typeof overdraftForgiven === 'boolean' ? overdraftForgiven : null]
  );
  res.json(result.rows[0]);
});

export default router;
