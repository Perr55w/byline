// Passion contract v1 (/passion/v1/{manifest,summary,facts}): bearer-token auth from a direct loopback peer only,
// the Host allow-list, schema validation against the copied Passion schemas, cursor paging, and privacy (no contact
// names, emails, private notes, anything about do-not-contact people, or non-public experiences in any response).
// Every name and note below is fictional test data.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { validate } from './fixtures/passion-contract/validate.js';

const PORT = 4387, OFF_PORT = 4388, TOKEN = 'test-contract-token-not-a-secret';
const servers = [];
async function boot(port, env = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'byline-passion-'));
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server.js'], {
    env: { ...process.env, PORT: String(port), BYLINE_DATA_DIR: dataDir, BYLINE_PASSWORD: '', BYLINE_TOTP_SECRET: '', BYLINE_PUBLIC_URL: '', BYLINE_ALLOWED_ORIGINS: '',
      ANTHROPIC_API_KEY: '', NTFY_TOPIC: '', OLLAMA_HOST: 'http://127.0.0.1:9', PASSION_CONTRACT_TOKEN: '', ...env },
    stdio: process.env.SEC_DEBUG ? 'inherit' : 'ignore'
  });
  servers.push({ child, dataDir });
  for (let i = 0; i < 100; i++) { try { await fetch(`http://127.0.0.1:${port}/api/health`); break; } catch { await new Promise(r => setTimeout(r, 100)); } }
  return dataDir;
}

// node:http rather than fetch, so the Host header and the peer address are exactly what the test says.
function call(p, { port = PORT, method = 'GET', headers = {}, token = TOKEN, address = '127.0.0.1' } = {}) {
  return new Promise((resolve, reject) => {
    const h = { Host: `127.0.0.1:${port}`, ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers };
    const req = http.request({ host: address, port, path: p, method, headers: h }, (res) => {
      let text = ''; res.setEncoding('utf8');
      res.on('data', c => { text += c; });
      res.on('end', () => { let data = null; try { data = JSON.parse(text); } catch { data = text; } resolve({ status: res.statusCode, headers: res.headers, text, data }); });
    });
    req.on('error', reject);
    req.end();
  });
}

// Fictional addresses on the reserved .invalid domain, assembled so no address-shaped literal sits in the repo.
const mail = (user) => [user, 'example.invalid'].join('@');
const SECRETS = ['Quillon Fictive', mail('quillon'), 'PRIVNOTE-7Q2', 'Dorrit Nocontact', mail('dorrit'), 'DNCNOTE-4K9',
  'DNC-OUTREACH-BODY-3H1', 'OUTREACH-BODY-8M5', 'NONPUBLIC-EXP-5W8', 'POST-BODY-2P6', 'POST-TITLE-6R3'];

