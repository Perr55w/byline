// Anonymous weekly health report: counts and timings only. Never content, titles, names, emails or URLs: routes are
// the registered patterns (/api/stories/:id), errors are classes (TypeError, HTTP 404), feeds are source ids.
//   recordRequest()  called by the server for every /api request (timing middleware in src/app.js)
//   weeklyReport()   the JSON shown in Settings → Updates → Health report (Copy button)
//   pushHealthReport()  optional (BYLINE_HEALTH_PUSH=1): commit health/YYYY-Www.json to the orphan branch
//                       health-reports and push it, with git plumbing and a temporary index, so the working tree
//                       and the real index are never touched. execFile with fixed argv lists only, never a shell.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { all, get, run, db, DATA_DIR, schemaVersion, cacheGet, cacheSet } from './db.js';
import { git, runner } from './updater.js';
import { repoDir, readState } from './update-boot.js';

export const BUCKETS = [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, Infinity];
export const SLOW_MS = 1000;
const KEEP_DAYS = 60;
const day = (t = Date.now()) => new Date(t).toISOString().slice(0, 10);

// ----------------------------------------------------------------- collection (in memory, flushed every minute)
let pending = new Map(); // `${day}|${route}` → { count, errors, slow, total, max, hist[] }
let pendingErr = new Map(); // `${day}|${route}|${class}` → count
const bucketOf = (ms) => BUCKETS.findIndex(b => ms <= b);

/** Error class only: the constructor name, or the HTTP status for errors the routes throw on purpose. Never the message. */
export const errorClass = (e, status) => (e && e.status && e.status < 500 ? `HTTP ${e.status}` : e?.name && /^[A-Za-z]{1,40}$/.test(e.name) ? e.name : status >= 400 ? `HTTP ${status}` : 'Error');

export function recordRequest(route, ms, status, errClass = null) {
  const r = String(route || 'unmatched').slice(0, 120);
  const k = `${day()}|${r}`;
  let a = pending.get(k);
  if (!a) { a = { count: 0, errors: 0, slow: 0, total: 0, max: 0, hist: BUCKETS.map(() => 0) }; pending.set(k, a); }
  a.count++; a.total += ms; a.max = Math.max(a.max, ms); a.hist[bucketOf(ms)]++;
  if (ms >= SLOW_MS) a.slow++;
  if (status >= 500 || errClass) {
    if (status >= 500) a.errors++;
    const ek = `${day()}|${r}|${errClass || `HTTP ${status}`}`;
    pendingErr.set(ek, (pendingErr.get(ek) || 0) + 1);
  }
}

export function flush() {
  const p = pending, pe = pendingErr;
  pending = new Map(); pendingErr = new Map();
  if (!p.size && !pe.size) return;
  db.exec('BEGIN');
  try {
    for (const [k, a] of p) {
      const [d, route] = k.split('|');
      const cur = get('SELECT hist_json FROM route_stats WHERE day = ? AND route = ?', d, route);
      const hist = cur ? JSON.parse(cur.hist_json || '[]') : [];
      const merged = BUCKETS.map((_, i) => (hist[i] || 0) + a.hist[i]);
      run(`INSERT INTO route_stats(day, route, count, errors, slow, total_ms, max_ms, hist_json) VALUES(?,?,?,?,?,?,?,?)
        ON CONFLICT(day, route) DO UPDATE SET count = count + excluded.count, errors = errors + excluded.errors, slow = slow + excluded.slow,
        total_ms = total_ms + excluded.total_ms, max_ms = MAX(max_ms, excluded.max_ms), hist_json = excluded.hist_json`, d, route, a.count, a.errors, a.slow, a.total, a.max, JSON.stringify(merged));
    }
    for (const [k, n] of pe) {
      const [d, route, cls] = k.split('|');
      run('INSERT INTO error_stats(day, route, class, count) VALUES(?,?,?,?) ON CONFLICT(day, route, class) DO UPDATE SET count = count + excluded.count', d, route, cls, n);
    }
    const old = day(Date.now() - KEEP_DAYS * 864e5);
    run('DELETE FROM route_stats WHERE day < ?', old); run('DELETE FROM error_stats WHERE day < ?', old);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); console.warn('[health] flush failed:', e.message); }
}
let timer = null;
export function startHealth() {
  if (timer) return;
  timer = setInterval(flush, 60e3); timer.unref?.();
  process.once('exit', () => { try { flush(); } catch { /* shutting down */ } });
}

