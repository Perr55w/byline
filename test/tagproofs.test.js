// Tag skill proofs (B4): Byline reads verified skills from Tag's contract (GET /passion/v1/facts) and lets the owner
// turn one into a non-public experience. Tag is a small fake HTTP server here, never the real app.
//
// The fake mirrors Tag's contract code (Tag repo, branch phase-7-contract, tag/web/routes/passionroute.py):
// - fact shapes: skill.cold_pass {id, kind, at, topic} (:182-197), skill.mastered (:200-256), review.due
//   {topic, due} (:259-288) and build.minutes {value, unit, week} (:291-317); `at` is a local date;
// - order (at, id) (:320-328); `since` as `c1.<day>` is inclusive (:331-361);
// - page_facts (:371-390): whole days, `limit` is soft, `next` = `c1.<last day>`, no `next` on the last page;
// - auth (tag/web/security.py:79-98): missing or wrong bearer token is 401.
// Every topic slug below is fictional Demo data (demo-*), and no score, attempt or note appears anywhere.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { validate } from './fixtures/passion-contract/validate.js';

process.env.BYLINE_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'byline-tag-'));
const TOKEN = 'demo-tag-contract-token-0123456789abcdef'; // 40 characters, test only
let T, db, passion, R = {};

// ----- the fake Tag -----
const FACTS = [
  { id: 'skill.cold_pass:11', kind: 'skill.cold_pass', at: '2026-11-28', topic: 'demo-sql-window-functions' },
  { id: 'review.due:demo-widget-joins:2026-11-28:2026-11-28', kind: 'review.due', at: '2026-11-28', topic: 'demo-widget-joins', due: '2026-11-28' },
  { id: 'skill.mastered:demo-pandas-groupby:12', kind: 'skill.mastered', at: '2026-11-30', topic: 'demo-pandas-groupby' },
  { id: 'build.minutes:2026-W49', kind: 'build.minutes', at: '2026-11-30', value: 45, unit: 'minutes', week: '2026-W49' },
  { id: 'skill.cold_pass:14', kind: 'skill.cold_pass', at: '2026-12-02', topic: 'demo-gizmo-pivots', score: 0.93, notes: 'DEMO-NOTE-SHOULD-NOT-LEAK' },
  { id: 'skill.cold_pass:15', kind: 'skill.cold_pass', at: '2026-12-04', topic: 'demo-sql-window-functions' }
].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

// passionroute.py page_facts (:371-390), line for line.
function pageFacts(items, limit, sinceDay) {
  const page = []; let i = 0;
  while (i < items.length) {
    const day = items[i].at;
    while (i < items.length && items[i].at === day) page.push(items[i++]);
    if (page.length >= limit && day !== sinceDay) break;
  }
  return i >= items.length ? { page, next: null } : { page, next: `c1.${page[page.length - 1].at}` };
}

const fake = { mode: 'ok', facts: FACTS, limit: 1, requests: [] };
let tagServer, tagUrl;
before(async () => {
  tagServer = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (fake.mode === 'slow') { setTimeout(() => { fake.mode = 'ok'; tagServer.emit('request', req, res); }, 300); return; } // answered once, after a delay
    fake.requests.push({ path: u.pathname, since: u.searchParams.get('since'), auth: req.headers.authorization, method: req.method });
    if (fake.mode === 'hang') return; // never answers: the client's timeout must fire
    if (fake.mode === 'html') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end('<!doctype html><p>not json</p>'); }
    if (fake.mode === 'huge') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ facts: [], pad: 'x'.repeat(3e6) })); }
    if (req.headers.authorization !== `Bearer ${TOKEN}`) { res.writeHead(401, { 'Content-Type': 'application/json' }); return res.end('{"detail":"Missing or wrong contract token."}'); }
    if (u.pathname !== '/passion/v1/facts') { res.writeHead(404); return res.end('{}'); }
    const since = u.searchParams.get('since');
    const sinceDay = since ? since.replace(/^c1\./, '') : null;
    const items = sinceDay ? fake.facts.filter(f => f.at >= sinceDay) : fake.facts;
    const { page, next } = pageFacts(items, Number(u.searchParams.get('limit')) || fake.limit, sinceDay);
    const body = { facts: page, ...(next ? { next: fake.mode === 'c2' ? next.replace(/^c1\./, 'c2.') : next } : {}) };
    res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body));
  }).listen(0, '127.0.0.1');
  await new Promise(r => tagServer.once('listening', r));
  tagUrl = `http://127.0.0.1:${tagServer.address().port}`;

  db = await import('../src/db.js');
  T = await import('../src/tagproofs.js');
  passion = await import('../src/passion.js');
  const { registerCareer } = await import('../src/routes/career.js');
  registerCareer((m, p, h) => { R[`${m} ${p}`] = h; });
});
after(() => { tagServer.close(); tagServer.closeAllConnections?.(); });

