// One-click updates: a throwaway git "origin" (bare), a dev clone that pushes new commits, and the app clone Byline
// updates. Covers behind/ahead/dirty detection, ff-only apply, refusals, self-check rollback, crash-loop rollback,
// manual rollback, the Origin + sign-in requirement on the routes, and that git never runs through a shell.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'byline-upd-'));
const DATA = path.join(TMP, 'data');
fs.mkdirSync(DATA, { recursive: true });
process.env.BYLINE_DATA_DIR = DATA;
delete process.env.BYLINE_SUPERVISED;

const ENV = { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.com', GIT_CONFIG_NOSYSTEM: '1' };
const g = (cwd, ...args) => execFileSync('git', args, { cwd, env: ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

let n = 0;
/** origin.git (bare) + dev clone (pushes) + app clone (the Byline checkout under test). */
function fixture() {
  const root = path.join(TMP, `fx${++n}`);
  fs.mkdirSync(root);
  g(root, 'init', '-q', '--bare', '-b', 'main', 'origin.git');
  g(root, 'clone', '-q', 'origin.git', 'dev');
  const dev = path.join(root, 'dev');
  fs.writeFileSync(path.join(dev, 'README.md'), 'v1\n');
  g(dev, 'add', '.'); g(dev, 'commit', '-q', '-m', 'First version'); g(dev, 'push', '-q', 'origin', 'HEAD:main');
  g(root, 'clone', '-q', 'origin.git', 'app');
  const app = path.join(root, 'app');
  const push = (msg, file = 'README.md', body = msg) => { fs.writeFileSync(path.join(dev, file), `${body}\n`); g(dev, 'add', '.'); g(dev, 'commit', '-q', '-m', msg); g(dev, 'push', '-q', 'origin', 'HEAD:main'); return g(dev, 'rev-parse', 'HEAD'); };
  return { root, dev, app, push, head: () => g(app, 'rev-parse', 'HEAD') };
}

let U, B, dbmod;
const exits = [];
const calls = [];
before(async () => {
  dbmod = await import('../src/db.js');
  U = await import('../src/updater.js');
  B = await import('../src/update-boot.js');
  U.lifecycle.exit = (code) => exits.push(code);
  const real = U.runner.execFile;
  U.runner.execFile = (file, args, opts, cb) => { calls.push({ file, args, opts }); return real(file, args, opts, cb); };
});
const resetState = () => fs.rmSync(B.statePath(DATA), { force: true });

test('real self-check passes on a healthy database', async () => {
  const r = await U.selfCheck({});
  assert.deepEqual(r, { ok: true, fails: [] });
});

test('status: up to date, then behind with the new commits parsed safely', async () => {
  resetState();
  const fx = fixture();
  let s = await U.status({ repo: fx.app, check: true });
  assert.equal(s.git, true); assert.equal(s.repo, true); assert.equal(s.branch, 'main');
  assert.equal(s.behind, 0); assert.equal(s.ahead, 0); assert.equal(s.dirty, false);
  assert.equal(U.refusal(s), 'Already up to date.');
  fx.push('Add the weekly digest');
  fx.push('Fix "quotes" & <tags>; $(rm -rf /) `x` ünïcode');
  s = await U.status({ repo: fx.app, check: true });
  assert.equal(s.behind, 2);
  assert.deepEqual(s.commits.map(c => c.subject), ['Fix "quotes" & <tags>; $(rm -rf /) `x` ünïcode', 'Add the weekly digest']);
  assert.match(s.commits[0].short, /^[0-9a-f]{7,12}$/);
  assert.ok(!Number.isNaN(Date.parse(s.commits[0].date)));
  assert.equal(U.refusal(s), null);
  assert.ok(s.last_check);
});

test('parseLog ignores malformed records and strips control characters', () => {
  const sha = 'a'.repeat(40);
  const out = U.parseLog(`${sha}\x1faaaaaaa\x1f2026-01-01T00:00:00Z\x1fHello\u0007 world\x1e\nnot-a-sha\x1fx\x1fy\x1fz\x1e`);
  assert.equal(out.length, 1);
  assert.equal(out[0].subject, 'Hello world');
});

test('dirty working tree: detected, and apply refuses in plain English without touching anything', async () => {
  resetState();
  const fx = fixture();
  fx.push('New thing');
  fs.writeFileSync(path.join(fx.app, 'README.md'), 'my local edit\n');
  const before = fx.head();
  const s = await U.status({ repo: fx.app, check: true });
  assert.equal(s.dirty, true);
  assert.deepEqual(s.dirty_files, ['README.md']);
  await assert.rejects(U.apply({ repo: fx.app }), (e) => e.status === 409 && /changed on this computer/.test(e.message));
  assert.equal(fx.head(), before);
  assert.equal(fs.readFileSync(path.join(fx.app, 'README.md'), 'utf8'), 'my local edit\n');
  assert.equal(B.readState(DATA).pending, null);
  // untracked files are reported but do not block
  g(fx.app, 'checkout', '--', 'README.md');
  fs.writeFileSync(path.join(fx.app, 'notes.txt'), 'x');
  const s2 = await U.status({ repo: fx.app, check: true });
  assert.equal(s2.dirty, false); assert.equal(s2.untracked, 1);
});

test('local commits (ahead): refused, nothing changes', async () => {
  resetState();
  const fx = fixture();
  fx.push('Upstream change', 'other.txt');
  fs.writeFileSync(path.join(fx.app, 'mine.txt'), 'x\n');
  g(fx.app, 'add', '.'); g(fx.app, 'commit', '-q', '-m', 'local');
  const before = fx.head();
  const s = await U.status({ repo: fx.app, check: true });
  assert.equal(s.ahead, 1); assert.equal(s.behind, 1);
  await assert.rejects(U.apply({ repo: fx.app }), (e) => e.status === 409 && /local commit/.test(e.message));
  assert.equal(fx.head(), before);
});

test('wrong branch and already-up-to-date are refused', async () => {
  resetState();
  const fx = fixture();
  await assert.rejects(U.apply({ repo: fx.app }), /Already up to date/);
  fx.push('Something');
  g(fx.app, 'checkout', '-q', '-b', 'experiment');
  await assert.rejects(U.apply({ repo: fx.app }), /branch “experiment”/);
});

test('not a git checkout, and git missing, degrade gracefully', async () => {
  const plain = fs.mkdtempSync(path.join(TMP, 'zip-'));
  const s = await U.status({ repo: plain, check: true });
  assert.equal(s.git, true); assert.equal(s.repo, false);
  assert.match(s.message, /not a git checkout/);
  await assert.rejects(U.apply({ repo: plain }), /not a git checkout/);
  const real = U.runner.execFile;
  U.runner.execFile = (file, args, opts, cb) => { const e = Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' }); setImmediate(() => cb(e, '', '')); };
  try {
    const s2 = await U.status({ repo: plain, check: true });
    assert.equal(s2.git, false);
    assert.match(s2.message, /Git is not installed/);
  } finally { U.runner.execFile = real; }
});

test('apply: backup, record the old commit, fast-forward only, then exit 75', async () => {
  resetState(); exits.length = 0;
  const fx = fixture();
  const from = fx.head();
  const to = fx.push('Ship it');
  const r = await U.apply({ repo: fx.app });
  assert.equal(r.ok, true); assert.equal(r.from, from); assert.equal(r.to, to);
  assert.equal(fx.head(), to);
  assert.deepEqual(exits, [75]);
  const st = B.readState(DATA);
  assert.equal(st.pending.phase, 'applied');
  assert.equal(st.pending.from_sha, from);
  assert.equal(st.pending.to_sha, to);
  assert.ok(fs.existsSync(path.join(st.pending.backup_dir, 'byline.db')), 'pre-update backup taken');
  assert.equal(st.pending.schema_before, dbmod.schemaVersion());
  // the merge was ff-only, with a fixed argv
  const merge = calls.find(c => c.args[0] === 'merge');
  assert.deepEqual(merge.args, ['merge', '--ff-only', '--no-edit', 'refs/remotes/origin/main']);
});

test('a failed self-check after the update rolls back on the next start (code only: no migration ran)', async () => {
  resetState(); exits.length = 0;
  const fx = fixture();
  const from = fx.head();
  fx.push('Broken release');
  await U.apply({ repo: fx.app });
  exits.length = 0;
  assert.equal(B.bootGuard({ repo: fx.app, data: DATA }).action, 'watching');
  const r = await U.afterBoot({ check: async () => ({ ok: false, fails: ['/api/health did not answer'] }) });
  assert.equal(r.action, 'rollback_requested');
  assert.deepEqual(exits, [75]);
  const g2 = B.bootGuard({ repo: fx.app, data: DATA });
  assert.equal(g2.action, 'rolled_back'); assert.equal(g2.exit, 75);
  assert.equal(fx.head(), from);
  const st = B.readState(DATA);
  assert.equal(st.pending, null);
  assert.equal(st.last_result.outcome, 'rolled_back');
  assert.equal(st.last_result.db_restored, false);
  assert.match(st.last_result.reason, /self-check/);
});

test('rollback restores the database backup only when migrations ran', async () => {
  resetState();
  const fx = fixture();
  const from = fx.head();
  fx.push('Release with a migration');
  await U.apply({ repo: fx.app });
  const st0 = B.readState(DATA);
  // simulate the new version's migration
  dbmod.db.prepare('INSERT INTO schema_version(version, name, applied_at) VALUES(?,?,?)').run(9999, 'test migration', new Date().toISOString());
  assert.equal(dbmod.schemaVersion(), 9999);
  st0.pending.rollback_requested = 'test';
  B.writeState(st0, DATA);
  const r = B.bootGuard({ repo: fx.app, data: DATA });
  assert.equal(r.action, 'rolled_back');
  assert.equal(r.result.db_restored, true);
  assert.equal(fx.head(), from);
  assert.equal(B.dbSchemaVersion(DATA), st0.pending.schema_before);
  assert.ok(fs.existsSync(path.join(r.result.db_kept_at, 'byline.db')), 'the replaced database is kept, not deleted');
  dbmod.db.prepare('DELETE FROM schema_version WHERE version = 9999').run(); // this process still holds the old file open
});

test('two crashes within 2 minutes of the update roll it back', async () => {
  resetState();
  const fx = fixture();
  const from = fx.head();
  fx.push('Crashy release');
  await U.apply({ repo: fx.app });
  const t0 = B.readState(DATA).pending.applied_at_ms;
  assert.equal(B.bootGuard({ repo: fx.app, data: DATA, now: t0 + 2000 }).action, 'watching');
  assert.equal(B.bootGuard({ repo: fx.app, data: DATA, now: t0 + 14000 }).action, 'watching');
  const r = B.bootGuard({ repo: fx.app, data: DATA, now: t0 + 26000 });
  assert.equal(r.action, 'rolled_back');
  assert.match(r.result.reason, /2 times within 2 minutes/);
  assert.equal(fx.head(), from);
});

test('a passing self-check confirms the update; then a manual rollback goes back', async () => {
  resetState(); exits.length = 0;
  const fx = fixture();
  const from = fx.head();
  const to = fx.push('Good release');
  await U.apply({ repo: fx.app });
  B.bootGuard({ repo: fx.app, data: DATA });
  const r = await U.afterBoot({ check: async () => ({ ok: true, fails: [] }) });
  assert.equal(r.action, 'self_check_passed');
  const id = B.readState(DATA).pending.id;
  const e = U.confirmPending(id);
  assert.equal(e.outcome, 'updated');
  assert.equal(B.readState(DATA).pending, null);
  const s = await U.status({ repo: fx.app });
  assert.equal(s.can_rollback, true);
  exits.length = 0;
  const rb = await U.rollback({ repo: fx.app });
  assert.equal(rb.ok, true); assert.equal(rb.to, from);
  assert.equal(fx.head(), from);
  assert.deepEqual(exits, [75]);
  const st = B.readState(DATA);
  assert.equal(st.last_result.kind, 'rollback'); assert.equal(st.last_result.automatic, false); assert.equal(st.last_result.from, to);
  assert.equal(st.restore_db_on_boot, null, 'no migration ran, so no database restore');
  await assert.rejects(U.rollback({ repo: fx.app }), /no update to roll back/);
});

test('git is only ever run through execFile with an argument list, never a shell', () => {
  assert.ok(calls.length > 20);
  for (const c of calls) {
    assert.equal(c.file, 'git');
    assert.ok(Array.isArray(c.args) && c.args.every(a => typeof a === 'string'));
    assert.ok(!c.opts.shell, 'no shell option');
  }
  for (const f of ['src/updater.js', 'src/update-boot.js']) {
    const src = fs.readFileSync(f, 'utf8');
    assert.doesNotMatch(src, /\bexec\s*\(|execSync\s*\(|\bspawn(Sync)?\s*\(|shell:\s*true/, `${f} must not use exec/spawn or a shell`);
  }
  assert.throws(() => U.git('status --porcelain'), /list of strings/);
});

// ----- the HTTP routes: sign-in + Origin required, real apply exits 75 and the next start self-checks -----
const PORT = 4497;
const PASSWORD = 'correct horse battery staple';
let proc = null;
function startServer(fx, extra = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server.js'], {
      env: { ...process.env, PORT: String(PORT), BYLINE_DATA_DIR: path.join(TMP, 'srvdata'), BYLINE_REPO_DIR: fx.app, BYLINE_PASSWORD: PASSWORD, BYLINE_SUPERVISED: '1', BYLINE_UPDATE_CHECK: '0', ANTHROPIC_API_KEY: '', NTFY_TOPIC: '', RESEND_API_KEY: '', ...extra },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    child.exited = new Promise(r => child.on('exit', (code) => r(code)));
    let out = '';
    const onData = (d) => { out += d; if (out.includes('Byline running')) resolve(child); };
    child.stdout.on('data', onData); child.stderr.on('data', (d) => { out += d; });
    child.on('exit', (code) => reject(new Error(`server exited ${code}: ${out}`)));
    setTimeout(() => reject(new Error(`server did not start: ${out}`)), 15000);
  });
}
const base = `http://127.0.0.1:${PORT}`;
after(() => { proc?.kill(); });

test('routes: apply needs sign-in and Byline’s own Origin; a real apply restarts with code 75 and self-checks', async () => {
  const fx = fixture();
  proc = await startServer(fx);
  // not signed in
  let r = await fetch(`${base}/api/update/apply`, { method: 'POST', headers: { Origin: base } });
  assert.equal(r.status, 401);
  r = await fetch(`${base}/api/update/status`);
  assert.equal(r.status, 401);
  const login = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: PASSWORD }) });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  // signed in, but a foreign Origin → blocked by the cross-site check
  r = await fetch(`${base}/api/update/apply`, { method: 'POST', headers: { cookie, Origin: 'https://evil.example' } });
  assert.equal(r.status, 403);
  r = await fetch(`${base}/api/update/rollback`, { method: 'POST', headers: { cookie, Origin: 'https://evil.example' } });
  assert.equal(r.status, 403);
  // signed in, no Origin at all (a script) → refused for updates
  r = await fetch(`${base}/api/update/apply`, { method: 'POST', headers: { cookie } });
  assert.equal(r.status, 403);
  assert.match((await r.json()).error, /Settings page/);
  // status works when signed in
  const to = fx.push('Routed release');
  r = await fetch(`${base}/api/update/status?check=1`, { headers: { cookie } });
  const s = await r.json();
  assert.equal(s.behind, 1); assert.equal(s.supervised, true);
  // a real apply from the page: 200, fast-forwarded, the process exits 75
  r = await fetch(`${base}/api/update/apply`, { method: 'POST', headers: { cookie, Origin: base } });
  const body = await r.json();
  assert.equal(r.status, 200, JSON.stringify(body));
  assert.equal(body.restarting, true);
  assert.equal(await proc.exited, 75);
  assert.equal(fx.head(), to);
  // next start: the boot guard counts the boot, the self-check passes
  proc = await startServer(fx);
  let st;
  for (let i = 0; i < 40; i++) { st = B.readState(path.join(TMP, 'srvdata')); if (st.pending?.self_check) break; await new Promise(res => setTimeout(res, 150)); }
  assert.equal(st.pending.self_check, 'passed');
  assert.equal(st.pending.boots.length, 1);
  proc.kill();
  await proc.exited;
  proc = null;
});