// ----------------------------------------------------------------- the report
/** ISO 8601 week, e.g. 2026-W48, and its Monday–Sunday bounds (UTC). */
export function isoWeek(t = Date.now()) {
  const d = new Date(t);
  const monday = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - ((d.getUTCDay() + 6) % 7)));
  const thursday = new Date(monday.getTime() + 3 * 864e5); // the ISO year is the year of the week's Thursday
  const year = thursday.getUTCFullYear();
  const week = Math.floor(1 + (thursday - Date.UTC(year, 0, 1)) / (7 * 864e5));
  return { id: `${year}-W${String(week).padStart(2, '0')}`, from: monday.toISOString().slice(0, 10), to: new Date(monday.getTime() + 6 * 864e5).toISOString().slice(0, 10) };
}

/** Quantile from a bucket histogram: the upper bound of the bucket that holds it, never above the observed max. */
export function quantile(hist, q, max = null) {
  const n = hist.reduce((a, b) => a + b, 0);
  if (!n) return null;
  let seen = 0;
  for (let i = 0; i < hist.length; i++) { seen += hist[i]; if (seen >= q * n) return BUCKETS[i] === Infinity ? Math.round(max ?? BUCKETS[i - 1]) : max != null ? Math.min(BUCKETS[i], Math.round(max)) : BUCKETS[i]; }
  return null;
}
const qms = (xs, q) => { if (!xs.length) return null; const a = [...xs].sort((x, y) => x - y); return Math.round(a[Math.min(a.length - 1, Math.ceil(q * a.length) - 1)]); };

let commitCache = { at: 0, v: null };
async function appCommit() {
  if (Date.now() - commitCache.at < 600e3 && commitCache.v) return commitCache.v;
  const v = await git(['rev-parse', '--short=12', 'HEAD'], { cwd: repoDir(), timeout: 10e3 }).catch(() => null);
  commitCache = { at: Date.now(), v };
  return v;
}

export async function weeklyReport({ at = Date.now() } = {}) {
  flush();
  const wk = isoWeek(at);
  const routes = all('SELECT route, SUM(count) AS count, SUM(errors) AS errors, SUM(slow) AS slow, SUM(total_ms) AS total, MAX(max_ms) AS max, GROUP_CONCAT(hist_json, \'|\') AS hists FROM route_stats WHERE day BETWEEN ? AND ? GROUP BY route ORDER BY count DESC', wk.from, wk.to)
    .map(r => {
      const hist = BUCKETS.map(() => 0);
      for (const h of String(r.hists || '').split('|').filter(Boolean)) JSON.parse(h).forEach((v, i) => { hist[i] += v || 0; });
      return { route: r.route, count: r.count, errors: r.errors, slow: r.slow, mean_ms: Math.round(r.total / Math.max(1, r.count)), p50_ms: quantile(hist, 0.5, r.max), p95_ms: quantile(hist, 0.95, r.max), max_ms: Math.round(r.max) };
    });
  const errors = all('SELECT route, class, SUM(count) AS count FROM error_stats WHERE day BETWEEN ? AND ? GROUP BY route, class ORDER BY count DESC LIMIT 50', wk.from, wk.to);
  const fromIso = `${wk.from}T00:00:00.000Z`, toIso = `${wk.to}T23:59:59.999Z`;
  const runs = all('SELECT status FROM runs WHERE started_at BETWEEN ? AND ?', fromIso, toIso);
  const stagesRaw = all('SELECT rs.stage, rs.status, rs.started_at, rs.finished_at, rs.detail_json FROM run_stages rs WHERE rs.started_at BETWEEN ? AND ?', fromIso, toIso);
  const byStage = {};
  const feedFails = {};
  for (const s of stagesRaw) {
    const b = byStage[s.stage] ||= { stage: s.stage, count: 0, failed: 0, ms: [] };
    b.count++; if (s.status === 'failed') b.failed++;
    if (s.started_at && s.finished_at) b.ms.push(Date.parse(s.finished_at) - Date.parse(s.started_at));
    if (s.stage === 'collect') { try { for (const f of JSON.parse(s.detail_json || '{}').failed || []) if (Number.isInteger(f.source_id)) feedFails[f.source_id] = (feedFails[f.source_id] || 0) + 1; } catch { /* old rows */ } }
  }
  let dbBytes = 0;
  for (const f of ['byline.db', 'byline.db-wal']) { try { dbBytes += fs.statSync(path.join(DATA_DIR, f)).size; } catch { /* absent */ } }
  const count = (t) => { try { return get(`SELECT COUNT(*) AS n FROM ${t}`).n; } catch { return null; } };
  const last = readState().last_result;
  return {
    schema: 1,
    week: wk.id, period: { from: wk.from, to: wk.to }, generated_at: new Date(at).toISOString(),
    app: { commit: await appCommit(), node: process.version, platform: process.platform, arch: process.arch, schema_version: schemaVersion(), uptime_s: Math.round(process.uptime()) },
    db: { bytes: dbBytes, rows: Object.fromEntries(['stories', 'articles', 'sources', 'drafts', 'runs', 'signals'].map(t => [t, count(t)])) },
    requests: { total: routes.reduce((a, r) => a + r.count, 0), errors_5xx: routes.reduce((a, r) => a + r.errors, 0), slow_threshold_ms: SLOW_MS, slow: routes.reduce((a, r) => a + r.slow, 0) },
    routes,
    errors,
    slow_routes: routes.filter(r => r.slow).sort((a, b) => b.slow - a.slow).slice(0, 10).map(r => ({ route: r.route, slow: r.slow, max_ms: r.max_ms })),
    pipeline: { runs: runs.length, failed: runs.filter(r => r.status === 'failed').length,
      stages: Object.values(byStage).map(b => ({ stage: b.stage, count: b.count, failed: b.failed, p50_ms: qms(b.ms, 0.5), p95_ms: qms(b.ms, 0.95), max_ms: b.ms.length ? Math.max(...b.ms) : null })) },
    feeds: { failures_by_source_id: feedFails, failing_now: all('SELECT id FROM sources WHERE last_error IS NOT NULL AND paused = 0').map(r => r.id) },
    update: last ? { kind: last.kind, outcome: last.outcome, automatic: !!last.automatic, at: last.at } : null
  };
}

