// Runs the real server against a throwaway Postgres and a stand-in for Slack, so tests never touch real data or people.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import bcrypt from 'bcryptjs';
import EmbeddedPostgres from 'embedded-postgres';
import pg from 'pg';

const APP = fileURLToPath(new URL('..', import.meta.url));
const SECRET = 'test-signing-secret';

/** Run `tests` with everything started. `port` and the two after it must be free; each file uses its own. */
export async function suite(port, tests) {
  const [PGPORT, SLACKPORT, APIPORT] = [port, port + 1, port + 2];
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaves-test-'));
  const results = [];
  setTimeout(() => {
    console.log(`FAIL ${path.basename(process.argv[1])}: still running after 90 seconds`);
    process.exit(1);
  }, 90000).unref();
  const check = (name, cond, extra = '') => results.push([cond ? 'PASS' : 'FAIL', name, extra]);

  // ---- fake Slack ----
  const opened = [], views = [], posted = [], updated = [], ephemeral = [];
  let tsCounter = 1;
  const slack = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const url = new URL(req.url, 'http://x');
      const json = body ? JSON.parse(body) : {};
      const send = (o) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(o)); };
      if (url.pathname === '/api/users.lookupByEmail') return send({ ok: true, user: { id: 'U_' + url.searchParams.get('email') } });
      // Like real Slack: users.info only reads query/form parameters, never a JSON body.
      if (url.pathname === '/api/users.info') {
        const u = url.searchParams.get('user');
        return send(u ? { ok: true, user: { profile: { email: u.slice(2) } } } : { ok: false, error: 'user_not_found' });
      }
      if (url.pathname === '/api/chat.postMessage') {
        const ts = String(tsCounter++);
        posted.push({ ...json, ts, dmChannel: 'D_' + json.channel });
        return send({ ok: true, channel: 'D_' + json.channel, ts });
      }
      if (url.pathname === '/api/chat.update') { updated.push(json); return send({ ok: true }); }
      if (url.pathname === '/api/views.open') { opened.push(json); return send(json.trigger_id === 'expired' ? { ok: false, error: 'expired_trigger_id' } : { ok: true, view: { id: 'V' + opened.length } }); }
      if (url.pathname === '/api/views.update') { views.push(json); return send({ ok: true }); }
      if (url.pathname === '/respond') { ephemeral.push(json); return send({ ok: true }); }
      send({ ok: false, error: 'unknown_method' });
    });
  });
  await new Promise((r) => slack.listen(SLACKPORT, r));

  // ---- database ----
  const epg = new EmbeddedPostgres({ databaseDir: dataDir, user: 'u', password: 'p', port: PGPORT, persistent: true, onLog: () => {}, onError: () => {} });
  await epg.initialise();
  await epg.start();
  await epg.createDatabase('leaves');
  const env = {
    ...process.env,
    DATABASE_URL: `postgresql://u:p@localhost:${PGPORT}/leaves`,
    SLACK_BASE_URL: `http://localhost:${SLACKPORT}`,
    SLACK_BOT_TOKEN: 'xoxb-test',
    SLACK_SIGNING_SECRET: SECRET,
    JWT_SECRET: 'test-jwt',
    PORT: String(APIPORT),
    APP_URL: 'https://leaves.example',
    NODE_ENV: 'test',
  };
  execFileSync('node', ['src/migrate.js'], { cwd: APP, env, stdio: 'pipe' });
  execFileSync('node', ['src/seed.js'], { cwd: APP, env, stdio: 'pipe' });

  const db = new pg.Pool({ connectionString: env.DATABASE_URL });
    db.on('error', () => {}); // a test may drop connections on purpose
  const hash = await bcrypt.hash('pw', 4);
  const mk = async (name, email) =>
    (await db.query(`INSERT INTO users (name,email,password_hash,role) VALUES ($1,$2,$3,'employee') RETURNING id`, [name, email, hash])).rows[0].id;
  const approver = await mk('Ann Approver', 'ann@x.test');
  const emp = await mk('Eve Employee', 'eve@x.test');
  await mk('Otto Outsider', 'otto@x.test');
  const team = (await db.query(`INSERT INTO teams (name) VALUES ('Ops') RETURNING id`)).rows[0].id;
  await db.query('INSERT INTO team_approvers VALUES ($1,$2)', [team, approver]);
  await db.query('UPDATE users SET team_id=$1 WHERE id=$2', [team, emp]);
  const sick = (await db.query(`SELECT id FROM leave_types WHERE is_unlimited LIMIT 1`)).rows[0].id;

  // ---- server ----
  const server = spawn('node', ['src/index.js'], { cwd: APP, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let serverLog = '';
  server.stdout.on('data', (d) => (serverLog += d));
  server.stderr.on('data', (d) => (serverLog += d));
  const base = `http://localhost:${APIPORT}`;
  for (let i = 0; i < 50; i++) { try { await fetch(base + '/api/health'); break; } catch { await new Promise((r) => setTimeout(r, 200)); } }
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  const login = async (email) => (await (await fetch(base + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password: 'pw' }) })).json()).token;
  const newRequest = async (start) => {
    const token = await login('eve@x.test');
    const r = await fetch(base + '/api/requests', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ leaveTypeId: sick, startDate: start, endDate: start, reason: 'Dentist' }) });
    return (await r.json()).id;
  };
  const click = async (slackUserEmail, actionId, requestId, { secret = SECRET, ts = Math.floor(Date.now() / 1000) } = {}) => {
    const payload = { type: 'block_actions', user: { id: 'U_' + slackUserEmail }, response_url: `http://localhost:${SLACKPORT}/respond`, actions: [{ action_id: actionId, value: String(requestId) }] };
    const body = 'payload=' + encodeURIComponent(JSON.stringify(payload));
    const sig = 'v0=' + crypto.createHmac('sha256', secret).update(`v0:${ts}:${body}`).digest('hex');
    const r = await fetch(base + '/api/slack/actions', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Slack-Request-Timestamp': String(ts), 'X-Slack-Signature': sig }, body });
    return r.status;
  };
  const status = async (id) => (await db.query('SELECT status FROM leave_requests WHERE id=$1', [id])).rows[0].status;


  try {
    await tests({
      check, db, epg, env, server, base, wait, login, newRequest, click, status, sick, emp, approver, team,
      opened, views, posted, updated, ephemeral, SECRET, SLACKPORT, serverLog: () => serverLog,
    });
  } catch (err) {
    check('finished without an error', false, err.stack);
  } finally {
    for (const [result, name, extra] of results) if (result === 'FAIL') console.log('FAIL', name, extra);
    const failed = results.filter(([result]) => result === 'FAIL').length;
    console.log(`${path.basename(process.argv[1])}: ${results.length - failed}/${results.length} passed`);
    if (failed) console.log(`--- server log ---\n${serverLog.slice(-3000)}`);
    server.kill();
    await db.end();
    await epg.stop();
    slack.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
    process.exit(failed ? 1 : 0);
  }
}
