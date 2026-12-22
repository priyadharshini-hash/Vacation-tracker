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
 * Called wherever a balance is read. Nothing runs at new year to hand out allowances, so a year's rows are created
 * the first time they are needed. Only this year and next: other years are not opened up by asking about them.
 */
export async function ensureBalances(userId, year, db = pool) {
  const current = new Date().getFullYear();
  if (year === current || year === current + 1) await createDefaultBalances(userId, year, db);
}