let dataDir;
before(async () => {
  dataDir = await boot(PORT, { PASSION_CONTRACT_TOKEN: TOKEN });
  await boot(OFF_PORT);
  // Seed straight into the server's database (the schema exists once it answers). Settings: UTC, Mon/Wed/Fri, goal 3.
  const d = new DatabaseSync(path.join(dataDir, 'byline.db'));
  const set = (k, v) => d.prepare('INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(k, JSON.stringify(v));
  set('timezone', 'UTC'); set('posting_days', ['Mon', 'Wed', 'Fri']); set('outreach_goal_per_week', 3);
  const contact = (name, email, dnc, note, next) => Number(d.prepare('INSERT INTO contacts(name, email, dnc, private_note, next_step, next_date) VALUES(?,?,?,?,?,?)')
    .run(name, email, dnc, note, `Follow up with ${name}`, next).lastInsertRowid);
  const ok = contact('Quillon Fictive', mail('quillon'), 0, 'PRIVNOTE-7Q2', '2026-12-03');
  const dnc = contact('Dorrit Nocontact', mail('dorrit'), 1, 'DNCNOTE-4K9', '2026-12-01');
  const out = (cid, body, sentAt) => d.prepare("INSERT INTO outreach(contact_id, channel, body, recipient, status, sent_at) VALUES(?,?,?,?, 'sent', ?)").run(cid, 'email', body, mail('x'), sentAt);
  out(ok, 'OUTREACH-BODY-8M5', '2026-12-01T14:00:00.000Z');
  out(ok, 'OUTREACH-BODY-8M5', '2026-12-02T16:30:00.000Z');
  out(ok, 'OUTREACH-BODY-8M5', '2026-12-02T16:30:00.000Z'); // same instant: paging must never split a tie
  out(dnc, 'DNC-OUTREACH-BODY-3H1', '2026-12-01T15:00:00.000Z');
  d.prepare("INSERT INTO outreach(contact_id, channel, body, status) VALUES(?, 'email', 'OUTREACH-BODY-8M5', 'draft')").run(ok);
  d.prepare('INSERT INTO experiences(text, public_ok) VALUES(?, 0)').run('NONPUBLIC-EXP-5W8');
  const draft = (status, publishedAt, planned) => d.prepare('INSERT INTO drafts(channel, title, status, sections_json, published_at, planned_date) VALUES(?,?,?,?,?,?)')
    .run('linkedin', 'POST-TITLE-6R3', status, JSON.stringify([{ text: 'POST-BODY-2P6' }]), publishedAt, planned);
  draft('published', '2026-11-30T15:00:00.000Z', null);  // this week (Mon)
  draft('published', '2026-11-18', null);                 // marked published by hand with a bare date
  draft('draft', null, null);
  draft('in_review', null, '2026-12-04');
  draft('archived', null, null);
  d.close();
});
after(() => { for (const s of servers) { s.child.kill(); fs.rmSync(s.dataDir, { recursive: true, force: true }); } });

test('auth: no token 401, wrong token 401, right token 200', async () => {
  const none = await call('/passion/v1/manifest', { token: null });
  assert.equal(none.status, 401);
  assert.match(String(none.headers['www-authenticate']), /Bearer/);
  assert.equal((await call('/passion/v1/manifest', { token: 'wrong' })).status, 401);
  assert.equal((await call('/passion/v1/manifest', { token: TOKEN + 'x' })).status, 401);
  assert.equal((await call('/passion/v1/manifest', { headers: { Authorization: TOKEN } })).status, 401, 'the Bearer scheme is required');
  const okRes = await call('/passion/v1/manifest');
  assert.equal(okRes.status, 200);
  assert.equal(okRes.headers['cache-control'], 'no-store');
  assert.match(okRes.headers['content-type'], /application\/json/);
});

test('local only: proxied requests and foreign Hosts get 403 even with the right token', async () => {
  for (const h of ['x-forwarded-for', 'x-forwarded-host', 'forwarded', 'x-real-ip', 'cf-connecting-ip', 'tailscale-user-login'])
    assert.equal((await call('/passion/v1/summary', { headers: { [h]: '203.0.113.9' } })).status, 403, h);
  for (const host of ['evil.example', `evil.example:${PORT}`, 'byline.tailnet.ts.net', `127.0.0.1:${PORT + 1}`, '127.0.0.1', `localhost.evil.example:${PORT}`])
    assert.equal((await call('/passion/v1/manifest', { headers: { Host: host } })).status, 403, host);
  assert.equal((await call('/passion/v1/manifest', { headers: { Host: `localhost:${PORT}` } })).status, 200);
  assert.equal((await call('/passion/v1/manifest', { headers: { Host: `LOCALHOST:${PORT}` } })).status, 200);
});

test('local only: a peer on the network gets 403 even with the right token and a loopback Host', async (t) => {
  const lan = Object.values(os.networkInterfaces()).flat().find(i => i && i.family === 'IPv4' && !i.internal)?.address;
  if (!lan) return t.skip('no non-loopback IPv4 interface on this machine');
  const port = 4389;
  await boot(port, { PASSION_CONTRACT_TOKEN: TOKEN, HOST: '0.0.0.0' });
  assert.equal((await call('/passion/v1/manifest', { port })).status, 200, 'loopback peer');
  assert.equal((await call('/passion/v1/manifest', { port, address: lan })).status, 403, `peer ${lan}`);
});

test('GET only; unknown contract paths are 404', async () => {
  for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) assert.equal((await call('/passion/v1/summary', { method })).status, 405, method);
  assert.equal((await call('/passion/v1/nothing')).status, 404);
  assert.equal((await call('/passion/v1')).status, 404);
});

