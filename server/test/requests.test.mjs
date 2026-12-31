// Approve and reject from Slack and the site, editing, and yearly balances.
import { suite } from './harness.mjs';

await suite(54329, async ({ check, db, base, wait, login, newRequest, click, status, sick, emp, approver, opened, posted, updated, ephemeral }) => {
  // 1. New request -> approver DM has buttons
  const id1 = await newRequest('2027-01-10');
  await wait(800);
  const toAnn = posted.find((p) => p.channel === 'U_ann@x.test');
  const buttons = toAnn?.blocks?.find((b) => b.type === 'actions')?.elements?.map((e) => e.action_id) || [];
  check('approver DM has Approve/Reject buttons', buttons.includes('leave_approve') && buttons.includes('leave_reject'), JSON.stringify(buttons));
  check('employee gets confirmation (no buttons)', posted.some((p) => p.channel === 'U_eve@x.test' && !p.blocks));
  const stored = (await db.query('SELECT * FROM slack_request_messages WHERE request_id=$1', [id1])).rows;
  check('approver message stored for later update', stored.length === 1 && stored[0].channel === 'D_U_ann@x.test');

  // 2. Bad signature / stale timestamp refused
  check('wrong signature -> 401', (await click('ann@x.test', 'leave_approve', id1, { secret: 'nope' })) === 401);
  check('stale timestamp -> 401', (await click('ann@x.test', 'leave_approve', id1, { ts: Math.floor(Date.now() / 1000) - 3600 })) === 401);
  check('request still pending after refused clicks', (await status(id1)) === 'pending');

  // 3. Outsider clicks -> refused with private note
  check('outsider click acknowledged', (await click('otto@x.test', 'leave_approve', id1)) === 200);
  await wait(500);
  check('outsider cannot approve', (await status(id1)) === 'pending');
  check('outsider told privately', ephemeral.some((e) => /only decide/.test(e.text)), JSON.stringify(ephemeral.at(-1)));

  // 4. Unknown Slack user
  await click('stranger@x.test', 'leave_approve', id1);
  await wait(500);
  check('unknown Slack user told not linked', ephemeral.some((e) => /isn’t linked/.test(e.text)));

  // 5. Approver approves from Slack
  posted.length = 0;
  check('approver click acknowledged', (await click('ann@x.test', 'leave_approve', id1)) === 200);
  await wait(800);
  check('request approved', (await status(id1)) === 'approved');
  const decidedBy = (await db.query('SELECT decided_by FROM leave_requests WHERE id=$1', [id1])).rows[0].decided_by;
  check('decided_by is the approver', decidedBy === approver);
  check('employee told it was approved', posted.some((p) => p.channel === 'U_eve@x.test' && /approved\* by Ann Approver/.test(p.text)));
  const upd = updated.find((u) => u.channel === 'D_U_ann@x.test' && u.ts === stored[0].ts);
  check('approver message updated, buttons removed', upd && /Approved\* by Ann Approver/.test(upd.text) && !upd.blocks.some((b) => b.type === 'actions'));

  // 6. Second click on a decided request
  await click('ann@x.test', 'leave_reject', id1);
  await wait(500);
  check('double decision refused', (await status(id1)) === 'approved' && ephemeral.some((e) => /already been decided/.test(e.text)));

  // 7. Reject from Slack
  const id2 = await newRequest('2027-02-10');
  await wait(800);
  await click('ann@x.test', 'leave_reject', id2);
  await wait(800);
  check('reject from Slack works', (await status(id2)) === 'rejected');
  check('employee told it was rejected', posted.some((p) => p.channel === 'U_eve@x.test' && /rejected\* by Ann Approver/.test(p.text)));

  // 8. Deciding in the web app also updates the Slack message
  const id3 = await newRequest('2027-03-10');
  await wait(800);
  const msg3 = (await db.query('SELECT ts FROM slack_request_messages WHERE request_id=$1', [id3])).rows[0];
  const annToken = await login('ann@x.test');
  const web = await fetch(`${base}/api/requests/${id3}/decide`, { method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${annToken}` }, body: JSON.stringify({ status: 'approved' }) });
  check('web decide still works', web.status === 200 && (await status(id3)) === 'approved');
  await wait(800);
  check('web decision updates the Slack message', updated.some((u) => u.ts === msg3?.ts && /Approved/.test(u.text)));
  const webSelf = await fetch(`${base}/api/requests/${id3}/decide`, { method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${annToken}` }, body: JSON.stringify({ status: 'rejected' }) });
  check('web 409 on already decided', webSelf.status === 409);

  // 9. Employee edits an approved request -> back to pending, days returned, approvers asked again
  const personal = (await db.query(`SELECT id FROM leave_types WHERE NOT is_unlimited ORDER BY id LIMIT 1`)).rows[0].id;
  await db.query(`INSERT INTO leave_balances (user_id, leave_type_id, year, allotted_days, used_days) VALUES ($1,$2,2027,10,0)
                  ON CONFLICT (user_id, leave_type_id, year) DO UPDATE SET allotted_days=10, used_days=0`, [emp, personal]);
  const eveToken = await login('eve@x.test');
  const mkReq = await fetch(base + '/api/requests', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${eveToken}` }, body: JSON.stringify({ leaveTypeId: personal, startDate: '2027-04-05', endDate: '2027-04-07', reason: 'Trip' }) });
  const id4 = (await mkReq.json()).id;
  await wait(800);
  await click('ann@x.test', 'leave_approve', id4);
  await wait(800);
  const used = async () => Number((await db.query('SELECT used_days FROM leave_balances WHERE user_id=$1 AND leave_type_id=$2 AND year=2027', [emp, personal])).rows[0].used_days);
  check('approved request uses 3 days', (await status(id4)) === 'approved' && (await used()) === 3);
  const oldMsg = (await db.query('SELECT ts FROM slack_request_messages WHERE request_id=$1', [id4])).rows[0];
  posted.length = 0; updated.length = 0;
  const edit = await fetch(`${base}/api/requests/${id4}`, { method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${eveToken}` }, body: JSON.stringify({ leaveTypeId: personal, startDate: '2027-04-05', endDate: '2027-04-06', reason: 'Shorter trip' }) });
  const edited = await edit.json();
  check('edit approved request -> 200 pending 2 days', edit.status === 200 && edited.status === 'pending' && Number(edited.daysRequested) === 2, JSON.stringify(edited));
  check('days returned to balance', (await used()) === 0);
  const dec = (await db.query('SELECT decided_by, decided_at FROM leave_requests WHERE id=$1', [id4])).rows[0];
  check('decision cleared', dec.decided_by === null && dec.decided_at === null);
  await wait(800);
  check('old approver message retired', updated.some((u) => u.ts === oldMsg.ts && /changed this request/.test(u.text)));
  const newMsg = posted.find((p) => p.channel === 'U_ann@x.test');
  check('approver asked again with buttons', newMsg && /changed their request/.test(newMsg.text) && /approving again/.test(newMsg.text) && newMsg.blocks?.some((b) => b.type === 'actions'), newMsg?.text);
  check('employee told the change was sent', posted.some((p) => p.channel === 'U_eve@x.test' && /changed \*/.test(p.text)));
  await click('ann@x.test', 'leave_approve', id4);
  await wait(800);
  check('re-approve uses 2 days', (await status(id4)) === 'approved' && (await used()) === 2);

  // 10. Edit rules
  const over = await fetch(`${base}/api/requests/${id4}`, { method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${eveToken}` }, body: JSON.stringify({ leaveTypeId: personal, startDate: '2027-04-01', endDate: '2027-04-30' }) });
  check('edit over balance allowed, needs approving again', over.status === 200 && (await status(id4)) === 'pending' && (await used()) === 0);
  const someoneElse = await fetch(`${base}/api/requests/${id4}`, { method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${await login('otto@x.test')}` }, body: JSON.stringify({ leaveTypeId: personal, startDate: '2027-04-05', endDate: '2027-04-05' }) });
  check("cannot edit someone else's request -> 404", someoneElse.status === 404);
  const badDates = await fetch(`${base}/api/requests/${id4}`, { method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${eveToken}` }, body: JSON.stringify({ leaveTypeId: personal, startDate: '2027-04-06', endDate: '2027-04-05' }) });
  check('end before start -> 400', badDates.status === 400);
  const rej = await fetch(`${base}/api/requests/${id2}`, { method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${eveToken}` }, body: JSON.stringify({ leaveTypeId: sick, startDate: '2027-02-11', endDate: '2027-02-11' }) });
  check('edit rejected request -> pending again', rej.status === 200 && (await status(id2)) === 'pending');

  // 11. Holidays: admin edits, employee cannot
  const adminToken = (await (await fetch(base + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'admin@numrah.com', password: 'Admin123!' }) })).json()).token;
  const h = await (await fetch(base + '/api/holidays', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` }, body: JSON.stringify({ name: 'Founding Day', date: '2027-02-22' }) })).json();
  const hEdit = await fetch(`${base}/api/holidays/${h.id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` }, body: JSON.stringify({ name: 'Saudi Founding Day', date: '2027-02-23' }) });
  const hRow = await hEdit.json();
  check('admin edits holiday', hEdit.status === 200 && hRow.name === 'Saudi Founding Day' && String(hRow.date).startsWith('2027-02-23'), JSON.stringify(hRow));
  const hBlank = await fetch(`${base}/api/holidays/${h.id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` }, body: JSON.stringify({ name: '  ' }) });
  check('blank holiday name -> 400', hBlank.status === 400);
  const hEmp = await fetch(`${base}/api/holidays/${h.id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${eveToken}` }, body: JSON.stringify({ name: 'Mine' }) });
  check('employee cannot edit holiday', hEmp.status === 403);

  // 12. Yearly balances are created when needed
  const Y = new Date().getFullYear();
  const J = (tok, method, path, body) => fetch(base + path, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` }, body: body && JSON.stringify(body) });
  const ottoToken = await login('otto@x.test');
  const ottoId = (await db.query(`SELECT id FROM users WHERE email='otto@x.test'`)).rows[0].id;
  const rows = async (id, y) => (await db.query('SELECT allotted_days a, used_days u FROM leave_balances WHERE user_id=$1 AND leave_type_id=$2 AND year=$3', [id, personal, y])).rows[0];
  check('otto starts with no balances', !(await rows(ottoId, Y + 1)));
  const nextYear = await J(ottoToken, 'POST', '/api/requests', { leaveTypeId: personal, startDate: `${Y + 1}-01-04`, endDate: `${Y + 1}-01-06` });
  const ny = await nextYear.json();
  check('next-year request accepted', nextYear.status === 201, JSON.stringify(ny));
  check('next-year balance is the default', Number((await rows(ottoId, Y + 1))?.a) === 10);
  const tooMany = await J(ottoToken, 'POST', '/api/requests', { leaveTypeId: personal, startDate: `${Y + 1}-02-01`, endDate: `${Y + 1}-02-11` });
  check('11 days accepted', tooMany.status === 201);
  const okd = await J(adminToken, 'PUT', `/api/requests/${ny.id}/decide`, { status: 'approved' });
  check('next-year approval uses 3 days', okd.status === 200 && Number((await rows(ottoId, Y + 1)).u) === 3);
  await J(ottoToken, 'POST', '/api/requests', { leaveTypeId: personal, startDate: `${Y + 1}-03-01`, endDate: `${Y + 1}-03-01` });
  check('used days survive another request', Number((await rows(ottoId, Y + 1)).u) === 3);
  const adminId = (await db.query(`SELECT id FROM users WHERE email='admin@numrah.com'`)).rows[0].id;
  check('seeded admin had no balance', !(await rows(adminId, Y)));
  const bal = await (await J(adminToken, 'GET', `/api/users/${adminId}/balances`)).json();
  check('admin balance created on first view', Number(bal.find((b) => b.leaveTypeId === personal).allottedDays) === 10, JSON.stringify(bal));
  await J(adminToken, 'PUT', `/api/users/${adminId}/balances`, { leaveTypeId: personal, year: Y, allottedDays: 25 });
  const bal2 = await (await J(adminToken, 'GET', `/api/users/${adminId}/balances`)).json();
  check('custom allowance is kept', Number(bal2.find((b) => b.leaveTypeId === personal).allottedDays) === 25);
  const far = await J(ottoToken, 'POST', '/api/requests', { leaveTypeId: personal, startDate: `${Y + 3}-01-04`, endDate: `${Y + 3}-01-04` });
  check('far-future year not opened', far.status === 400 && !(await rows(ottoId, Y + 3)));
  const ghost = await J(adminToken, 'GET', '/api/users/999999/balances');
  check('unknown user balances do not crash', ghost.status === 200);
  await J(adminToken, 'PUT', `/api/leave-types/${personal}`, { defaultDaysPerYear: 21, applyToExisting: true });
  check('new default reaches next year too', Number((await rows(ottoId, Y + 1)).a) === 21);

  // 13. Admin sets used days
  const sb = (body, tok = adminToken) => J(tok, 'PUT', `/api/users/${ottoId}/balances`, { leaveTypeId: personal, year: Y, ...body });
  const s1 = await sb({ allottedDays: 10, usedDays: 13 });
  check('used days can be set, even over allowance', s1.status === 200 && Number((await rows(ottoId, Y)).u) === 13);
  await sb({ allottedDays: 12 });
  const r2 = await rows(ottoId, Y);
  check('allowance-only change keeps used days', Number(r2.a) === 12 && Number(r2.u) === 13);
  check('negative used -> 400', (await sb({ allottedDays: 10, usedDays: -1 })).status === 400);
  check('text used -> 400', (await sb({ allottedDays: 10, usedDays: 'x' })).status === 400);
  check('employee cannot set balances', (await sb({ allottedDays: 99, usedDays: 0 }, ottoToken)).status === 403);
  check('overdrawn person can still ask', (await J(ottoToken, 'POST', '/api/requests', { leaveTypeId: personal, startDate: `${Y}-12-30`, endDate: `${Y}-12-30` })).status === 201);

  // 14. Overdrawn days come off next year
  const setB = (year, allottedDays, usedDays, lt = personal) => J(adminToken, 'PUT', `/api/users/${ottoId}/balances`, { leaveTypeId: lt, year, allottedDays, usedDays });
  const view = async (y, lt = personal) => (await (await J(adminToken, 'GET', `/api/users/${ottoId}/balances?year=${y}`)).json()).find((b) => b.leaveTypeId === lt);
  const left = (b) => Number(b.allottedDays) + Number(b.carriedOverDays) - Number(b.usedDays);
  await setB(Y + 1, 10, 0);
  for (const [used, want] of [[13, 7], [33, -13], [12, 8], [14, 6], [20, 0], [10, 10], [4, 10]]) {
    await setB(Y, 10, used);
    const b = await view(Y + 1);
    check(`used ${used} of 10 -> next year ${want} left`, left(b) === want && Number(b.allottedDays) === 10 && Number(b.usedDays) === 0, JSON.stringify(b));
  }
  await setB(Y, 10, 13);
  const ask = (d1, d2) => J(ottoToken, 'POST', '/api/requests', { leaveTypeId: personal, startDate: `${Y + 1}-${d1}`, endDate: `${Y + 1}-${d2}` });
  check('8 days accepted with 7 left', (await ask('05-01', '05-08')).status === 201);
  const seven = await ask('05-01', '05-07');
  const sevenId = (await seven.json()).id;
  check('7 days accepted', seven.status === 201);
  await setB(Y, 10, 14);
  check('approval allowed after another day went over', (await J(adminToken, 'PUT', `/api/requests/${sevenId}/decide`, { status: 'approved' })).status === 200 && left(await view(Y + 1)) === -1);
  await setB(Y, 10, 13);
  check('0 left once that is corrected', left(await view(Y + 1)) === 0);
  const editOver = await J(ottoToken, 'PUT', `/api/requests/${sevenId}`, { leaveTypeId: personal, startDate: `${Y + 1}-05-01`, endDate: `${Y + 1}-05-08` });
  check('edit to 8 days allowed', editOver.status === 200);
  await setB(Y, 0, 5, sick);
  check('unlimited leave carries nothing', Number((await view(Y + 1, sick)).carriedOverDays) === 0);
  await db.query('INSERT INTO leave_balances (user_id, leave_type_id, year, allotted_days, used_days) VALUES ($1,$2,$3,10,12) ON CONFLICT (user_id, leave_type_id, year) DO UPDATE SET allotted_days=10, used_days=12', [ottoId, personal, Y - 1]);
  await setB(Y, 10, 13);
  const chain = await view(Y + 1);
  check('two overdrawn years add up', Number(chain.carriedOverDays) === -5, JSON.stringify(chain));
});
