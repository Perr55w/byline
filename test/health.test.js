// Anonymous health report: route patterns and timings only (no content), ISO weeks and quantiles, and the optional
// push to the orphan health-reports branch without touching the working tree or the index.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'byline-health-'));
process.env.BYLINE_DATA_DIR = path.join(TMP, 'data');
fs.mkdirSync(process.env.BYLINE_DATA_DIR, { recursive: true });
const ENV = { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.com' };
const g = (cwd, ...args) => execFileSync('git', args, { cwd, env: ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

let H;
before(async () => { H = await import('../src/health.js'); });

test('ISO weeks and histogram quantiles', () => {
  assert.equal(H.isoWeek(Date.parse('2026-11-28T10:00:00Z')).id, '2026-W48');
  assert.deepEqual(H.isoWeek(Date.parse('2026-11-28T10:00:00Z')), { id: '2026-W48', from: '2026-11-23', to: '2026-11-29' });
  assert.equal(H.isoWeek(Date.parse('2021-01-03T10:00:00Z')).id, '2020-W53');
  assert.equal(H.isoWeek(Date.parse('2024-12-30T10:00:00Z')).id, '2025-W01');
  assert.equal(H.isoWeek(Date.parse('2026-01-01T10:00:00Z')).id, '2026-W01');
  const hist = H.BUCKETS.map(() => 0);
  hist[1] = 90; hist[7] = 10; // 90 requests ≤ 10 ms, 10 requests ≤ 1000 ms
  assert.equal(H.quantile(hist, 0.5, 900), 10);
  assert.equal(H.quantile(hist, 0.95, 900), 900, 'never above the observed max');
  assert.equal(H.quantile(H.BUCKETS.map(() => 0), 0.5), null);
  assert.equal(H.errorClass(Object.assign(new Error('secret text'), { status: 404 })), 'HTTP 404');
  assert.equal(H.errorClass(new TypeError('Cannot read properties of undefined (reading "title")'), 500), 'TypeError');
});

// ----- a real server: the report holds patterns and numbers only -----
const PORT = 4496;
let proc;
after(() => proc?.kill());
test('report: route patterns, timings and error classes; no titles, names, URLs, emails or ids', async () => {
  const data = path.join(TMP, 'srv');
  proc = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server.js'], { env: { ...process.env, PORT: String(PORT), BYLINE_DATA_DIR: data, BYLINE_UPDATE_CHECK: '0', ANTHROPIC_API_KEY: '', NTFY_TOPIC: '' }, stdio: 'ignore' });
  const base = `http://127.0.0.1:${PORT}`;
  for (let i = 0; i < 60; i++) { try { if ((await fetch(`${base}/api/health`)).ok) break; } catch { /* starting */ } await new Promise(r => setTimeout(r, 200)); }
  await fetch(`${base}/api/demo/load`, { method: 'POST' });
  const stories = await (await fetch(`${base}/api/stories?days=30&limit=5`)).json();
  for (const s of stories) await fetch(`${base}/api/stories/${s.id}`);
  await fetch(`${base}/api/stories/987654`);
  await fetch(`${base}/api/does-not-exist/secret-path?email=someone@example.com`);
  await fetch(`${base}/api/settings`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: '{not json' });
  const { report, push } = await (await fetch(`${base}/api/health/report`)).json();
  assert.equal(push.enabled, false);
  assert.match(report.week, /^\d{4}-W\d{2}$/);
  assert.equal(report.app.node, process.version);
  assert.ok(report.db.bytes > 0);
  const storyRoute = report.routes.find(r => r.route === 'GET /api/stories/:id');
  assert.ok(storyRoute && storyRoute.count >= stories.length + 1);
  for (const k of ['count', 'errors', 'slow', 'p50_ms', 'p95_ms', 'max_ms']) assert.equal(typeof storyRoute[k], 'number');
  assert.ok(report.routes.some(r => r.route === 'GET unmatched'));
  assert.ok(report.errors.some(e => e.route === 'GET /api/stories/:id' && e.class === 'HTTP 404'));
  assert.ok(report.errors.some(e => e.route === 'PUT /api/settings' && e.class === 'HTTP 400'));
  const json = JSON.stringify(report);
  assert.doesNotMatch(json, /https?:\/\//, 'no URLs');
  assert.doesNotMatch(json, /@/, 'no emails');
  assert.doesNotMatch(json, /987654|secret-path/, 'no request paths or ids');
  for (const s of stories) assert.ok(!json.includes(s.title), 'no story titles');
  const sources = await (await fetch(`${base}/api/sources`)).json();
  for (const s of sources) assert.ok(!json.includes(`"${s.name}"`) && !json.includes(s.name), `no source name (${s.name})`);
  for (const r of report.routes) assert.match(r.route, /^(GET|POST|PUT|PATCH|DELETE) (\/api\/[\w/:.-]*|unmatched)$/);
  proc.kill();
});

// ----- optional push: an orphan branch, built with a private index -----
function fixture() {
  const root = fs.mkdtempSync(path.join(TMP, 'fx-'));
  g(root, 'init', '-q', '--bare', '-b', 'main', 'origin.git');
  g(root, 'clone', '-q', 'origin.git', 'app');
  const app = path.join(root, 'app');
  fs.writeFileSync(path.join(app, 'README.md'), 'v1\n');
  g(app, 'add', '.'); g(app, 'commit', '-q', '-m', 'First'); g(app, 'push', '-q', 'origin', 'HEAD:main');
  return { root, app, origin: path.join(root, 'origin.git') };
}
const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');

test('push: health/<week>.json on the orphan health-reports branch; HEAD, index and working tree untouched', async () => {
  const fx = fixture();
  fs.writeFileSync(path.join(fx.app, 'README.md'), 'a local edit that must survive\n'); // a dirty tree, on purpose
  const head = g(fx.app, 'rev-parse', 'HEAD'), status = g(fx.app, 'status', '--porcelain'), index = sha(path.join(fx.app, '.git', 'index'));
  const r1 = await H.pushHealthReport({ schema: 1, week: '2026-W47', requests: { total: 3 } }, { repo: fx.app });
  assert.equal(r1.ok, true); assert.equal(r1.file, 'health/2026-W47.json');
  const r2 = await H.pushHealthReport({ schema: 1, week: '2026-W48', requests: { total: 5 } }, { repo: fx.app });
  assert.equal(g(fx.app, 'rev-parse', 'HEAD'), head);
  assert.equal(g(fx.app, 'status', '--porcelain'), status);
  assert.equal(sha(path.join(fx.app, '.git', 'index')), index, 'the real index is never written');
  assert.equal(fs.readFileSync(path.join(fx.app, 'README.md'), 'utf8'), 'a local edit that must survive\n');
  // on the remote: two commits, the first with no parent (orphan), both files present
  assert.equal(g(fx.origin, 'rev-parse', 'refs/heads/health-reports'), r2.commit);
  assert.equal(g(fx.origin, 'rev-list', '--max-parents=0', 'health-reports'), r1.commit);
  assert.equal(g(fx.origin, 'rev-list', '--count', 'health-reports'), '2');
  assert.deepEqual(g(fx.origin, 'ls-tree', '-r', '--name-only', 'health-reports').split('\n'), ['health/2026-W47.json', 'health/2026-W48.json']);
  assert.equal(JSON.parse(g(fx.origin, 'show', 'health-reports:health/2026-W48.json')).requests.total, 5);
  assert.throws(() => g(fx.origin, 'merge-base', 'main', 'health-reports'), 'no shared history with main');
  assert.equal(g(fx.origin, 'log', '-1', '--format=%an', 'health-reports'), 'Byline health report');
});

test('push is off unless BYLINE_HEALTH_PUSH=1', async () => {
  delete process.env.BYLINE_HEALTH_PUSH;
  assert.equal(await H.weeklyHealthPush(), null);
});