const env = (o = {}) => ({ BYLINE_TAG_URL: tagUrl, BYLINE_TAG_TOKEN: TOKEN, ...o });
const reset = () => { db.run('DELETE FROM skill_proofs'); db.run("DELETE FROM settings WHERE key IN ('tag_cursor', 'tag_status')"); db.run('DELETE FROM experiences'); fake.mode = 'ok'; fake.facts = FACTS; fake.limit = 1; fake.requests = []; };
const call = (key, params = {}, body = {}) => R[key]({ params, body, query: {}, req: { headers: {} } });

test('the fake Tag answers validate against the Passion facts schema', async () => {
  for (const since of [null, 'c1.2026-11-28', 'c1.2026-12-02']) {
    const items = since ? FACTS.filter(f => f.at >= since.slice(3)) : FACTS;
    const { page, next } = pageFacts(items, 1, since?.slice(3) ?? null);
    assert.deepEqual(validate('facts', { facts: page, ...(next ? { next } : {}) }), { ok: true });
  }
});

test('off when unset: no request is made and nothing shows', async () => {
  reset();
  for (const e of [{}, { BYLINE_TAG_URL: tagUrl }, { BYLINE_TAG_TOKEN: TOKEN }, { BYLINE_TAG_URL: '', BYLINE_TAG_TOKEN: '' }]) {
    assert.equal(T.tagConfig(e), null, JSON.stringify(Object.keys(e)));
    const r = await T.checkTag({ env: e });
    assert.equal(r.ran, false);
    assert.equal(T.proofsView({ env: e }).enabled, false);
    assert.deepEqual(T.proofsView({ env: e }).proofs, []);
  }
  assert.equal(fake.requests.length, 0);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM skill_proofs').n, 0);
  assert.equal(await T.checkTagIfDue({ env: {} }), null, 'the scheduler hook does nothing when off');
});

test('misconfigured: a short token or a non-local URL is recorded, never sent', async () => {
  reset();
  let r = await T.checkTag({ env: env({ BYLINE_TAG_TOKEN: 'short' }) });
  assert.equal(r.ok, false); assert.match(r.error, /32/);
  r = await T.checkTag({ env: env({ BYLINE_TAG_URL: 'http://tag.example.com:8765' }) });
  assert.equal(r.ok, false); assert.match(r.error, /127\.0\.0\.1|localhost/);
  r = await T.checkTag({ env: env({ BYLINE_TAG_URL: 'https://127.0.0.1:8765' }) });
  assert.equal(r.ok, false);
  assert.equal(fake.requests.length, 0);
});