test('token unset: the whole prefix is 404 (feature off)', async () => {
  for (const p of ['/passion/v1/manifest', '/passion/v1/summary', '/passion/v1/facts', '/passion/v1/other'])
    assert.equal((await call(p, { port: OFF_PORT, token: 'anything' })).status, 404, p);
  assert.equal((await call('/passion/v1/manifest', { port: OFF_PORT, token: '' })).status, 404);
});

test('manifest validates against the Passion schema', async () => {
  const r = await call('/passion/v1/manifest');
  assert.deepEqual(validate('manifest', r.data), { ok: true }, JSON.stringify(r.data));
  assert.equal(r.data.module, 'byline');
  assert.equal(r.data.contract, '1');
  assert.deepEqual(r.data.areas, ['career']);
});

test('summary validates and reports drafts, posting rhythm, follow-ups and outreach', async () => {
  const r = await call('/passion/v1/summary?date=2026-12-04');
  assert.equal(r.status, 200);
  assert.deepEqual(validate('summary', r.data), { ok: true }, JSON.stringify(r.data));
  const tile = (id) => r.data.tiles.find(t => t.id === id);
  assert.equal(tile('drafts-draft').value, 1);
  assert.equal(tile('drafts-in_review').value, 1);
  assert.equal(tile('posts-week').value, 1);
  assert.equal(tile('posts-week').of, 3);
  assert.equal(tile('followups-due').value, 1, 'the do-not-contact follow-up is not counted');
  assert.equal(tile('outreach-week').value, 3, 'outreach to the do-not-contact person is not counted');
  assert.equal(tile('outreach-week').of, 3);
  assert.deepEqual(r.data.weekly, { target: 3, done: 1, unit: 'posts' });
  assert.ok(r.data.due.some(x => x.id === 'followups' && x.date === '2026-12-04' && /1 follow-up due/.test(x.label)), JSON.stringify(r.data.due));
  assert.ok(r.data.due.some(x => x.id === 'planned-posts' && /1 post planned/.test(x.label)));
  const risk = r.data.risks.find(x => x.id === 'posting-rhythm');
  assert.ok(risk, 'one post on two past posting days is a slip');
  assert.equal(risk.level, 'at_risk');
  for (const t of r.data.tiles) assert.ok(!t.href || t.href.startsWith('/#/'), t.href); // relative: the hub resolves it
  for (const d of r.data.due) assert.ok(!d.href || d.href.startsWith('/#/'), d.href);
  // 12-hour copy: no 24-hour clock times anywhere in the text.
  assert.doesNotMatch(JSON.stringify([r.data.tiles, r.data.due, r.data.risks]), /\b([01]\d|2[0-3]):[0-5]\d\b/);
  // On track: the Monday post covers Monday, so Tuesday has no risk.
  const tue = await call('/passion/v1/summary?date=2026-12-01');
  assert.deepEqual(validate('summary', tue.data), { ok: true });
  assert.equal(tue.data.risks.length, 0, JSON.stringify(tue.data.risks));
  assert.equal((await call('/passion/v1/summary?date=12/04/2026')).status, 400);
  assert.deepEqual(validate('summary', (await call('/passion/v1/summary')).data), { ok: true }, 'date defaults to today');
});

