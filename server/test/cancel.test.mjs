// Cancelling and changing leave, by employees and admins.
import crypto from 'node:crypto';
import { suite } from './harness.mjs';

await suite(54349, async ({ check, db, base, wait, login, click, status, sick, emp, approver, team, posted, updated, ephemeral, SECRET, SLACKPORT }) => {

  const Y = new Date().getFullYear();
  const personal = (await db.query(`SELECT id FROM leave_types WHERE name='Personal Leave'`)).rows[0].id;
  const adminToken = (await (await fetch(base + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'admin@numrah.com', password: 'Admin123!' }) })).json()).token;
  const J = (tok, method, path, body) => fetch(base + path, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` }, body: body && JSON.stringify(body) });
  const signed = async (path, fields, secret = SECRET) => {
    const body = new URLSearchParams(fields).toString(); const ts = Math.floor(Date.now() / 1000);
    const sig = 'v0=' + crypto.createHmac('sha256', secret).update(`v0:${ts}:${body}`).digest('hex');
    return fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Slack-Request-Timestamp': String(ts), 'X-Slack-Signature': sig }, body });
  };
  const cmd = (email, extra = {}, secret) => signed('/api/slack/commands', { command: '/timeoff', user_id: 'U_' + email, trigger_id: 't1', response_url: `http://localhost:${SLACKPORT}/respond`, ...extra }, secret);
  const until = async (f) => { for (let i = 0; i < 60 && !f(); i++) await wait(50); return f(); };
  const count = async () => Number((await db.query('SELECT count(*) c FROM leave_requests')).rows[0].c);


  const T = { eve: await login('eve@x.test'), ann: await login('ann@x.test'), otto: await login('otto@x.test'), admin: adminToken };
  const body = (a, b, lt = personal) => ({ leaveTypeId: lt, startDate: `${Y + 1}-${a}`, endDate: `${Y + 1}-${b}`, reason: 'Trip' });
  const get = async (tok, p) => (await J(tok, 'GET', p)).json();
  const put = (tok, id, path = '', b = {}) => J(tok, 'PUT', `/api/requests/${id}${path}`, b);
  const used = async (y = Y + 1) => Number((await db.query('SELECT used_days u FROM leave_balances WHERE user_id=$1 AND leave_type_id=$2 AND year=$3', [emp, personal, y])).rows[0]?.u);
  const row = async (id) => (await db.query('SELECT *, start_date::text AS start_date FROM leave_requests WHERE id=$1', [id])).rows[0];
  const make = async (a, b, approve = true) => {
    const id = (await (await J(T.eve, 'POST', '/api/requests', body(a, b))).json()).id;
    await until(() => posted.length >= 2);
    if (approve) { await put(T.ann, id, '/decide', { status: 'approved' }); await until(() => posted.length >= 3); }
    await wait(150); posted.length = 0; updated.length = 0; return id;
  };
  const dmTo = (who, re) => until(() => posted.some((p) => p.channel === `U_${who}@x.test` && re.test(p.text)));

  // Employee cancels a pending one
  const a = await make('02-01', '02-02', false);
  check('stranger cannot cancel', (await put(T.otto, a, '/cancel')).status === 404);
  check('approver (not admin) cannot cancel directly', (await put(T.ann, a, '/cancel')).status === 404);
  check('pending cancelled at once', (await (await put(T.eve, a, '/cancel')).json()).outcome === 'cancelled' && (await row(a)).status === 'cancelled');
  check('approver message closed', await until(() => updated.some((u) => /Cancelled\* by Eve/.test(u.text) && !u.blocks.some((b) => b.type === 'actions'))));
  check('cancelled: again -> 409, edit -> 409, approve -> 409', (await put(T.eve, a, '/cancel')).status === 409 && (await put(T.admin, a, '', body('02-01', '02-01'))).status === 409 && (await put(T.ann, a, '/decide', { status: 'approved' })).status === 409);

  // Employee asks to cancel approved leave
  const b = await make('03-01', '03-03');
  check('3 used', (await used()) === 3);
  check('asks', (await (await put(T.eve, b, '/cancel')).json()).outcome === 'asked' && (await row(b)).status === 'approved' && (await used()) === 3);
  await dmTo('ann', /asks to \*cancel/);
  const ask = posted.find((p) => p.channel === 'U_ann@x.test');
  check('approver gets cancel buttons', ask?.blocks[1].elements.map((e) => e.action_id).join() === 'leave_cancel_accept,leave_cancel_refuse,leave_open', JSON.stringify(ask));
  check('employee told', await dmTo('eve', /to cancel .* was sent to Ann/));
  check('asking twice -> 409', (await put(T.eve, b, '/cancel')).status === 409);
  check('on team page', (await get(T.ann, '/api/requests/team')).some((r) => r.id === b && r.cancelRequested));
  check('employee cannot decide it', (await put(T.eve, b, '/decide-cancellation', { accept: true })).status === 403);
  check('outsider cannot decide it', (await put(T.otto, b, '/decide-cancellation', { accept: true })).status === 403);
  check('bad accept -> 400', (await put(T.ann, b, '/decide-cancellation', {})).status === 400);
  await click('ann@x.test', 'leave_cancel_refuse', b);
  check('kept: still approved', await dmTo('eve', /refused\* by Ann/) && (await row(b)).status === 'approved' && !(await row(b)).cancel_requested_at && (await used()) === 3);
  posted.length = 0; ephemeral.length = 0;
  await click('ann@x.test', 'leave_cancel_accept', b);
  check('stale cancel click does nothing', await until(() => ephemeral.some((e) => /already been decided/.test(e.text))) && (await row(b)).status === 'approved');
  await put(T.eve, b, '/cancel'); await wait(200); posted.length = 0;
  await click('ann@x.test', 'leave_cancel_accept', b);
  check('agreed: cancelled, days back', await dmTo('eve', /cancelled\* by Ann/) && (await row(b)).status === 'cancelled' && (await used()) === 0);

  // Employee changes approved leave
  const c = await make('04-01', '04-02');
  await put(T.eve, c, '', body('04-10', '04-14'));
  check('change pending, days back', (await row(c)).status === 'pending' && (await used()) === 0);
  check('approver sees old dates', await dmTo('ann', /approved before for 1 Apr .*needs approving again/), posted[0]?.text);
  await put(T.eve, c, '', body('04-10', '04-15'));
  await wait(200); posted.length = 0;
  await click('ann@x.test', 'leave_reject', c);
  check('rejected change -> old leave stands', await dmTo('eve', /change was \*rejected\*.*stands.*1 Apr/) && (await row(c)).status === 'approved' && String((await row(c)).start_date).endsWith('04-01') && (await used()) === 2 && !(await row(c)).approved_before);
  await put(T.eve, c, '', body('04-20', '04-24'));
  check('withdraw change', (await (await put(T.eve, c, '/cancel')).json()).outcome === 'withdrawn' && (await row(c)).status === 'approved' && (await used()) === 2);
  await put(T.eve, c, '', body('04-20', '04-24'));
  await put(T.ann, c, '/decide', { status: 'approved' });
  check('approved change applies', (await used()) === 5 && !(await row(c)).approved_before && String((await row(c)).start_date).endsWith('04-20'));
  await put(T.eve, c, '/cancel'); await put(T.eve, c, '', body('04-21', '04-21'));
  check('changing drops the cancel ask', !(await row(c)).cancel_requested_at && (await row(c)).status === 'pending');
  await put(T.admin, c, '/cancel');
  check('admin cancels a pending change outright', (await row(c)).status === 'cancelled' && (await used()) === 0);

  // Admin on approved leave
  await wait(300);
  const d = await make('05-01', '05-03');
  const e1 = await put(T.admin, d, '', body('05-01', '05-06'));
  check('admin edit stays approved', e1.status === 200 && (await row(d)).status === 'approved' && (await used()) === 6);
  check('employee told of admin edit', await dmTo('eve', /Admin\* changed your approved leave.*6 days/));
  check('approver message updated, not re-asked', updated.some((u) => /changed \*Eve Employee\*’s approved leave/.test(u.text)) && !posted.some((p) => p.channel === 'U_ann@x.test'));
  await put(T.admin, d, '', body('05-01', '05-02', sick));
  check('admin switches type', (await used()) === 0);
  await put(T.admin, d, '', { ...body('05-01', '05-01'), startDate: `${Y}-12-01`, endDate: `${Y}-12-02` });
  check('admin moves year', (await used()) === 0 && (await used(Y)) === 2);
  check('bad edit changes nothing', (await put(T.admin, d, '', { ...body('05-01', '05-01'), startDate: `${Y + 5}-01-01`, endDate: `${Y + 5}-01-01` })).status === 400 && (await used(Y)) === 2);
  posted.length = 0;
  await put(T.admin, d, '/cancel');
  check('admin cancels approved, days back, told', (await row(d)).status === 'cancelled' && (await used(Y)) === 0 && await dmTo('eve', /cancelled\* by Admin/));
  const f = await make('06-01', '06-02', false);
  await put(T.admin, f, '', body('06-01', '06-03'));
  check('admin edit of pending re-asks approver', (await row(f)).status === 'pending' && await dmTo('ann', /Admin\* changed \*Eve Employee\*’s request/));

  check('all: admin only', (await get(T.admin, '/api/requests/all')).length === 5 && (await J(T.ann, 'GET', '/api/requests/all')).status === 403);
  check('one: owner and admin only', (await get(T.eve, `/api/requests/${f}`)).userName === 'Eve Employee' && (await J(T.admin, 'GET', `/api/requests/${f}`)).status === 200 && (await J(T.otto, 'GET', `/api/requests/${f}`)).status === 404);
  const warn = await get(T.admin, `/api/requests/balance-warning?leaveTypeId=${personal}&startDate=${Y + 1}-06-01&endDate=${Y + 1}-06-20&requestId=${f}`);
  check('admin warned about their balance', /takes Eve Employee 10 days over their/.test(warn.warning), warn.warning);
});
