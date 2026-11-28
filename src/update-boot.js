// One-click updates, the part that runs before anything else loads (server.js calls bootGuard() first).
// Uses only Node built-ins so a broken update elsewhere in src/ cannot stop it from running.
//
// data/update-state.json records an update in flight ("pending"). On each boot while one is pending:
//   - a rollback asked for by the in-process self-check (src/updater.js) is carried out here, before the database is
//     open, so the database backup can be put back safely;
//   - boots are counted: the first boot after the update plus two crashes (three boots) inside 2 minutes of the
//     update roll it back;
//   - once the self-check has passed and the 2 minutes are over, the update is confirmed.
// Git is only ever run through execFile/execFileSync with a fixed argument list, never through a shell.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

export const RESTART_CODE = 75;          // "restart me": the launchers and systemd (Restart=on-failure) start Byline again
export const CRASH_WINDOW_MS = 2 * 60e3; // crashes inside this window after an update count toward a rollback
export const MAX_BOOTS = 3;              // first boot + 2 crashes

export const dataDir = () => process.env.BYLINE_DATA_DIR || path.resolve('data');
export const repoDir = () => path.resolve(process.env.BYLINE_REPO_DIR || path.join(path.dirname(fileURLToPath(import.meta.url)), '..'));
export const statePath = (data = dataDir()) => path.join(data, 'update-state.json');

const blank = () => ({ pending: null, history: [], last_result: null, last_check: null, restore_db_on_boot: null });
export function readState(data = dataDir()) {
  try { return { ...blank(), ...JSON.parse(fs.readFileSync(statePath(data), 'utf8')) }; } catch { return blank(); }
}
export function writeState(state, data = dataDir()) {
  fs.mkdirSync(data, { recursive: true });
  const file = statePath(data), tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, file);
}
export function recordOutcome(state, entry) {
  const e = { at: new Date().toISOString(), ...entry };
  state.history = [e, ...(state.history || [])].slice(0, 20);
  state.last_result = e;
  return e;
}

/** git with a fixed argv, no shell, no prompts. Throws with git's own message on failure. */
export function gitSync(args, cwd = repoDir(), timeout = 60e3) {
  return execFileSync('git', args, {
    cwd, encoding: 'utf8', shell: false, windowsHide: true, timeout, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', LC_ALL: 'C' }
  }).trim();
}

export function dbSchemaVersion(data = dataDir()) {
  const file = path.join(data, 'byline.db');
  if (!fs.existsSync(file)) return 0;
  const d = new DatabaseSync(file);
  try { return d.prepare('SELECT COALESCE(MAX(version), 0) AS v FROM schema_version').get().v; } catch { return 0; } finally { d.close(); }
}

/** Put a backup's byline.db back. The current database (with its -wal/-shm) is kept in data/rollback-<stamp>/. */
export function restoreDb(backupDir, data = dataDir()) {
  const src = path.join(backupDir, 'byline.db');
  if (!fs.existsSync(src)) throw new Error(`Backup not found at ${src}`);
  const keep = path.join(data, `rollback-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}`);
  fs.mkdirSync(keep, { recursive: true });
  for (const f of ['byline.db', 'byline.db-wal', 'byline.db-shm']) {
    const p = path.join(data, f);
    if (fs.existsSync(p)) { fs.copyFileSync(p, path.join(keep, f)); fs.rmSync(p, { force: true }); }
  }
  fs.copyFileSync(src, path.join(data, 'byline.db'));
  return keep;
}

/** Undo the pending update: reset the code to the previous commit and, only if migrations ran, restore the database. */
export function performRollback(state, reason, { repo = repoDir(), data = dataDir() } = {}) {
  const p = state.pending;
  gitSync(['reset', '--hard', p.from_sha], repo);
  let dbRestored = false, keptAt = null, restoreError = null;
  try { if (p.backup_dir && dbSchemaVersion(data) > (p.schema_before ?? 0)) { keptAt = restoreDb(p.backup_dir, data); dbRestored = true; } }
  catch (err) { restoreError = err.message; } // the code is back either way; say so rather than loop on it
  const e = recordOutcome(state, { kind: 'rollback', outcome: 'rolled_back', from: p.to_sha, to: p.from_sha, reason, db_restored: dbRestored, db_kept_at: keptAt, automatic: !p.manual, ...(restoreError ? { db_restore_error: restoreError } : {}) });
  state.pending = null;
  writeState(state, data);
  return e;
}

/**
 * Called first thing at start-up. Returns { action, exit? }: when exit is set the caller exits with that code so the
 * launcher starts the (rolled back) code fresh.
 */
export function bootGuard({ now = Date.now(), repo = repoDir(), data = dataDir() } = {}) {
  const state = readState(data);
  if (state.restore_db_on_boot?.backup_dir) {
    // A manual rollback reset the code and asked for the pre-update database back (migrations had run).
    const r = state.restore_db_on_boot;
    try { const kept = restoreDb(r.backup_dir, data); if (state.last_result) Object.assign(state.last_result, { db_restored: true, db_kept_at: kept }); }
    catch (e) { if (state.last_result) state.last_result.db_restore_error = e.message; }
    state.restore_db_on_boot = null;
    writeState(state, data);
  }
  const p = state.pending;
  if (!p || p.phase !== 'applied') return { action: 'none' };
  if (p.rollback_requested) {
    const e = performRollback(state, p.rollback_requested, { repo, data });
    return { action: 'rolled_back', exit: RESTART_CODE, result: e };
  }
  const since = now - p.applied_at_ms;
  if (since > CRASH_WINDOW_MS && p.self_check === 'passed') {
    const e = recordOutcome(state, { kind: 'update', outcome: 'updated', from: p.from_sha, to: p.to_sha, commits: p.commits, backup_dir: p.backup_dir, schema_before: p.schema_before });
    state.pending = null;
    writeState(state, data);
    return { action: 'confirmed', result: e };
  }
  p.boots = [...(p.boots || []), now].filter(t => t - p.applied_at_ms <= CRASH_WINDOW_MS);
  if (p.boots.length >= MAX_BOOTS) {
    const e = performRollback(state, `Byline stopped unexpectedly ${p.boots.length - 1} times within 2 minutes of the update.`, { repo, data });
    return { action: 'rolled_back', exit: RESTART_CODE, result: e };
  }
  writeState(state, data);
  return { action: 'watching', boots: p.boots.length };
}
