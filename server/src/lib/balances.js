import { pool } from '../db.js';

/**
 * Make sure a user has a balance row for every leave type in the given year, at each type's default allowance.
 * Existing rows are never changed. Pass `db` to run inside a transaction.
 */
export async function createDefaultBalances(userId, year = new Date().getFullYear(), db = pool) {
  await db.query(
    `INSERT INTO leave_balances (user_id, leave_type_id, year, allotted_days, used_days)
     SELECT u.id, lt.id, $2, lt.default_days_per_year, 0 FROM users u CROSS JOIN leave_types lt WHERE u.id = $1
     ON CONFLICT (user_id, leave_type_id, year) DO NOTHING`,
    [userId, year]
  );
}

/**
 * Take days someone overdrew last year off this year's balance. Unused days are not carried over.
 * An admin can forgive a year's overdrawn days, and then nothing is taken off.
 * Worked out afresh each time, so a later correction to last year is picked up.
 */
async function carryOverdrawnDays(userId, year, db) {
  await db.query(
    `WITH carry AS (
       SELECT b.id, CASE WHEN lt.is_unlimited OR p.overdraft_forgiven THEN 0
                         ELSE LEAST(COALESCE(p.allotted_days + p.carried_over_days - p.used_days, 0), 0) END AS days
       FROM leave_balances b
       JOIN leave_types lt ON lt.id = b.leave_type_id
       LEFT JOIN leave_balances p
         ON p.user_id = b.user_id AND p.leave_type_id = b.leave_type_id AND p.year = b.year - 1
       WHERE b.user_id = $1 AND b.year = $2
     )
     UPDATE leave_balances b SET carried_over_days = carry.days
     FROM carry WHERE carry.id = b.id AND b.carried_over_days <> carry.days`,
    [userId, year]
  );
}

/**
 * Called wherever a balance is read. Nothing runs at new year to hand out allowances, so a year's rows are created
 * the first time they are needed. Only this year and next: other years are not opened up by asking about them.
 */
export async function ensureBalances(userId, year, db = pool) {
  const current = new Date().getFullYear();
  if (year !== current && year !== current + 1) return;
  // In order, because next year depends on how this year stands.
  for (let y = current; y <= year; y++) {
    await createDefaultBalances(userId, y, db);
    await carryOverdrawnDays(userId, y, db);
  }
}

/**
 * Leave may go over the balance, but the requester and the approver are both warned. Returns null when the days fit
 * (or the type is unlimited), otherwise how far over they go. Requests already waiting for approval count as used.
 * Pass `requestId` for an existing request: its own days are not counted twice, and only older requests are ahead of it.
 */
export async function overBalance({ userId, leaveTypeId, startDate, days, requestId = null, countPending = true }) {
  const year = Number(String(startDate).slice(0, 4));
  await ensureBalances(userId, year);
  const { rows } = await pool.query(
    `SELECT lt.name AS "leaveType", b.overdraft_forgiven AS forgiven,
            b.allotted_days + b.carried_over_days - b.used_days + COALESCE(r.own, 0) AS "left",
            COALESCE(r.waiting, 0) AS waiting
     FROM leave_balances b
     JOIN leave_types lt ON lt.id = b.leave_type_id
     CROSS JOIN LATERAL (
       SELECT SUM(days_requested) FILTER (WHERE id = $4 AND status = 'approved') AS own,
              SUM(days_requested) FILTER (WHERE status = 'pending' AND ($4::int IS NULL OR id < $4)) AS waiting
       FROM leave_requests
       WHERE user_id = b.user_id AND leave_type_id = b.leave_type_id AND EXTRACT(YEAR FROM start_date) = b.year
     ) r
     WHERE b.user_id = $1 AND b.leave_type_id = $2 AND b.year = $3 AND NOT lt.is_unlimited`,
    [userId, leaveTypeId, year, requestId]
  );
  if (!rows[0]) return null;
  const waiting = countPending ? Number(rows[0].waiting) : 0;
  const left = Number(rows[0].left) - waiting;
  const overBy = Number(days) - left;
  if (overBy <= 0) return null;
  return { overBy, left, year, waiting, leaveType: rows[0].leaveType, forgiven: rows[0].forgiven };
}

/** The warning in words: to the requester, or to an approver when the requester's `name` is given. */
export function overBalanceText(over, name) {
  if (!over) return null;
  const d = (n) => `${n} ${n === 1 ? 'day' : 'days'}`;
  const [who, whose] = name ? [name, 'their'] : ['you', 'your'];
  const before = over.left < 0 ? `already ${d(-over.left)} over` : `${d(over.left)} left`;
  const waiting = over.waiting ? ', counting other requests waiting for approval' : '';
  const next = over.forgiven ? '' : ` If approved, the extra days come off ${whose} ${over.year + 1} balance.`;
  return `This takes ${who} ${d(over.overBy)} over ${whose} ${over.leaveType} balance for ${over.year} (${before} before this request${waiting}).${next}`;
}

/** Limited leave can only be booked in a year that has a balance (this year and next, or one already recorded). */
export async function yearNotOpen(userId, leaveTypeId, startDate, db = pool) {
  const year = Number(String(startDate).slice(0, 4));
  await ensureBalances(userId, year, db);
  const { rows } = await db.query(
    `SELECT 1 FROM leave_types lt WHERE lt.id = $2 AND (lt.is_unlimited OR EXISTS (
       SELECT 1 FROM leave_balances b WHERE b.user_id = $1 AND b.leave_type_id = lt.id AND b.year = $3))`,
    [userId, leaveTypeId, year]
  );
  const current = new Date().getFullYear();
  return rows.length ? null : `Leave can only be requested for ${current} or ${current + 1}`;
}

/** Count a request's days as used, in the year it starts. `request` is a leave_requests row. */
export async function useDays(request, client) {
  const year = Number(String(request.start_date).slice(0, 4));
  await ensureBalances(request.user_id, year, client);
  // Upsert so unlimited types still track days taken even without a pre-created balance row.
  await client.query(
    `INSERT INTO leave_balances (user_id, leave_type_id, year, allotted_days, used_days)
     VALUES ($2, $3, $4, 0, $1)
     ON CONFLICT (user_id, leave_type_id, year)
     DO UPDATE SET used_days = leave_balances.used_days + EXCLUDED.used_days`,
    [request.days_requested, request.user_id, request.leave_type_id, year]
  );
}

/** Give an approved request's days back to the balance. */
export async function returnDays(request, client) {
  await client.query(
    `UPDATE leave_balances SET used_days = GREATEST(used_days - $1, 0)
     WHERE user_id = $2 AND leave_type_id = $3 AND year = $4`,
    [request.days_requested, request.user_id, request.leave_type_id, Number(String(request.start_date).slice(0, 4))]
  );
}