test('facts validate, carry only date/platform/count, and page with since/next', async () => {
  const r = await call('/passion/v1/facts');
  assert.equal(r.status, 200);
  assert.deepEqual(validate('facts', r.data), { ok: true }, JSON.stringify(r.data));
  const posts = r.data.facts.filter(f => f.kind === 'post.published');
  const sends = r.data.facts.filter(f => f.kind === 'outreach.sent');
  assert.equal(posts.length, 2);
  assert.deepEqual(posts.map(f => f.at), ['2026-11-18', '2026-11-30T15:00:00.000Z']);
  assert.ok(posts.every(f => f.channel === 'linkedin'));
  assert.equal(sends.length, 3, 'three sends to the contact who can be contacted; none to the do-not-contact person');
  assert.ok(sends.every(f => f.value === 1 && !('unit' in f)));
  for (const f of r.data.facts) assert.deepEqual(Object.keys(f).sort(), f.kind === 'post.published' ? ['at', 'channel', 'id', 'kind'] : ['at', 'id', 'kind', 'value']);
  const order = r.data.facts.map(f => Date.parse(f.at));
  assert.deepEqual(order, [...order].sort((a, b) => a - b), 'oldest first');
  assert.ok(r.data.next, 'next is always returned');

  // since is exclusive of the cursor it names; a bare date means "from the start of that day".
  const later = await call(`/passion/v1/facts?since=${encodeURIComponent('2026-11-30T15:00:00.000Z')}`);
  assert.deepEqual(later.data.facts.map(f => f.kind), ['outreach.sent', 'outreach.sent', 'outreach.sent']);
  assert.equal((await call('/passion/v1/facts?since=2026-11-18')).data.facts.length, 5);
  assert.equal((await call('/passion/v1/facts?since=2026-12-01T10:00:00-05:00')).data.facts.length, 2, 'offsets are honoured');
  assert.equal((await call('/passion/v1/facts?since=yesterday')).status, 400);
  assert.equal((await call('/passion/v1/facts?limit=0')).status, 400);

  // Paging like the hub does: pass next back as since until a page is empty and next stops moving.
  const seen = []; let since = null;
  for (let i = 0; i < 10; i++) {
    const page = await call(`/passion/v1/facts?limit=1${since ? `&since=${encodeURIComponent(since)}` : ''}`);
    assert.deepEqual(validate('facts', page.data), { ok: true });
    seen.push(...page.data.facts.map(f => f.id));
    if (!page.data.facts.length) { assert.equal(page.data.next, since, 'an empty page repeats the cursor'); break; }
    if (page.data.facts.length > 1) assert.equal(new Set(page.data.facts.map(f => f.at)).size, 1, 'only a tie may overflow the limit');
    since = page.data.next;
  }
  assert.deepEqual(seen, r.data.facts.map(f => f.id), 'every fact exactly once, in order');
});

test('privacy: no contact names, emails, private notes, do-not-contact data, bodies or non-public experiences', async () => {
  const bodies = [];
  for (const p of ['/passion/v1/manifest', '/passion/v1/summary', '/passion/v1/summary?date=2026-12-04', '/passion/v1/summary?date=2026-12-01',
    '/passion/v1/facts', '/passion/v1/facts?since=2026-01-01', '/passion/v1/facts?limit=1']) bodies.push((await call(p)).text);
  const all = bodies.join('\n');
  for (const s of SECRETS) assert.ok(!all.toLowerCase().includes(s.toLowerCase()), `"${s}" leaked into a contract response`);
  assert.doesNotMatch(all, /@example\.invalid/);
});

test('read-only: the contract never changes the database', async () => {
  const d = new DatabaseSync(path.join(dataDir, 'byline.db'), { readOnly: true });
  const snap = () => d.prepare("SELECT (SELECT COUNT(*) FROM settings) s, (SELECT group_concat(key || '=' || value) FROM settings) sv, (SELECT COUNT(*) FROM drafts) dr, (SELECT COUNT(*) FROM outreach) o, (SELECT COUNT(*) FROM contacts) c").get();
  const before = { ...snap() };
  for (const p of ['/passion/v1/manifest', '/passion/v1/summary', '/passion/v1/facts']) await call(p);
  assert.deepEqual({ ...snap() }, before);
  d.close();
});
