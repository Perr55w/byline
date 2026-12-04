// Passion contract v1: GET /passion/v1/{manifest,summary,facts} for the owner's Passion hub, which reads Byline only
// through these three endpoints (schemas: test/fixtures/passion-contract/, copied from Passion).
//
// Access, checked before anything else in the request handler (src/app.js):
// - off unless PASSION_CONTRACT_TOKEN is set: the whole /passion/v1 prefix is 404 without it;
// - Host must be 127.0.0.1:<port> or localhost:<port> (no proxied name, no DNS rebinding), else 403;
// - only from a direct loopback peer with no forwarding headers (never through `tailscale serve` or a tunnel), else 403;
// - GET only (405), and `Authorization: Bearer <token>` compared in constant time (401).
//
// Read-only: every query runs on a separate read-only SQLite connection; settings come from getSettings() (a SELECT).
// Privacy: Byline is a public repo and these answers leave the app, so they carry counts, dates and platforms only.
// Never contact names, emails, private notes, message or post text, anything about do-not-contact people, or
// experiences (public or not).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DATA_DIR, getSettings } from './db.js';

const PREFIX = '/passion/v1';
const VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const PROXY_HEADERS = ['cf-connecting-ip', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-forwarded-port', 'forwarded', 'x-real-ip', 'via', 'tailscale-user-login'];
const loopbackPeer = (addr = '') => addr === '::1' || addr.startsWith('127.') || addr.startsWith('::ffff:127.');
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const YMD = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
// The contract's `at` shape: a date, or a datetime with Z or an offset.
const ISO = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])(T([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d+)?)?(Z|[+-]([01]\d|2[0-3]):[0-5]\d))?$/;

export const contractPath = (pathname) => pathname === PREFIX || pathname.startsWith(PREFIX + '/');

let ro = null;
function q(sql, ...params) {
  ro ??= new DatabaseSync(path.join(DATA_DIR, 'byline.db'), { readOnly: true });
  return ro.prepare(sql).all(...params);
}

function send(res, status, body, extra = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...extra });
  res.end(JSON.stringify(body));
}
const bad = (msg) => Object.assign(new Error(msg), { status: 400 });

function tokenMatches(req, token) {
  const m = /^Bearer ([^\s]+)$/.exec(String(req.headers.authorization || ''));
  if (!m) return false;
  const given = crypto.createHash('sha256').update(m[1]).digest();
  const want = crypto.createHash('sha256').update(token).digest();
  return crypto.timingSafeEqual(given, want);
}

/**
 * Handle a /passion/v1 request. Returns false (not handled) for any other path. `port` is the port Byline listens on.
 */
export function handlePassion(req, res, url, { port }) {
  if (!contractPath(url.pathname)) return false;
  const token = process.env.PASSION_CONTRACT_TOKEN || '';
  if (!token) { send(res, 404, { error: 'Not found' }); return true; }
  const host = String(req.headers.host || '').toLowerCase();
  if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) { send(res, 403, { error: 'Contract requests must be addressed to 127.0.0.1 or localhost.' }); return true; }
  if (!loopbackPeer(req.socket.remoteAddress) || PROXY_HEADERS.some(h => req.headers[h] !== undefined)) { send(res, 403, { error: 'Contract requests must come straight from this computer.' }); return true; }
  if (req.method !== 'GET') { send(res, 405, { error: 'GET only' }, { Allow: 'GET' }); return true; }
  if (!tokenMatches(req, token)) { send(res, 401, { error: 'Bearer token required' }, { 'WWW-Authenticate': 'Bearer' }); return true; }
  try {
    const query = Object.fromEntries(url.searchParams);
    const base = publicBase(port);
    if (url.pathname === `${PREFIX}/manifest`) send(res, 200, manifest(base));
    else if (url.pathname === `${PREFIX}/summary`) send(res, 200, summary(query));
    else if (url.pathname === `${PREFIX}/facts`) send(res, 200, facts(query));
    else send(res, 404, { error: 'Not found' });
  } catch (e) {
    if (!e.status) console.error('[passion]', e);
    send(res, e.status || 500, { error: e.status ? e.message : 'Internal error' });
  }
  return true;
}