test('paging follows c1 cursors across several pages, stops when next is absent, and keeps only skill facts', async () => {
  reset();
  const r = await T.checkTag({ env: env(), limit: 1 });
  assert.equal(r.ok, true, r.error);
  // pages at limit 1: [11-28 x2] next c1.11-28 -> [11-28 x2, 11-30 x2] next c1.11-30 -> [11-30 x2, 12-02] ... -> last page has no next
  assert.ok(fake.requests.length >= 4, `several pages (${fake.requests.length})`);
  assert.equal(fake.requests[0].since, null);
  for (let i = 1; i < fake.requests.length; i++) assert.match(fake.requests[i].since, /^c1\.\d{4}-\d{2}-\d{2}$/, 'the next cursor is passed back verbatim');
  assert.ok(fake.requests.every(q => q.method === 'GET' && q.path === '/passion/v1/facts' && q.auth === `Bearer ${TOKEN}`));
  const rows = db.all('SELECT * FROM skill_proofs ORDER BY at, fact_id');
  assert.deepEqual(rows.map(x => [x.fact_id, x.kind, x.topic, x.at]), [
    ['skill.cold_pass:11', 'skill.cold_pass', 'demo-sql-window-functions', '2026-11-28'],
    ['skill.mastered:demo-pandas-groupby:12', 'skill.mastered', 'demo-pandas-groupby', '2026-11-30'],
    ['skill.cold_pass:14', 'skill.cold_pass', 'demo-gizmo-pivots', '2026-12-02'],
    ['skill.cold_pass:15', 'skill.cold_pass', 'demo-sql-window-functions', '2026-12-04']]);
  assert.deepEqual(Object.keys(rows[0]).sort(), ['at', 'fact_id', 'kind', 'seen_at', 'topic', 'used_experience_id']);
  assert.ok(rows.every(x => x.used_experience_id === null && x.seen_at));
  // the stored cursor resumes from the newest day (inclusive), so the next poll does not re-read the history
  assert.equal(db.getSettings().tag_cursor, 'c1.2026-12-04');
  assert.equal(db.getSettings().tag_status.ok, true);
  fake.requests = [];
  await T.checkTag({ env: env(), limit: 1 });
  assert.equal(fake.requests[0].since, 'c1.2026-12-04');
  assert.equal(fake.requests.length, 1);
});

test('unknown kinds and fields are dropped; nothing else from Tag is stored', async () => {
  reset();
  assert.deepEqual(T.keepFact({ id: 'skill.cold_pass:14', kind: 'skill.cold_pass', at: '2026-12-02', topic: 'demo-gizmo-pivots', score: 0.93, notes: 'x' }),
    { id: 'skill.cold_pass:14', kind: 'skill.cold_pass', at: '2026-12-02', topic: 'demo-gizmo-pivots' });
  for (const bad of [
    { id: 'review.due:x', kind: 'review.due', at: '2026-12-02', topic: 'demo-x' },
    { id: 'b', kind: 'build.minutes', at: '2026-12-02', value: 3 },
    { id: 'r', kind: 'rubric.score', at: '2026-12-02', topic: 'demo-x' },
    { id: '', kind: 'skill.cold_pass', at: '2026-12-02', topic: 'demo-x' },
    { id: 'n', kind: 'skill.cold_pass', at: 'yesterday', topic: 'demo-x' },
    { id: 'n', kind: 'skill.cold_pass', at: '2026-12-02', topic: 'Not A Slug <b>' },
    { id: 'n', kind: 'skill.cold_pass', at: '2026-12-02' },
    null, 'skill.cold_pass']) assert.equal(T.keepFact(bad), null, JSON.stringify(bad));
  await T.checkTag({ env: env() });
  const dump = JSON.stringify(db.all('SELECT * FROM skill_proofs'));
  assert.doesNotMatch(dump, /review\.due|build\.minutes|demo-widget-joins|0\.93|DEMO-NOTE/);
});

test('re-sends do not duplicate rows, and a used proof stays used', async () => {
  reset();
  await T.checkTag({ env: env() });
  const n = db.get('SELECT COUNT(*) AS n FROM skill_proofs').n;
  const first = call('POST /api/tag/proofs/:id/use', { id: 'skill.cold_pass:11' }, {});
  db.run("DELETE FROM settings WHERE key = 'tag_cursor'"); // a full re-pull resends every fact
  await T.checkTag({ env: env(), limit: 1 });
  await T.checkTag({ env: env(), limit: 1 });
  assert.equal(db.get('SELECT COUNT(*) AS n FROM skill_proofs').n, n);
  assert.equal(db.get("SELECT used_experience_id FROM skill_proofs WHERE fact_id = 'skill.cold_pass:11'").used_experience_id, first.experience_id);
});

