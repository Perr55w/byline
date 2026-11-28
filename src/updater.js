// One-click updates (Settings → Updates). Byline follows origin/main of its own git checkout, fast-forward only.
//   status()   git fetch origin main (at most every 6 hours, or on demand) and compare HEAD with origin/main
//   apply()    refuse on local edits or local commits → backup → record the old commit → git merge --ff-only → restart
//   rollback() go back to the commit before the last update (and the pre-update database if migrations ran)
// After a restart, afterBoot() runs a self-check; a failure asks src/update-boot.js to roll back on the next start.
// Git runs through execFile with fixed argument lists only: never a shell, never a command built from input.
import { execFile } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { db, schemaVersion, MIGRATIONS, getSettings } from './db.js';
import { backupNow } from './backup.js';
import { RESTART_CODE, CRASH_WINDOW_MS, repoDir, dataDir, readState, writeState, recordOutcome } from './update-boot.js';

export const CHECK_EVERY_MS = 6 * 3600e3;
export const BRANCH = 'main';

// Indirection so tests can watch every git call (and prove no shell is used).
export const runner = { execFile };

const gitEnv = () => ({ ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', LC_ALL: 'C' });
export function git(args, { cwd = repoDir(), timeout = 60e3 } = {}) {
  if (!Array.isArray(args) || args.some(a => typeof a !== 'string')) throw new Error('git arguments must be a list of strings');
  return new Promise((resolve, reject) => {
    runner.execFile('git', args, { cwd, timeout, windowsHide: true, maxBuffer: 4 * 1024 * 1024, env: gitEnv(), encoding: 'utf8' }, (err, stdout, stderr) => {
      if (err) {
        const msg = String(stderr || err.message || '').trim().split('\n').filter(Boolean).slice(-3).join(' ').slice(0, 400);
        return reject(Object.assign(new Error(msg || `git ${args[0]} failed`), { code: err.code, gitFailed: true }));
      }
      resolve(String(stdout).replace(/\s+$/, ''));
    });
  });
}

const clean = (s, n = 200) => String(s || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
const SHA = /^[0-9a-f]{40}$/;

/** Parse `git log --format=%H%x1f%h%x1f%cI%x1f%s%x1e` output. */
export function parseLog(out) {
  return String(out || '').split('\x1e').map(r => r.replace(/^\s+/, '')).filter(Boolean).map(r => {
    const [sha, short, date, subject] = r.split('\x1f');
    return SHA.test(sha) ? { sha, short: clean(short, 12), date: clean(date, 40), subject: clean(subject) } : null;
  }).filter(Boolean);
}

/** Local edits to tracked files (untracked files are listed separately and do not block an update). */
export function parsePorcelain(out) {
  const files = [], untracked = [];
  for (const line of String(out || '').split('\n')) {
    if (!line.trim()) continue;
    const code = line.slice(0, 2), file = clean(line.slice(3), 160);
    (code === '??' ? untracked : files).push(file);
  }
  return { files, untracked };
}

export const supervised = () => process.env.BYLINE_SUPERVISED === '1';
// Automatic (every 6 hours) checks run when a launcher or service runs Byline, or with BYLINE_UPDATE_CHECK=1;
// BYLINE_UPDATE_CHECK=0 turns them off. "Check now" always works.
export const autoCheck = () => process.env.BYLINE_UPDATE_CHECK === '1' || (process.env.BYLINE_UPDATE_CHECK !== '0' && supervised());

let lastFetch = { at: 0, error: null };
let fetching = null;
async function fetchOrigin(repo) {
  fetching ||= git(['fetch', '--quiet', '--no-tags', 'origin', BRANCH], { cwd: repo, timeout: 90e3 })
    .then(() => { lastFetch = { at: Date.now(), error: null }; })
    .catch((e) => { lastFetch = { at: Date.now(), error: e.message }; })
    .finally(() => { fetching = null; });
  await fetching;
  const st = readState();
  st.last_check = { at: new Date(lastFetch.at).toISOString(), error: lastFetch.error };
  try { writeState(st); } catch { /* data folder read-only: keep the in-memory value */ }
}

/**
 * Where this checkout stands against origin/main. Never throws: a missing git, a folder that is not a checkout or a
 * failed fetch come back as fields the UI explains.
 */
export async function status({ check = false, repo = repoDir(), fetch = true } = {}) {
  const st = readState();
  const out = {
    git: false, repo: false, branch: null, current: null, remote: null, behind: 0, ahead: 0, commits: [], dirty: false, dirty_files: [], untracked: 0,
    last_check: st.last_check?.at || (lastFetch.at ? new Date(lastFetch.at).toISOString() : null), check_error: st.last_check?.error || null,
    supervised: supervised(), busy: !!busy, pending: st.pending ? { phase: st.pending.phase, to: st.pending.to_sha, self_check: st.pending.self_check || null, started_at: st.pending.started_at } : null,
    last_result: st.last_result, history: (st.history || []).slice(0, 5), can_rollback: false, message: null
  };
  try { await git(['--version'], { cwd: repo, timeout: 10e3 }); out.git = true; }
  catch { out.message = 'Git is not installed (or not on the PATH), so Byline can’t update itself. Install Git for Windows from git-scm.com, then restart Byline.'; return out; }
  try {
    const top = await git(['rev-parse', '--show-toplevel'], { cwd: repo, timeout: 10e3 });
    if (path.resolve(top).toLowerCase() !== path.resolve(repo).toLowerCase() && fs.realpathSync(top) !== fs.realpathSync(repo)) throw new Error('nested');
    out.repo = true;
  } catch { out.message = 'This Byline folder is not a git checkout (it was probably downloaded as a ZIP), so it can’t update itself. Clone it with git to get one-click updates.'; return out; }
  out.branch = await git(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repo }).catch(() => null);
  out.current = await git(['rev-parse', 'HEAD'], { cwd: repo }).catch(() => null);
  const due = check ? true : autoCheck() && Date.now() - Math.max(lastFetch.at, Date.parse(st.last_check?.at || 0) || 0) > CHECK_EVERY_MS;
  if (fetch && due) {
    await fetchOrigin(repo);
    const s2 = readState();
    out.last_check = s2.last_check?.at || out.last_check; out.check_error = s2.last_check?.error || null;
  }
  out.remote = await git(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${BRANCH}`], { cwd: repo }).catch(() => null);
  if (out.remote && out.current) {
    const counts = await git(['rev-list', '--left-right', '--count', `HEAD...refs/remotes/origin/${BRANCH}`], { cwd: repo }).catch(() => '0 0');
    const [a, b] = counts.split(/\s+/).map(Number);
    out.ahead = a || 0; out.behind = b || 0;
    if (out.behind) out.commits = parseLog(await git(['log', '-n', '50', '--no-color', '--format=%H%x1f%h%x1f%cI%x1f%s%x1e', `HEAD..refs/remotes/origin/${BRANCH}`], { cwd: repo }).catch(() => ''));
  } else if (!out.remote && !out.message) out.message = out.check_error ? `Couldn’t reach GitHub: ${out.check_error}` : 'No copy of origin/main yet. Press Check now.';
  const porcelain = parsePorcelain(await git(['status', '--porcelain', '--untracked-files=normal'], { cwd: repo }).catch(() => ''));
  out.dirty = porcelain.files.length > 0; out.dirty_files = porcelain.files.slice(0, 8); out.untracked = porcelain.untracked.length;
  out.can_rollback = !!rollbackTarget(st, out.current);
  out.refusal = refusal(out);
  return out;
}

/** The plain-English reason an update can't run now, or null. */
export function refusal(s) {
  if (!s.git || !s.repo) return s.message;
  if (s.branch !== BRANCH) return `Byline is on the branch “${s.branch}”, not “${BRANCH}”. Updates only follow ${BRANCH}; switch back with “git checkout ${BRANCH}” first.`;
  if (s.dirty) return `Files in the Byline folder were changed on this computer (${s.dirty_files.slice(0, 3).join(', ')}${s.dirty_files.length > 3 ? ', …' : ''}). Updating could overwrite those edits, so Byline won’t update until they are committed or undone (git checkout -- <file>).`;
  if (s.ahead) return `This copy has ${s.ahead} local commit${s.ahead === 1 ? '' : 's'} that ${s.ahead === 1 ? 'isn’t' : 'aren’t'} on GitHub’s ${BRANCH}. A one-click update could lose ${s.ahead === 1 ? 'it' : 'them'}, so it only runs when this copy is a straight line behind GitHub. Push or remove the local commits first.`;
  if (!s.remote) return 'Byline hasn’t been able to read GitHub’s main branch yet. Press Check now.';
  if (!s.behind) return 'Already up to date.';
  return null;
}

function rollbackTarget(st, current) {
  if (st.pending?.phase === 'applied') return { pending: true, from: st.pending.from_sha, to: st.pending.to_sha };
  const last = (st.history || []).find(h => h.kind === 'update' && h.outcome === 'updated');
  if (!last || !SHA.test(last.from || '') || last.to !== current) return null;
  // only when nothing has happened since: the last thing recorded is that update
  if (st.history[0] !== last) return null;
  return { pending: false, from: last.from, to: last.to, backup_dir: last.backup_dir, schema_before: last.schema_before };
}

let busy = null;
const fail = (msg, status = 409) => Object.assign(new Error(msg), { status });
async function locked(fn) {
  if (busy) throw fail('An update or rollback is already running.', 409);
  busy = fn().finally(() => { busy = null; });
  return busy;
}

/** Schedules process exit with RESTART_CODE once the HTTP response is out. Replaceable in tests. */
export const lifecycle = { exit: (code) => setTimeout(() => process.exit(code), 600).unref?.() };

export function apply({ repo = repoDir() } = {}) {
  return locked(async () => {
    await fetchOrigin(repo);
    const s = await status({ repo, fetch: false });
    const why = refusal(s);
    if (why) throw fail(why, why === 'Already up to date.' ? 409 : 409);
    const st = readState();
    if (st.pending) throw fail('An earlier update is still being checked. Wait two minutes and try again.');
    let backup;
    try { backup = backupNow({ label: 'pre-update' }); } catch (e) { throw fail(`Couldn’t take a backup before updating, so nothing was changed: ${e.message}`, 500); }
    st.pending = {
      id: `${Date.now()}`, phase: 'applying', from_sha: s.current, to_sha: s.remote, backup_dir: backup.dir, schema_before: schemaVersion(db),
      started_at: new Date().toISOString(), commits: s.commits.slice(0, 20).map(c => ({ short: c.short, subject: c.subject })), boots: []
    };
    writeState(st);
    try {
      await git(['merge', '--ff-only', '--no-edit', `refs/remotes/origin/${BRANCH}`], { cwd: repo, timeout: 120e3 });
    } catch (e) {
      // ff-only either moves HEAD or changes nothing; make sure we're still where we started.
      const head = await git(['rev-parse', 'HEAD'], { cwd: repo }).catch(() => null);
      const r = recordOutcome(st, { kind: 'update', outcome: 'failed', from: s.current, to: s.remote, reason: `Git refused the fast-forward: ${e.message}`, head_unchanged: head === s.current });
      st.pending = null; writeState(st);
      throw fail(r.reason, 500);
    }
    const head = await git(['rev-parse', 'HEAD'], { cwd: repo });
    Object.assign(st.pending, { phase: 'applied', to_sha: head, applied_at: new Date().toISOString(), applied_at_ms: Date.now() });
    writeState(st);
    lifecycle.exit(RESTART_CODE);
    return { ok: true, restarting: true, supervised: supervised(), from: s.current, to: head, commits: s.commits.length, backup: backup.dir,
      message: supervised() ? 'Updated. Byline is restarting and will check itself; this page reloads when it is back.' : 'Updated. Byline has stopped so the new version can load: start it again (the launcher or service does this by itself).' };
  });
}

export function rollback({ repo = repoDir() } = {}) {
  return locked(async () => {
    const s = await status({ repo, fetch: false });
    if (!s.git || !s.repo) throw fail(s.message);
    if (s.dirty) throw fail(refusal({ ...s, ahead: 0 }));
    const st = readState();
    const t = rollbackTarget(st, s.current);
    if (!t) throw fail('There is no update to roll back: the last update was not made here, or something has changed since.');
    if (t.pending) {
      // Still inside the check window: the start-up guard does the reset and any database restore, before the DB opens.
      st.pending.rollback_requested = 'Rolled back by hand from Settings.';
      st.pending.manual = true;
      writeState(st);
    } else {
      await git(['reset', '--hard', t.from], { cwd: repo });
      const migrated = schemaVersion(db) > (t.schema_before ?? schemaVersion(db));
      recordOutcome(st, { kind: 'rollback', outcome: 'rolled_back', from: t.to, to: t.from, reason: 'Rolled back by hand from Settings.', automatic: false, db_restored: false });
      if (migrated && t.backup_dir) st.restore_db_on_boot = { backup_dir: t.backup_dir };
      writeState(st);
    }
    lifecycle.exit(RESTART_CODE);
    return { ok: true, restarting: true, supervised: supervised(), to: t.from, message: 'Rolling back. Byline is restarting on the previous version.' };
  });
}

// ----- after a restart -----
function httpHealth(port, host) {
  const h = !host || host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
  return new Promise((resolve) => {
    const req = http.get({ host: h, port, path: '/api/health', timeout: 5000 }, (res) => {
      let b = ''; res.on('data', c => { b += c; }); res.on('end', () => { try { resolve(res.statusCode === 200 && JSON.parse(b).ok === true); } catch { resolve(false); } });
    });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
  });
}

/** Migrations at the latest version, the database readable and sound, settings load, /api/health answers. */
export async function selfCheck({ port, host } = {}) {
  const fails = [];
  try { const want = MIGRATIONS[MIGRATIONS.length - 1].version, have = schemaVersion(db); if (have !== want) fails.push(`database schema is at version ${have}, expected ${want}`); } catch (e) { fails.push(`migrations: ${e.message}`); }
  try { const r = db.prepare('PRAGMA quick_check(1)').get(); const v = r && Object.values(r)[0]; if (v !== 'ok') fails.push(`database check: ${v}`); } catch (e) { fails.push(`database: ${e.message}`); }
  try { getSettings(); } catch (e) { fails.push(`settings: ${e.message}`); }
  try { fs.accessSync(dataDir(), fs.constants.W_OK); } catch { fails.push('data folder is not writable'); }
  if (port) { if (!(await httpHealth(port, host))) fails.push('/api/health did not answer'); }
  return { ok: !fails.length, fails };
}

/** Run once the server listens. While an update is pending: self-check, then confirm or ask for a rollback. */
export async function afterBoot({ port, host, check = selfCheck, now = () => Date.now() } = {}) {
  const st = readState();
  const p = st.pending;
  if (!p || p.phase !== 'applied') return { action: 'none' };
  if (p.self_check !== 'passed') {
    const r = await check({ port, host });
    const s2 = readState();
    if (!s2.pending || s2.pending.id !== p.id) return { action: 'none' };
    if (!r.ok) {
      s2.pending.rollback_requested = `The self-check after the update failed: ${r.fails.join('; ')}.`;
      writeState(s2);
      console.error(`[update] ${s2.pending.rollback_requested} Restarting to roll back.`);
      lifecycle.exit(RESTART_CODE);
      return { action: 'rollback_requested', fails: r.fails };
    }
    s2.pending.self_check = 'passed';
    s2.pending.self_check_at = new Date().toISOString();
    writeState(s2);
  }
  const wait = Math.max(0, p.applied_at_ms + CRASH_WINDOW_MS - now()) + 1000;
  setTimeout(() => confirmPending(p.id), wait).unref?.();
  return { action: 'self_check_passed', confirm_in_ms: wait };
}

export function confirmPending(id) {
  const st = readState();
  const p = st.pending;
  if (!p || p.id !== id || p.self_check !== 'passed') return null;
  const e = recordOutcome(st, { kind: 'update', outcome: 'updated', from: p.from_sha, to: p.to_sha, commits: p.commits, backup_dir: p.backup_dir, schema_before: p.schema_before });
  st.pending = null;
  writeState(st);
  console.log(`[update] confirmed ${p.from_sha.slice(0, 7)} → ${p.to_sha.slice(0, 7)}`);
  return e;
}

/** Background check from the scheduler: fetch at most every 6 hours so Today can show a notice. */
let lastBackground = 0;
export async function backgroundCheck() {
  if (!autoCheck() || Date.now() - lastBackground < CHECK_EVERY_MS) return null;
  lastBackground = Date.now();
  try { return await status({}); } catch { return null; }
}
