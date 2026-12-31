import { Router } from '../lib/router.js';
import { pool } from '../db.js';
import { requireAuth, requireRole } from '../middleware/auth.js';

const router = Router();

async function listTeams(db = pool) {
  const teams = (await db.query('SELECT id, name FROM teams ORDER BY name')).rows;
  const approvers = (
    await db.query(
      `SELECT ta.team_id AS "teamId", u.id, u.name, u.email
       FROM team_approvers ta JOIN users u ON u.id = ta.user_id ORDER BY u.name`
    )
  ).rows;
  const members = (
    await db.query(`SELECT team_id AS "teamId", id, name, email FROM users WHERE team_id IS NOT NULL ORDER BY name`)
  ).rows;
  return teams.map((t) => ({
    ...t,
    approvers: approvers.filter((a) => a.teamId === t.id).map(({ teamId, ...a }) => a),
    members: members.filter((m) => m.teamId === t.id).map(({ teamId, ...m }) => m),
  }));
}

function readBody(body) {
  const name = String(body.name || '').trim();
  const ids = (list) => [...new Set([].concat(list || []).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  return { name, approverIds: ids(body.approverIds), memberIds: ids(body.memberIds) };
}

function validate({ name, approverIds }) {
  if (!name) return 'Enter a team name.';
  if (approverIds.length === 0) return 'Choose at least one approver.';
  return null;
}

/** Replace a team's approvers and members. A person moved into this team leaves their previous team. */
async function saveMembership(client, teamId, approverIds, memberIds) {
  await client.query('DELETE FROM team_approvers WHERE team_id = $1', [teamId]);
  if (approverIds.length) {
    await client.query(
      `INSERT INTO team_approvers (team_id, user_id) SELECT $1, unnest($2::int[]) ON CONFLICT DO NOTHING`,
      [teamId, approverIds]
    );
  }
  await client.query('UPDATE users SET team_id = NULL WHERE team_id = $1 AND NOT (id = ANY($2::int[]))', [teamId, memberIds]);
  if (memberIds.length) {
    await client.query('UPDATE users SET team_id = $1 WHERE id = ANY($2::int[])', [teamId, memberIds]);
  }
}

async function inTransaction(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

router.get('/', requireAuth, requireRole('admin'), async (req, res) => {
  res.json(await listTeams());
});

router.post('/', requireAuth, requireRole('admin'), async (req, res) => {
  const body = readBody(req.body);
  const problem = validate(body);
  if (problem) return res.status(400).json({ error: problem });
  try {
    const id = await inTransaction(async (client) => {
      const created = await client.query('INSERT INTO teams (name) VALUES ($1) RETURNING id', [body.name]);
      await saveMembership(client, created.rows[0].id, body.approverIds, body.memberIds);
      return created.rows[0].id;
    });
    res.status(201).json((await listTeams()).find((t) => t.id === id));
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'A team with that name already exists' });
    if (err.code === '23503') return res.status(400).json({ error: 'One of the chosen people no longer exists' });
    throw err;
  }
});

router.put('/:id', requireAuth, requireRole('admin'), async (req, res) => {
  const teamId = Number(req.params.id);
  const body = readBody(req.body);
  const problem = validate(body);
  if (problem) return res.status(400).json({ error: problem });
  try {
    const found = await inTransaction(async (client) => {
      const updated = await client.query('UPDATE teams SET name = $1 WHERE id = $2 RETURNING id', [body.name, teamId]);
      if (updated.rowCount === 0) return false;
      await saveMembership(client, teamId, body.approverIds, body.memberIds);
      return true;
    });
    if (!found) return res.status(404).json({ error: 'Team not found' });
    res.json((await listTeams()).find((t) => t.id === teamId));
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'A team with that name already exists' });
    if (err.code === '23503') return res.status(400).json({ error: 'One of the chosen people no longer exists' });
    throw err;
  }
});

// Members are kept (they just have no team any more); approver links go with the team.
router.delete('/:id', requireAuth, requireRole('admin'), async (req, res) => {
  const result = await pool.query('DELETE FROM teams WHERE id = $1', [Number(req.params.id)]);
  if (result.rowCount === 0) return res.status(404).json({ error: 'Team not found' });
  res.status(204).end();
});

export default router;