test('a bad token, a timeout, a non-JSON reply or an oversized reply is recorded, never thrown', async () => {
  reset();
  let r = await T.checkTag({ env: env({ BYLINE_TAG_TOKEN: 'x'.repeat(40) }) });
  assert.equal(r.ok, false); assert.match(r.error, /401|token/i);
  assert.equal(db.getSettings().tag_status.ok, false);
  assert.match(db.getSettings().tag_status.error, /401|token/i);

  fake.mode = 'hang';
  const t0 = Date.now();
  r = await T.checkTag({ env: env(), timeoutMs: 300 });
  assert.equal(r.ok, false); assert.match(r.error, /time/i);
  assert.ok(Date.now() - t0 < 3000, 'the timeout fired');

  fake.mode = 'html';
  r = await T.checkTag({ env: env() });
  assert.equal(r.ok, false); assert.match(r.error, /JSON/);

  fake.mode = 'huge';
  r = await T.checkTag({ env: env(), maxBytes: 1e6 });
  assert.equal(r.ok, false); assert.match(r.error, /large|size/i);

  fake.mode = 'ok';
  r = await T.checkTag({ env: env({ BYLINE_TAG_URL: 'http://127.0.0.1:9' }) });
  assert.equal(r.ok, false, 'nothing listening');
  assert.equal(db.get('SELECT COUNT(*) AS n FROM skill_proofs').n, 0);
  assert.equal(db.getSettings().tag_cursor, undefined, 'a failure never moves the cursor');
  // the 24-hour clock never reaches the owner: the error text is plain, the checked time is ISO for the UI to format
  assert.match(db.getSettings().tag_status.checked_at, /^\d{4}-\d{2}-\d{2}T/);
});

test('the scheduler hook polls at most every 30 minutes', async () => {
  reset();
  const t0 = new Date('2026-12-04T15:00:00Z');
  const a = await T.checkTagIfDue({ env: env(), now: t0 });
  assert.equal(a.ok, true);
  const n = fake.requests.length;
  assert.equal(await T.checkTagIfDue({ env: env(), now: new Date(t0.getTime() + 29 * 60e3) }), null);
  assert.equal(fake.requests.length, n);
  assert.equal((await T.checkTagIfDue({ env: env(), now: new Date(t0.getTime() + 30 * 60e3) })).ok, true);
  assert.ok(fake.requests.length > n);
});

test("the scheduler's tick polls Tag (and only when configured)", async () => {
  reset();
  const { tick } = await import('../src/scheduler.js');
  const saved = { u: process.env.BYLINE_TAG_URL, t: process.env.BYLINE_TAG_TOKEN };
  try {
    delete process.env.BYLINE_TAG_URL; delete process.env.BYLINE_TAG_TOKEN;
    await tick({ now: new Date('2026-12-04T15:00:00Z') });
    await new Promise(r => setTimeout(r, 200));
    assert.equal(fake.requests.length, 0);
    Object.assign(process.env, env());
    await tick({ now: new Date('2026-12-04T15:00:00Z') });
    for (let i = 0; i < 50 && !db.getSettings().tag_status; i++) await new Promise(r => setTimeout(r, 50));
    assert.ok(fake.requests.length > 0);
    assert.equal(db.getSettings().tag_status.ok, true);
  } finally {
    if (saved.u === undefined) delete process.env.BYLINE_TAG_URL; else process.env.BYLINE_TAG_URL = saved.u;
    if (saved.t === undefined) delete process.env.BYLINE_TAG_TOKEN; else process.env.BYLINE_TAG_TOKEN = saved.t;
  }
});

