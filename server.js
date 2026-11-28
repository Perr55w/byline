// Byline entry point. First finish or undo an update in flight (src/update-boot.js, Node built-ins only), then load
// the app. A module that fails to load exits non-zero so the launcher restarts Byline; two such crashes within
// 2 minutes of an update roll it back on the next start.
import { bootGuard } from './src/update-boot.js';

let guard;
try { guard = bootGuard(); } catch (e) { guard = { action: 'error' }; console.error('[update] start-up check failed:', e.message); }
if (guard.action === 'rolled_back') console.log(`[update] rolled back: ${guard.result?.reason}${guard.result?.db_restored ? ' (database restored from the pre-update backup)' : ''}`);
if (guard.action === 'confirmed') console.log('[update] update confirmed');
if (guard.exit != null) process.exit(guard.exit);

try {
  await import('./src/app.js');
} catch (e) {
  console.error('[byline] failed to start:', e);
  process.exit(1);
}
