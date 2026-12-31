// The /timeoff form, requests over the balance, and forgiving overdrawn days.
import crypto from 'node:crypto';
import { suite } from './harness.mjs';

await suite(54339, async ({ check, db, base, wait, login, click, status, sick, emp, team, opened, views, posted, updated, ephemeral, SECRET, SLACKPORT }) => {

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

  check('unsigned command -> 401', (await cmd('eve@x.test', {}, 'nope')).status === 401 && opened.length === 0);
  const c = await cmd('eve@x.test');
  check('command acknowledged with empty body', c.status === 200 && (await c.text()) === '');
  await until(() => views.length);
  const v = views[0]?.view;
  check('placeholder then form', opened[0]?.trigger_id === 't1' && views[0]?.view_id === 'V1' && !!v?.submit);
  check('form fields', v.blocks.filter((b) => b.type === 'input').map((b) => b.block_id).join() === 'type,start,end,reason');
  check('default type first', v.blocks[0].element.initial_option.value === String(personal), JSON.stringify(v.blocks[0].element));
  const ctx = v.blocks.at(-1).elements[0].text;
  check('shows both years', ctx.includes(`${Y}*  Personal Leave: 10`) && ctx.includes(`${Y + 1}*`) && /Sick Leave: unlimited/.test(ctx), ctx);

  const submit = async (type, start, end, reason, view = v, secret) => {
    const values = { type: { value: { selected_option: { value: String(type) } } }, start: { value: { selected_date: start } }, end: { value: { selected_date: end } }, reason: { value: { value: reason ?? null } } };
    const r = await signed('/api/slack/actions', { payload: JSON.stringify({ type: 'view_submission', user: { id: 'U_eve@x.test' }, view: { callback_id: view.callback_id, private_metadata: view.private_metadata, state: { values } } }) }, secret);
    return { status: r.status, body: r.status === 200 ? await r.json() : null };
  };
  check('unsigned submit -> 401', (await submit(personal, `${Y + 1}-06-01`, `${Y + 1}-06-02`, '', v, 'nope')).status === 401 && (await count()) === 0);
  const back = await submit(personal, `${Y + 1}-06-05`, `${Y + 1}-06-01`);
  check('end before start shown on Last day', back.body.response_action === 'errors' && /on or after/.test(back.body.errors.end), JSON.stringify(back.body));
  const big = await submit(personal, `${Y + 1}-06-01`, `${Y + 1}-06-11`);
  const warnText = big.body.view?.blocks[0].text.text;
  check('over balance -> warning, not sent', big.body.response_action === 'push' && /takes you 1 day over your Personal Leave balance/.test(warnText) && /10 days left before/.test(warnText) && (await count()) === 0, JSON.stringify(big.body));
  const good = await submit(personal, `${Y + 1}-06-01`, `${Y + 1}-06-03`, '  Family <visit>  ');
  check('sent -> confirmation', good.body.response_action === 'update' && /sent for approval/.test(good.body.view.blocks[0].text.text));
  const row = (await db.query('SELECT * FROM leave_requests')).rows;
  check('request stored for the right person', row.length === 1 && row[0].user_id === emp && Number(row[0].days_requested) === 3 && row[0].status === 'pending' && row[0].reason === 'Family <visit>');
  await until(() => posted.length >= 2);
  check('approver asked with buttons', posted.some((p) => p.channel === 'U_ann@x.test' && p.blocks?.some((b) => b.type === 'actions') && /&lt;visit&gt;/.test(p.text)));
  check('employee told', posted.some((p) => p.channel === 'U_eve@x.test' && /was sent to Ann/.test(p.text)));
  await click('ann@x.test', 'leave_approve', row[0].id);
  await until(() => updated.length);
  check('approve button works on it', (await status(row[0].id)) === 'approved');
  check('sick leave from Slack', (await submit(sick, `${Y}-12-30`, `${Y}-12-30`)).body.response_action === 'update');

  views.length = 0;
  await signed('/api/slack/actions', { payload: JSON.stringify({ type: 'shortcut', callback_id: 'request_leave', trigger_id: 't2', user: { id: 'U_eve@x.test' } }) });
  await until(() => views.length);
  check('shortcut opens form with updated balance', !!views[0]?.view.submit && views[0].view.blocks.at(-1).elements[0].text.includes(`${Y + 1}*  Personal Leave: 7`), JSON.stringify(views[0]?.view.blocks.at(-1)));
  views.length = 0; await cmd('stranger@x.test'); await until(() => views.length);
  check('stranger gets explanation, no form', /linked/.test(views[0]?.view.blocks[0].text.text) && !views[0].view.submit);
  await cmd('eve@x.test', { trigger_id: 'expired' }); await until(() => ephemeral.length);
  check('failed open is explained', /could not be opened/.test(ephemeral.at(-1)?.text));

  // Over the balance
  const confirm = async (view) => (await (await signed('/api/slack/actions', { payload: JSON.stringify({ type: 'view_submission', user: { id: 'U_eve@x.test' }, view: { callback_id: view.callback_id, private_metadata: view.private_metadata } }) })).json());
  posted.length = 0; updated.length = 0;
  const before = await count();
  const over = await submit(personal, `${Y + 1}-08-01`, `${Y + 1}-08-09`, 'Long "trip"'); // 7 left, 9 asked
  check('confirm view has Send anyway', over.body.view?.submit.text === 'Send anyway' && over.body.view.callback_id === 'leave_request_confirm');
  const sent = await confirm(over.body.view);
  check('send anyway -> sent, closes all', /sent for approval/.test(sent.view?.blocks[0].text.text) && sent.view.clear_on_close === true && (await count()) === before + 1, JSON.stringify(sent));
  await until(() => posted.length >= 2);
  const toAnn = posted.find((p) => p.channel === 'U_ann@x.test'), toEve = posted.find((p) => p.channel === 'U_eve@x.test');
  check('approver DM warns', /:warning: This takes Eve Employee 2 days over their/.test(toAnn?.blocks[0].text.text), toAnn?.text);
  check('requester DM warns', /:warning: This takes you 2 days over your/.test(toEve?.text), toEve?.text);
  const overId = (await db.query('SELECT max(id) m FROM leave_requests')).rows[0].m;
  const eve = await login('eve@x.test'), ann = await login('ann@x.test');
  const get = async (tok, path) => (await J(tok, 'GET', path)).json();
  check('team page warns', /Eve Employee 2 days over/.test((await get(ann, '/api/requests/team')).find((r) => r.id === overId)?.balanceWarning));
  const mine = await get(eve, '/api/requests/mine');
  check('my requests warns only that one', /you 2 days over/.test(mine.find((r) => r.id === overId)?.balanceWarning) && mine.filter((r) => r.balanceWarning).length === 1);
  const q = (type, a, b, id) => get(eve, `/api/requests/balance-warning?leaveTypeId=${type}&startDate=${a}&endDate=${b}${id ? '&requestId=' + id : ''}`);
  const w = await q(personal, `${Y + 1}-09-01`, `${Y + 1}-09-01`);
  check('pending counts for the next one', /3 days over.*already 2 days over.*counting other requests/.test(w.warning), w.warning);
  check('fits in this year -> none', (await q(personal, `${Y}-12-01`, `${Y}-12-02`)).warning === null);
  check('unlimited -> none', (await q(sick, `${Y}-01-01`, `${Y}-12-02`)).warning === null);
  check('editing ignores itself', (await q(personal, `${Y + 1}-08-01`, `${Y + 1}-08-07`, overId)).warning === null);
  check('bad query -> 400', (await J(eve, 'GET', '/api/requests/balance-warning?leaveTypeId=x')).status === 400);
  await click('ann@x.test', 'leave_approve', overId);
  await until(() => updated.length && posted.length >= 3);
  check('over-balance approval works', (await status(overId)) === 'approved');
  check('outcome says balance is over', /Approved.*\n:warning: Their Personal Leave balance for \d+ is now 2 days over/.test(updated[0]?.text), updated[0]?.text);
  check('employee told where it stands', /approved.*\n:warning: Your Personal Leave.*2 days over/.test(posted.at(-1)?.text), posted.at(-1)?.text);
  const eb = (await get(eve, `/api/users/${emp}/balances?year=${Y + 1}`)).find((b) => b.leaveTypeId === personal);
  check('used 12 of 10', Number(eb.usedDays) === 12);
  const put = await J(eve, 'PUT', `/api/requests/${overId}`, { leaveTypeId: personal, startDate: `${Y + 1}-08-01`, endDate: `${Y + 1}-08-20` });
  check('edit further over allowed', put.status === 200 && (await status(overId)) === 'pending');
  const web = await J(eve, 'POST', '/api/requests', { leaveTypeId: personal, startDate: `${Y}-11-01`, endDate: `${Y}-11-15` });
  const webId = (await web.json()).id;
  check('web request over allowed', web.status === 201);
  check('web approval over allowed', (await J(ann, 'PUT', `/api/requests/${webId}/decide`, { status: 'approved' })).status === 200);
  const far = await J(eve, 'POST', '/api/requests', { leaveTypeId: personal, startDate: `${Y + 4}-01-01`, endDate: `${Y + 4}-01-02` });
  check('year without a balance refused', far.status === 400 && /only be requested for/.test((await far.json()).error));

  // Forgiving overdrawn days
  const ottoId = (await db.query(`SELECT id FROM users WHERE email='otto@x.test'`)).rows[0].id;
  const set = (b, tok = adminToken) => J(tok, 'PUT', `/api/users/${ottoId}/balances`, { leaveTypeId: personal, year: Y, allottedDays: 10, ...b });
  const next = async () => { const b = (await (await J(adminToken, 'GET', `/api/users/${ottoId}/balances?year=${Y + 1}`)).json()).find((x) => x.leaveTypeId === personal); return Number(b.allottedDays) + Number(b.carriedOverDays) - Number(b.usedDays); };
  await set({ usedDays: 33 }); check('33 used -> -13', (await next()) === -13);
  await set({ overdraftForgiven: true }); check('forgiven -> 10', (await next()) === 10);
  await set({ usedDays: 20 }); check('stays forgiven after another edit', (await next()) === 10);
  const now = (await db.query('SELECT used_days u FROM leave_balances WHERE user_id=$1 AND leave_type_id=$2 AND year=$3', [ottoId, personal, Y])).rows[0];
  check('this year still shows 20 used', Number(now.u) === 20);
  await set({ overdraftForgiven: false }); check('undo -> 0', (await next()) === 0);
  check('employee cannot forgive', (await set({ overdraftForgiven: true }, await login('otto@x.test'))).status === 403);
});