test('labels: readable topic words, dates in words, no 24-hour times', () => {
  assert.equal(T.topicWords('demo-sql-window-functions'), 'Demo SQL window functions');
  assert.equal(T.topicWords('sql-window-functions'), 'SQL window functions');
  assert.equal(T.topicWords('pd-groupby'), 'pandas groupby');
  assert.equal(T.topicWords('xl-lookup'), 'Excel lookup');
  assert.equal(T.topicWords('demo-xl-lookup'), 'Demo Excel lookup', 'the Demo label does not hide the prefix');
  const cold = { fact_id: 'a', kind: 'skill.cold_pass', topic: 'demo-sql-window-functions', at: '2026-12-04' };
  const mast = { fact_id: 'b', kind: 'skill.mastered', topic: 'demo-pandas-groupby', at: '2026-11-30' };
  assert.equal(T.proofLabel(cold, { today: '2026-12-04' }), 'Cold check passed · demo-sql-window-functions · Dec 4');
  assert.equal(T.proofLabel(mast, { today: '2026-12-04' }), 'Mastered · demo-pandas-groupby · Nov 30');
  assert.equal(T.proofLabel(mast, { today: '2027-01-03' }), 'Mastered · demo-pandas-groupby · Nov 30, 2026', 'another year is spelled out');
  assert.equal(T.experienceText(cold), 'Verified in practice: passed a cold check on Demo SQL window functions (Dec 4, 2026)');
  assert.equal(T.experienceText(mast), 'Verified in practice: reached mastered on Demo pandas groupby (Nov 30, 2026)');
  assert.doesNotMatch(T.proofLabel(cold) + T.experienceText(mast), /\b([01]\d|2[0-3]):[0-5]\d\b/);
});

test('"Use as experience" creates a non-public experience, links the proof and shows Used', async () => {
  reset();
  await T.checkTag({ env: env() });
  const out = call('POST /api/tag/proofs/:id/use', { id: 'skill.mastered:demo-pandas-groupby:12' }, {});
  const exp = db.get('SELECT * FROM experiences WHERE id = ?', out.experience_id);
  assert.equal(exp.public_ok, 0, 'the owner still decides what goes public');
  assert.equal(exp.text, 'Verified in practice: reached mastered on Demo pandas groupby (Nov 30, 2026)');
  assert.equal(db.get("SELECT used_experience_id FROM skill_proofs WHERE fact_id = 'skill.mastered:demo-pandas-groupby:12'").used_experience_id, exp.id);
  // pressing it twice never makes a second experience
  assert.equal(call('POST /api/tag/proofs/:id/use', { id: 'skill.mastered:demo-pandas-groupby:12' }, {}).experience_id, exp.id);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM experiences').n, 1);
  const view = T.proofsView({ env: env() });
  const row = view.proofs.find(p => p.fact_id === 'skill.mastered:demo-pandas-groupby:12');
  assert.equal(row.used, true);
  assert.equal(view.proofs.filter(p => p.used).length, 1);
  assert.match(row.label, /^Mastered · demo-pandas-groupby · Nov 30/);
  assert.throws(() => call('POST /api/tag/proofs/:id/use', { id: 'nope' }, {}), { status: 404 });
  // deleting the experience frees the proof again
  call('DELETE /api/experiences/:id', { id: exp.id });
  assert.equal(T.proofsView({ env: env() }).proofs.find(p => p.fact_id === row.fact_id).used, false);
});

test('routes: GET lists, POST check runs a check; both stay quiet when Tag is off', async () => {
  reset();
  const saved = { u: process.env.BYLINE_TAG_URL, t: process.env.BYLINE_TAG_TOKEN };
  try {
    delete process.env.BYLINE_TAG_URL; delete process.env.BYLINE_TAG_TOKEN;
    assert.deepEqual(call('GET /api/tag/proofs'), { enabled: false, proofs: [] });
    assert.deepEqual(await call('POST /api/tag/check'), { enabled: false, proofs: [] });
    assert.equal(fake.requests.length, 0);
    Object.assign(process.env, env());
    const v = await call('POST /api/tag/check');
    assert.equal(v.enabled, true);
    assert.equal(v.status.ok, true);
    assert.equal(v.proofs.length, 4);
    assert.equal(v.proofs[0].at, '2026-12-04', 'newest first');
    assert.ok(!JSON.stringify(v).includes(TOKEN), 'the token never reaches the page');
  } finally {
    if (saved.u === undefined) delete process.env.BYLINE_TAG_URL; else process.env.BYLINE_TAG_URL = saved.u;
    if (saved.t === undefined) delete process.env.BYLINE_TAG_TOKEN; else process.env.BYLINE_TAG_TOKEN = saved.t;
  }
});

