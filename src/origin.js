// Cross-site request check (CSRF), shared by the server (every state-changing /api request) and routes that must
// insist on a browser Origin (one-click updates). See src/app.js for the policy.
export const originOf = (u) => { try { const x = new URL(u); return `${x.protocol}//${x.host}`.toLowerCase(); } catch { return null; } };
export const ALLOWED_ORIGINS = new Set([process.env.BYLINE_PUBLIC_URL, ...String(process.env.BYLINE_ALLOWED_ORIGINS || '').split(',')]
  .map(s => (s || '').trim()).filter(Boolean).map(originOf).filter(Boolean));
export const first = (v) => String(Array.isArray(v) ? v[0] : v || '').split(',')[0].trim();
export function originAllowed(req, allowed = ALLOWED_ORIGINS) {
  const raw = req.headers.origin || (req.headers.referer ? originOf(req.headers.referer) : null);
  if (!raw) return true;
  const origin = String(raw).toLowerCase();
  if (origin === 'null') return false;
  if (allowed.has(origin)) return true;
  const proto = (first(req.headers['x-forwarded-proto']) || (req.socket.encrypted ? 'https' : 'http')).toLowerCase();
  for (const host of [first(req.headers['x-forwarded-host']), first(req.headers.host)].filter(Boolean)) {
    if (origin === `${proto}://${host}`.toLowerCase() || origin === `http://${host}`.toLowerCase() || origin === `https://${host}`.toLowerCase()) return true;
  }
  try { const h = new URL(origin).hostname.replace(/^\[|\]$/g, ''); if (h === 'localhost' || h === '::1' || /^127\./.test(h)) return true; } catch { /* malformed */ }
  return false;
}


/** Stricter form for the most sensitive actions: the request must carry an Origin (or Referer) and it must be allowed. */
export function browserOriginAllowed(req, allowed = ALLOWED_ORIGINS) {
  if (!req.headers.origin && !req.headers.referer) return false;
  return originAllowed(req, allowed);
}