const publicBase = (port) => (process.env.BYLINE_PUBLIC_URL || `http://localhost:${port}`).replace(/\/+$/, '');

export const FACT_KINDS = ['post.published', 'outreach.sent'];

export function manifest(base) {
  return { module: 'byline', version: VERSION, title: 'Byline', url: `${base}/`, areas: ['career'], contract: '1' };
}

// ----- dates -----
const localYmd = (iso, tz) => YMD.test(iso) ? iso
  : new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(iso));
const addDays = (ymd, n) => new Date(Date.parse(`${ymd}T12:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
const weekday = (ymd) => DAYS[new Date(`${ymd}T12:00:00Z`).getUTCDay()];
const dayLabel = (ymd) => new Intl.DateTimeFormat('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' }).format(new Date(`${ymd}T12:00:00Z`));
const plural = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`;
const validTz = (tz) => { try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return tz; } catch { return 'UTC'; } };

// Pace → contract level, the hub's status rule: ahead ≥ 1.05, on track 0.95–1.05, behind 0.80–0.95, at risk < 0.80.
const level = (pace) => pace >= 1.05 ? 'ahead' : pace >= 0.95 ? 'on_track' : pace >= 0.80 ? 'behind' : 'at_risk';

// Links are relative to Byline's own address; the hub resolves them against the module URL it was given
// (an absolute localhost link was dropped by the hub when it reached Byline as 127.0.0.1 or over Tailscale).
export function summary(query) {
  const base = '';
  const s = getSettings();
  const tz = validTz(s.timezone || 'UTC');
  const date = query.date ?? localYmd(new Date().toISOString(), tz);
  if (!YMD.test(date) || addDays(date, 0) !== date) throw bad('date must be YYYY-MM-DD');
  const monday = addDays(date, -((new Date(`${date}T12:00:00Z`).getUTCDay() + 6) % 7));
  const week = Array.from({ length: 7 }, (_, i) => addDays(monday, i));
  const inWeek = (ymd) => ymd >= week[0] && ymd <= week[6];
  const postingDays = new Set((Array.isArray(s.posting_days) ? s.posting_days : []).filter(d => DAYS.includes(d)));
  const slots = week.filter(d => postingDays.has(weekday(d)));
  const slotsPast = slots.filter(d => d < date);

  // Published this week, by the local date of published_at (a few days of slack either side for time zones).
  const lo = addDays(week[0], -2), hi = addDays(week[6], 2) + '￿';
  const published = q("SELECT published_at FROM drafts WHERE status = 'published' AND published_at >= ? AND published_at <= ?", lo, hi)
    .filter(r => safeLocal(r.published_at, tz) && inWeek(safeLocal(r.published_at, tz))).length;
  const sent = q(`SELECT o.sent_at FROM outreach o JOIN contacts c ON c.id = o.contact_id
      WHERE o.status = 'sent' AND c.dnc = 0 AND o.sent_at >= ? AND o.sent_at <= ?`, lo, hi)
    .filter(r => safeLocal(r.sent_at, tz) && inWeek(safeLocal(r.sent_at, tz))).length;
  const followUps = q('SELECT COUNT(*) AS n FROM contacts WHERE dnc = 0 AND next_date IS NOT NULL AND substr(next_date, 1, 10) <= ?', date)[0].n;
  const planned = q("SELECT COUNT(*) AS n FROM drafts WHERE planned_date = ? AND status NOT IN ('published', 'archived')", date)[0].n;
  const byStatus = Object.fromEntries(q('SELECT status, COUNT(*) AS n FROM drafts GROUP BY status').map(r => [r.status, r.n]));
  const goal = Math.max(0, Number(s.outreach_goal_per_week) || 0);

  const tiles = [
    ...[['draft', 'Drafts'], ['in_review', 'In review'], ['approved', 'Approved'], ['scheduled', 'Scheduled']]
      .map(([st, label]) => ({ id: `drafts-${st}`, label, value: byStatus[st] || 0, href: `${base}/#/studio` })),
    { id: 'posts-week', label: 'Posts this week', value: published, of: slots.length, href: `${base}/#/calendar` },
    { id: 'followups-due', label: 'Follow-ups due', value: followUps, href: `${base}/#/people` },
    { id: 'outreach-week', label: 'Outreach this week', value: sent, of: goal, href: `${base}/#/people` }
  ];
  const due = [];
  if (followUps) due.push({ id: 'followups', label: `${plural(followUps, 'follow-up')} due`, date, href: `${base}/#/people` });
  if (planned) due.push({ id: 'planned-posts', label: `${plural(planned, 'post')} planned`, date, href: `${base}/#/calendar` });
  const risks = [];
  if (slotsPast.length) {
    const lvl = level(published / slotsPast.length);
    if (lvl === 'behind' || lvl === 'at_risk') {
      const next = slots.find(d => d >= date);
      risks.push({ id: 'posting-rhythm', level: lvl,
        text: `Posted ${published} of ${plural(slotsPast.length, 'posting day')} so far this week${next ? `; next posting day ${dayLabel(next)}` : ''}` });
    }
  }
  return { asOf: new Date().toISOString(), tiles, weekly: { target: slots.length, done: published, unit: 'posts' }, due, risks };
}

// ----- facts -----
// A stored timestamp as the contract's `at`: a bare date stays a date, anything else parseable becomes UTC `Z`.
function toAt(v) {
  if (typeof v !== 'string' || !v) return null;
  if (YMD.test(v)) return v;
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}
function safeLocal(v, tz) { const at = toAt(v); return at && localYmd(at, tz); }

const MAX_LIMIT = 1000;

/**
 * Oldest first, ordered by (time, id). `since` (the contract `at` shape) is exclusive of the instant it names; a bare
 * date means from the start of that day (UTC). `next` is always returned: the time of the last fact sent, or `since`
 * itself when the page is empty, so a client that passes it back stops when it stops moving. A page never splits
 * facts that share one instant, so it may run past `limit` by the size of a tie.
 */
export function facts(query) {
  let sinceMs = -Infinity;
  if (query.since !== undefined) {
    if (!ISO.test(query.since) || !Number.isFinite(Date.parse(query.since))) throw bad('since must be an ISO date or datetime with an offset');
    sinceMs = Date.parse(query.since) - (YMD.test(query.since) ? 1 : 0);
  }
  const limit = query.limit === undefined ? 500 : Number(query.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) throw bad(`limit must be a whole number from 1 to ${MAX_LIMIT}`);

  const out = [];
  for (const r of q("SELECT id, channel, published_at FROM drafts WHERE status = 'published' AND published_at IS NOT NULL")) {
    const at = toAt(r.published_at);
    if (at) out.push({ id: `byline:post:${r.id}`, kind: 'post.published', at, channel: String(r.channel || 'linkedin') });
  }
  // One fact per message sent (value 1, no unit: the hub's allow-list keeps only id/kind/at/value); never the recipient, channel detail or text, and nothing sent to a do-not-contact person.
  for (const r of q("SELECT o.id, o.sent_at FROM outreach o JOIN contacts c ON c.id = o.contact_id WHERE o.status = 'sent' AND o.sent_at IS NOT NULL AND c.dnc = 0")) {
    const at = toAt(r.sent_at);
    if (at) out.push({ id: `byline:outreach:${r.id}`, kind: 'outreach.sent', at, value: 1 });
  }
  const keyed = out.map(f => ({ f, ms: Date.parse(f.at) })).filter(x => x.ms > sinceMs)
    .sort((a, b) => a.ms - b.ms || (a.f.id < b.f.id ? -1 : a.f.id > b.f.id ? 1 : 0));
  let end = Math.min(limit, keyed.length);
  while (end < keyed.length && keyed[end].ms === keyed[end - 1].ms) end++;
  const page = keyed.slice(0, end);
  const next = page.length ? new Date(page[page.length - 1].ms).toISOString() : (query.since ?? new Date(0).toISOString());
  return { facts: page.map(x => x.f), next, kinds: FACT_KINDS };
}