test("Byline's /passion/v1 output is unchanged: skill proofs never become Byline facts", async () => {
  reset();
  await T.checkTag({ env: env() });
  assert.ok(db.get('SELECT COUNT(*) AS n FROM skill_proofs').n > 0);
  assert.deepEqual(passion.FACT_KINDS, ['post.published', 'outreach.sent']);
  const f = passion.facts({});
  assert.deepEqual(validate('facts', f), { ok: true });
  assert.ok(f.facts.every(x => passion.FACT_KINDS.includes(x.kind)), JSON.stringify(f.facts));
  const s = passion.summary({ date: '2026-12-04' });
  assert.deepEqual(validate('summary', s), { ok: true });
  assert.doesNotMatch(JSON.stringify([f, s]), /skill|demo-|Verified in practice/);
});

test('fix 1: deleting an experience unlinks its proof, so a reused experience id never shows as Used', async () => {
  reset();
  await T.checkTag({ env: env() });
  const fid = 'skill.cold_pass:11';
  const { experience_id } = call('POST /api/tag/proofs/:id/use', { id: fid }, {});
  call('DELETE /api/experiences/:id', { id: experience_id });
  assert.equal(db.get('SELECT used_experience_id FROM skill_proofs WHERE fact_id = ?', fid).used_experience_id, null, 'the link is cleared with the delete');
  call('POST /api/experiences', {}, { text: 'Demo: a hand-written experience', public_ok: false });
  const hand = db.get('SELECT id FROM experiences ORDER BY id DESC LIMIT 1').id;
  assert.equal(hand, experience_id, 'SQLite reused the id (the case this guards)');
  const row = T.proofsView({ env: env() }).proofs.find(p => p.fact_id === fid);
  assert.equal(row.used, false);
  assert.equal(row.experience_id, null);
});

test('fix 2: a next cursor of an unknown version is refused before anything is stored', async () => {
  reset();
  db.setSetting('tag_cursor', 'c1.2026-11-01');
  fake.mode = 'c2';
  const r = await T.checkTag({ env: env(), limit: 1 });
  assert.equal(r.ok, false);
  assert.match(r.error, /unknown cursor version/i);
  assert.match(db.getSettings().tag_status.error, /unknown cursor version/i);
  assert.equal(db.getSettings().tag_cursor, 'c1.2026-11-01', 'the cursor stays where it was');
  assert.equal(db.get('SELECT COUNT(*) AS n FROM skill_proofs').n, 0, 'nothing from that page is stored');
});

test('fix 3: "Check Tag now" during a scheduler poll joins it instead of starting a second check', async () => {
  reset();
  const saved = { u: process.env.BYLINE_TAG_URL, t: process.env.BYLINE_TAG_TOKEN };
  try {
    Object.assign(process.env, env());
    fake.facts = FACTS.slice(0, 1); // one page, so a check is one request
    fake.mode = 'slow';
    const poll = T.checkTagIfDue({ env: env() });
    await new Promise(r => setTimeout(r, 50));
    const click = call('POST /api/tag/check');
    const [a, v] = await Promise.all([poll, click]);
    assert.equal(a.ok, true);
    assert.equal(v.status.ok, true);
    assert.equal(fake.requests.length, 1, 'one check, one request');
    assert.equal(typeof T.checkTagNow, 'function');
  } finally {
    if (saved.u === undefined) delete process.env.BYLINE_TAG_URL; else process.env.BYLINE_TAG_URL = saved.u;
    if (saved.t === undefined) delete process.env.BYLINE_TAG_TOKEN; else process.env.BYLINE_TAG_TOKEN = saved.t;
  }
});