// ----------------------------------------------------------------- optional push to the health-reports branch
export const HEALTH_BRANCH = 'health-reports';
export const pushEnabled = () => process.env.BYLINE_HEALTH_PUSH === '1';

/**
 * Commit health/<week>.json to the orphan branch health-reports (created on first use) and push it. Uses a temporary
 * index file and git commit-tree: HEAD, the index and the working tree of the checkout are never touched.
 */
export async function pushHealthReport(report, { repo = repoDir(), remote = 'origin' } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'byline-health-'));
  const g = (args, opts = {}) => git(args, { cwd: repo, timeout: 90e3, ...opts });
  try {
    const file = path.join(tmp, 'report.json');
    fs.writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`);
    await g(['fetch', '--quiet', '--no-tags', remote, `+refs/heads/${HEALTH_BRANCH}:refs/remotes/${remote}/${HEALTH_BRANCH}`]).catch(() => null); // absent on first push
    const parent = await g(['rev-parse', '--verify', '--quiet', `refs/remotes/${remote}/${HEALTH_BRANCH}^{commit}`]).catch(() => null);
    const blob = await g(['hash-object', '-w', '--', file]);
    // a private index: GIT_INDEX_FILE points git at it for these three commands only
    const env = { GIT_INDEX_FILE: path.join(tmp, 'index') };
    const withIndex = (args) => new Promise((resolve, reject) => {
      runner.execFile('git', args, { cwd: repo, timeout: 60e3, windowsHide: true, encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', LC_ALL: 'C', ...env } },
        (err, stdout, stderr) => (err ? reject(new Error(String(stderr || err.message).trim())) : resolve(String(stdout).trim())));
    });
    if (parent) await withIndex(['read-tree', parent]); else await withIndex(['read-tree', '--empty']);
    await withIndex(['update-index', '--add', '--cacheinfo', `100644,${blob},health/${report.week}.json`]);
    const tree = await withIndex(['write-tree']);
    const commitArgs = ['-c', 'user.name=Byline health report', '-c', 'user.email=health@byline.invalid', 'commit-tree', tree, '-m', `Health report ${report.week}`];
    if (parent) commitArgs.push('-p', parent);
    const commit = await g(commitArgs);
    await g(['push', '--quiet', remote, `${commit}:refs/heads/${HEALTH_BRANCH}`]);
    await g(['update-ref', `refs/remotes/${remote}/${HEALTH_BRANCH}`, commit]).catch(() => null);
    return { ok: true, week: report.week, commit, branch: HEALTH_BRANCH, file: `health/${report.week}.json` };
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

/** From the scheduler: once per ISO week (the previous, complete week), only with BYLINE_HEALTH_PUSH=1. */
export async function weeklyHealthPush({ at = Date.now() } = {}) {
  if (!pushEnabled()) return null;
  const prev = isoWeek(at - 7 * 864e5);
  const key = `health:pushed:${prev.id}`;
  const done = cacheGet(key, 24 * 400);
  if (done?.commit || (done?.started_at && Date.now() - Date.parse(done.started_at) < 6 * 3600e3)) return null; // pushed, or tried in the last 6 hours
  cacheSet(key, { started_at: new Date().toISOString() });
  try {
    const r = await pushHealthReport(await weeklyReport({ at: Date.parse(`${prev.to}T12:00:00Z`) }));
    cacheSet(key, { started_at: new Date().toISOString(), commit: r.commit });
    console.log(`[health] pushed ${r.file} to ${r.branch}`);
    return r;
  } catch (e) {
    console.warn('[health] push failed (retrying in 6 hours):', e.message);
    return { ok: false, error: e.message };
  }
}
