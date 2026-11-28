// System routes: one-click updates and the delivery self-test.
import * as updater from '../updater.js';
import { sendTest } from '../delivery.js';
import { browserOriginAllowed } from '../origin.js';

const fail = (msg, status = 400) => Object.assign(new Error(msg), { status });
// Updates change the code that runs: the request must come from Byline's own page (an allowed Origin is required,
// not merely tolerated when absent). Sign-in is enforced for every /api route by the server when a password is set.
const requirePage = (req) => { if (!browserOriginAllowed(req)) throw fail('Updates can only be started from Byline’s own Settings page.', 403); };

let statusCache = { at: 0, v: null }, lastForced = 0;
export function registerSystem(route) {
  route('GET', '/api/update/status', async ({ query }) => {
    // "Check now" fetches from GitHub at most every 20 seconds; otherwise answers come from a 60-second cache.
    const check = query.check === '1' && Date.now() - lastForced > 20e3;
    if (check) lastForced = Date.now();
    if (!check && statusCache.v && Date.now() - statusCache.at < 60e3) return statusCache.v;
    const v = await updater.status({ check });
    statusCache = { at: Date.now(), v };
    return v;
  });
  route('POST', '/api/update/apply', async ({ req }) => { requirePage(req); statusCache.v = null; return updater.apply(); });
  route('POST', '/api/update/rollback', async ({ req }) => { requirePage(req); statusCache.v = null; return updater.rollback(); });

  route('POST', '/api/delivery/test', async ({ body }) => {
    const channel = ['email', 'push', 'both'].includes(body?.channel) ? body.channel : 'both';
    return sendTest({ channel });
  });
}