test('fix 4: the list shows one mastered row per topic (stored rows untouched); cold passes are never merged', async () => {
  reset();
  const ins = (id, kind, topic, at) => db.run('INSERT INTO skill_proofs(fact_id, kind, topic, at, seen_at) VALUES(?,?,?,?,?)', id, kind, topic, at, '2026-12-04T15:00:00.000Z');
  ins('skill.mastered:demo-gizmo-pivots:current', 'skill.mastered', 'demo-gizmo-pivots', '2026-12-03');
  ins('skill.mastered:demo-gizmo-pivots:21', 'skill.mastered', 'demo-gizmo-pivots', '2026-11-20');
  ins('skill.mastered:demo-gizmo-pivots:30', 'skill.mastered', 'demo-gizmo-pivots', '2026-11-29');
  ins('skill.mastered:demo-widget-joins:current', 'skill.mastered', 'demo-widget-joins', '2026-12-01');
  ins('skill.cold_pass:40', 'skill.cold_pass', 'demo-gizmo-pivots', '2026-11-25');
  ins('skill.cold_pass:41', 'skill.cold_pass', 'demo-gizmo-pivots', '2026-11-26');
  const before = JSON.stringify(db.all('SELECT * FROM skill_proofs ORDER BY fact_id'));
  let v = T.proofsView({ env: env() });
  const ids = v.proofs.map(p => p.fact_id);
  assert.deepEqual(ids.filter(i => i.startsWith('skill.mastered:demo-gizmo-pivots')), ['skill.mastered:demo-gizmo-pivots:30'], 'attempt-id row over :current, newest at first');
  assert.ok(ids.includes('skill.mastered:demo-widget-joins:current'), 'a lone :current row still shows');
  assert.equal(ids.filter(i => i.startsWith('skill.cold_pass')).length, 2, 'cold passes are not merged');
  // a used member (not the shown one) makes the group Used, and Use on the shown row never makes a second experience
  const { experience_id } = call('POST /api/tag/proofs/:id/use', { id: 'skill.mastered:demo-gizmo-pivots:current' }, {});
  v = T.proofsView({ env: env() });
  const shown = v.proofs.find(p => p.fact_id === 'skill.mastered:demo-gizmo-pivots:30');
  assert.equal(shown.used, true);
  assert.equal(shown.experience_id, experience_id);
  assert.equal(call('POST /api/tag/proofs/:id/use', { id: shown.fact_id }, {}).experience_id, experience_id);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM experiences').n, 1);
  // Use on a fresh group acts on the shown row
  call('DELETE /api/experiences/:id', { id: experience_id });
  const out = call('POST /api/tag/proofs/:id/use', { id: 'skill.mastered:demo-gizmo-pivots:30' }, {});
  assert.equal(db.get('SELECT used_experience_id FROM skill_proofs WHERE fact_id = ?', 'skill.mastered:demo-gizmo-pivots:30').used_experience_id, out.experience_id);
  assert.match(db.get('SELECT text FROM experiences WHERE id = ?', out.experience_id).text, /Nov 29, 2026/);
  // stored rows: same set, same values apart from the link columns
  const strip = (j) => JSON.parse(j).map(({ used_experience_id, ...r }) => r);
  assert.deepEqual(strip(JSON.stringify(db.all('SELECT * FROM skill_proofs ORDER BY fact_id'))), strip(before));
});

test('fix 5: the first-person hints point at Career → Experiences', () => {
  const src = fs.readFileSync(new URL('../src/editorial.js', import.meta.url), 'utf8') + fs.readFileSync(new URL('../src/routes/career.js', import.meta.url), 'utf8');
  assert.ok(!src.includes('Settings → Experiences'), 'no hint points at Settings → Experiences');
  assert.ok(fs.readFileSync(new URL('../src/editorial.js', import.meta.url), 'utf8').includes('Career → Experiences'));
});

test('migration v6 creates skill_proofs once and is recorded', () => {
  const m = db.MIGRATIONS.find(x => x.version === 6);
  assert.ok(m, 'migration 6 exists');
  assert.equal(db.MIGRATIONS[db.MIGRATIONS.length - 1].version, 6, 'appended at the end');
  assert.equal(db.schemaVersion(), 6);
  const cols = db.all('PRAGMA table_info(skill_proofs)').map(c => [c.name, c.pk]);
  assert.deepEqual(cols, [['fact_id', 1], ['kind', 0], ['topic', 0], ['at', 0], ['seen_at', 0], ['used_experience_id', 0]]);
  assert.deepEqual(db.migrate(db.db), [], 'idempotent');
});
