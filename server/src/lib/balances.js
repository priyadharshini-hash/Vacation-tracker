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
