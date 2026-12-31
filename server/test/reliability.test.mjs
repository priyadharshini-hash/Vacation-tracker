// The site keeps working, or fails cleanly, when the database or a request goes wrong.
import { suite } from './harness.mjs';

await suite(54359, async ({ check, db, epg, server, base, wait, login }) => {
  let exited = false;
  server.on('exit', () => (exited = true));
  const token = await login('eve@x.test');
  const get = (path) =>
    fetch(base + path, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(4000) }).then(
      async (r) => ({ status: r.status, body: await r.json().catch(() => null) }),
      (err) => ({ status: err.name })
    );
  const signIn = (email, password) =>
    fetch(base + '/api/auth/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }), signal: AbortSignal.timeout(4000),
    }).then((r) => r.status, (err) => err.name);

  check('ready while the database works', (await get('/api/ready')).status === 200);

  await db.query('ALTER TABLE leave_types RENAME TO leave_types_gone');
  const broken = await get('/api/leave-types');
  check('a failing page answers with an error instead of hanging', broken.status === 500, String(broken.status));
  check('the error gives no details away', broken.body?.error === 'Internal server error', JSON.stringify(broken.body));
  await db.query('ALTER TABLE leave_types_gone RENAME TO leave_types');

  const drop = () =>
    db.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE pid <> pg_backend_pid() AND datname = 'leaves'`);
  await drop();
  await wait(500);
  check('survives losing idle database connections', !exited);
  check('works again straight after', (await get('/api/leave-types')).status === 200);

  // Lose the connection in the middle of a change: an admin's edit waits on a lock we hold.
  const id = (
    await db.query(
      `INSERT INTO leave_requests (user_id, leave_type_id, start_date, end_date, days_requested)
       SELECT u.id, t.id, '2027-06-01', '2027-06-01', 1 FROM users u, leave_types t WHERE u.email = 'eve@x.test' AND t.is_unlimited RETURNING id`
    )
  ).rows[0].id;
  const holder = await db.connect();
  holder.on('error', () => {});
  await holder.query('BEGIN');
  await holder.query('SELECT 1 FROM leave_requests WHERE id = $1 FOR UPDATE', [id]);
  const cancelling = fetch(`${base}/api/requests/${id}/cancel`, {
    method: 'PUT', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(6000),
  }).then((r) => r.status, (err) => err.name);
  await wait(500);
  await holder.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE pid <> pg_backend_pid() AND datname = 'leaves'`);
  const lost = await cancelling;
  await holder.query('ROLLBACK');
  holder.release();
  check('losing the connection mid-change answers with an error', lost === 500, String(lost));
  await wait(300);
  check('survives it', !exited);
  const row = (await db.query('SELECT status FROM leave_requests WHERE id = $1', [id])).rows[0];
  check('the half-made change is undone', row.status === 'pending');

  await epg.stop();
  const down = await get('/api/ready');
  check('not ready while the database is unreachable', down.status === 503, String(down.status));
  check('still alive while the database is unreachable', (await get('/api/health')).status === 200);
  await epg.start();
  check('recovers by itself when the database is back', (await get('/api/ready')).status === 200 && !exited);

  const wrong = [];
  for (let i = 0; i < 11; i++) wrong.push(await signIn(i % 2 ? 'EVE@x.test' : 'eve@x.test', 'nope'));
  check('ten wrong passwords, then wait', wrong.slice(0, 10).every((s) => s === 401) && wrong[10] === 429, wrong.join());
  check('even the right password waits', (await signIn('eve@x.test', 'pw')) === 429);
  check('other people are not affected', (await signIn('ann@x.test', 'pw')) === 200);
  check('an email that is not text is refused', (await signIn({ a: 1 }, 'x')) === 400);
});
