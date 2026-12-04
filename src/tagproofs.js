// Skill proofs from Tag (The Analyst Gym). Tag already verifies skills: a cold check passed, or a topic reaching
// mastered. Byline reads those from Tag's contract, GET /passion/v1/facts, and lets the owner turn one into an
// experience, so a draft can say "I've been practising SQL window functions" with proof behind it.
//
// - Off by default: with BYLINE_TAG_URL or BYLINE_TAG_TOKEN unset nothing runs and nothing shows.
// - Tag runs on this computer: the URL must be http://127.0.0.1:<port> or http://localhost:<port>, so the bearer token
//   never leaves the machine. node:http, not fetch, so no outbound proxy is ever involved.
// - Paging is Tag's: pass `next` (`c1.<day>`, inclusive) back verbatim; the last page has no `next`, and the day it
//   ends on is re-read on the next poll, which is harmless because rows are upserted by fact id.
// - Only skill.cold_pass and skill.mastered are kept, and only id, kind, at and topic (a slug). Scores, attempts,
//   notes and every other kind are dropped before storage.
// - Proof rows stay in Byline's database. They are never part of Byline's own /passion/v1 output (src/passion.js).
// - A failure (bad token, timeout, non-JSON, too large, Tag not running) is recorded in settings.tag_status and
//   returned, never thrown, and never moves the cursor.
import http from 'node:http';
import { all, get, run, now, tx, getSettings, setSetting } from './db.js';

export const TAG_KINDS = ['skill.cold_pass', 'skill.mastered'];
export const POLL_MINUTES = 30;
const MIN_TOKEN = 32;
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const YMD = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const ISO = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])(T([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d+)?)?(Z|[+-]([01]\d|2[0-3]):[0-5]\d))?$/;
const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/**
 * Tag settings from the environment. null when either is unset (the feature is off); { error } when set but unusable;
 * otherwise { base, token }.
 */
export function tagConfig(env = process.env) {
  const url = String(env.BYLINE_TAG_URL || '').trim(), token = String(env.BYLINE_TAG_TOKEN || '').trim();
  if (!url || !token) return null;
  let u;
  try { u = new URL(url); } catch { u = null; }
  if (!u || u.protocol !== 'http:' || !LOCAL_HOSTS.has(u.hostname) || u.username || u.password)
    return { error: 'BYLINE_TAG_URL must be http://127.0.0.1:<port> or http://localhost:<port>: Tag runs on this computer.' };
  if (token.length < MIN_TOKEN || /\s/.test(token)) return { error: `BYLINE_TAG_TOKEN must be ${MIN_TOKEN} or more characters without spaces (Tag's TAG_CONTRACT_TOKEN).` };
  return { base: `${u.protocol}//${u.host}`, token };
}

/** The four fields Byline keeps from a Tag fact, or null when the fact is not a well-formed skill proof. */
export function keepFact(f) {
  if (!f || typeof f !== 'object' || Array.isArray(f)) return null;
  if (!TAG_KINDS.includes(f.kind)) return null;
  if (typeof f.id !== 'string' || !/\S/.test(f.id) || f.id.length > 200) return null;
  if (typeof f.at !== 'string' || !ISO.test(f.at) || !Number.isFinite(Date.parse(f.at.length === 10 ? `${f.at}T12:00:00Z` : f.at))) return null;
  if (typeof f.topic !== 'string' || !SLUG.test(f.topic) || f.topic.length > 80) return null;
  return { id: f.id, kind: f.kind, at: f.at, topic: f.topic };
}

const failure = (message) => Object.assign(new Error(message), { tag: true });

/** One GET with a bearer token, a timeout and a size cap. Resolves the parsed JSON or rejects with a plain message. */
function getJson(url, token, { timeoutMs, maxBytes }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const settle = (fn, v) => { if (settled) return; settled = true; clearTimeout(timer); fn(v); };
    const req = http.request(url, { method: 'GET', agent: false, headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } }, (res) => {
      const chunks = []; let size = 0;
      res.on('data', (c) => {
        size += c.length;
        if (size > maxBytes) { settle(reject, failure(`Tag's reply was too large (over ${Math.round(maxBytes / 1e6 * 10) / 10} MB).`)); req.destroy(); return; }
        chunks.push(c);
      });
      res.on('error', (e) => settle(reject, failure(`Tag's reply was cut off (${e.code || e.message}).`)));
      res.on('end', () => {
        const status = res.statusCode;
        if (status === 401 || status === 403) return settle(reject, failure(`Tag refused the request (${status}): check that BYLINE_TAG_TOKEN matches Tag's TAG_CONTRACT_TOKEN.`));
        if (status === 404) return settle(reject, failure("Tag's contract is off (404): set TAG_CONTRACT_TOKEN for Tag and restart tag ui."));
        if (status !== 200) return settle(reject, failure(`Tag answered with status ${status}.`));
        try { settle(resolve, JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
        catch { settle(reject, failure("Tag's reply was not JSON.")); }
      });
    });
    const timer = setTimeout(() => { settle(reject, failure(`Tag did not answer in time (${Math.round(timeoutMs / 100) / 10} s).`)); req.destroy(); }, timeoutMs);
    req.on('error', (e) => settle(reject, failure(`Could not reach Tag (${e.code || e.message}). Is tag ui running?`)));
    req.end();
  });
}

const dayOf = (at) => at.slice(0, 10);
const isCursor = (c) => typeof c === 'string' && /^c1\.\d{4}-\d{2}-\d{2}$/.test(c);

function record(status) { setSetting('tag_status', status); return status; }

/**
 * Read new skill proofs from Tag. Never throws. Returns { ran: false } when the feature is off, otherwise
 * { ran: true, ok, error?, pages, received, kept, added }. The cursor (settings.tag_cursor) is saved after each page.
 */
export async function checkTag({ env = process.env, now: at = new Date(), timeoutMs = 5000, maxBytes = 2e6, maxPages = 100, limit = 200 } = {}) {
  const cfg = tagConfig(env);
  if (!cfg) return { ran: false };
  const checked_at = at.toISOString();
  if (cfg.error) return { ran: true, ...record({ checked_at, ok: false, error: cfg.error }) };
  let cursor = getSettings().tag_cursor ?? null;
  let pages = 0, received = 0, kept = 0, added = 0;
  try {
    for (; pages < maxPages;) {
      const q = new URLSearchParams({ limit: String(limit) });
      if (cursor) q.set('since', cursor);
      const body = await getJson(`${cfg.base}/passion/v1/facts?${q}`, cfg.token, { timeoutMs, maxBytes });
      pages++;
      if (!body || typeof body !== 'object' || Array.isArray(body) || !Array.isArray(body.facts)) throw failure("Tag's reply was not contract JSON (no facts list).");
      if (body.next !== undefined && (typeof body.next !== 'string' || !body.next || body.next.length > 200)) throw failure("Tag's reply had an unusable next cursor.");
      // Only Tag's v1 cursor (c1.YYYY-MM-DD) is understood: refuse anything else before storing the page.
      if (body.next !== undefined && !isCursor(body.next)) throw failure(`Tag sent an unknown cursor version (${body.next.slice(0, 12)}): update Byline to read this Tag.`);
      received += body.facts.length;
      const keep = body.facts.map(keepFact).filter(Boolean);
      kept += keep.length;
      tx(() => {
        for (const f of keep) {
          const had = get('SELECT 1 AS x FROM skill_proofs WHERE fact_id = ?', f.id);
          run(`INSERT INTO skill_proofs(fact_id, kind, topic, at, seen_at) VALUES(?,?,?,?,?)
            ON CONFLICT(fact_id) DO UPDATE SET kind = excluded.kind, topic = excluded.topic, at = excluded.at`, f.id, f.kind, f.topic, f.at, checked_at);
          if (!had) added++;
        }
      });
      if (!body.next) {
        // The last page. Resume from the newest day received (inclusive, so a fact landing later that day still comes).
        const days = body.facts.map(f => (f && typeof f.at === 'string' && ISO.test(f.at) ? dayOf(f.at) : null)).filter(Boolean).sort();
        const newest = days.length ? `c1.${days[days.length - 1]}` : null;
        if (newest && (!isCursor(cursor) || newest > cursor)) { cursor = newest; setSetting('tag_cursor', cursor); }
        break;
      }
      if (body.next === cursor) break; // a cursor that does not move would loop
      cursor = body.next;
      setSetting('tag_cursor', cursor);
      if (!body.facts.length) break;
    }
    return { ran: true, pages, ...record({ checked_at, ok: true, received, kept, added }) };
  } catch (e) {
    const error = e.tag ? e.message : `Reading Tag failed (${e.message}).`;
    return { ran: true, pages, ...record({ checked_at, ok: false, error, received, kept, added }) };
  }
}

let inFlight = null;
/** Run a check now, or join the one already running (a "Check Tag now" click during a scheduler poll). */
export function checkTagNow(opts = {}) {
  if (inFlight) return inFlight;
  inFlight = checkTag(opts).finally(() => { inFlight = null; });
  return inFlight;
}
/** For the scheduler: run checkTag when Tag is configured and the last check is POLL_MINUTES or more old; else null. */
export async function checkTagIfDue({ env = process.env, now: at = new Date(), ...opts } = {}) {
  if (!tagConfig(env) || inFlight) return null;
  const last = Date.parse(getSettings().tag_status?.checked_at || '');
  if (Number.isFinite(last) && at.getTime() - last < POLL_MINUTES * 60e3) return null;
  return checkTagNow({ env, now: at, ...opts });
}

// ----- wording -----
// Topic ids are slugs ("sql-window-functions"). Words, not lesson content: Byline never fetches anything else from Tag.
const ACRONYMS = new Set(['sql', 'api', 'csv', 'kpi', 'kpis', 'etl', 'bi', 'json', 'xml', 'ml', 'ai', 'dax', 'roi', 'ab', 'cte', 'ctes', 'star', 'eda']);
const PREFIXES = { pd: 'pandas', xl: 'Excel', np: 'NumPy' };
export function topicWords(slug = '') {
  const words = String(slug).split('-').filter(Boolean);
  const lead = words[0] === 'demo' ? 1 : 0; // a Demo label, then the topic's own first word
  return words.map((w, i) =>
    i === 0 && lead ? 'Demo' : ACRONYMS.has(w) ? w.toUpperCase() : (i === lead && PREFIXES[w]) ? PREFIXES[w] : w).join(' ');
}
const dateWords = (ymd, withYear) => new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', ...(withYear ? { year: 'numeric' } : {}), timeZone: 'UTC' })
  .format(new Date(`${dayOf(ymd)}T12:00:00Z`));
const KIND_LABEL = { 'skill.cold_pass': 'Cold check passed', 'skill.mastered': 'Mastered' };
const todayIn = (tz) => { try { return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date()); } catch { return new Date().toISOString().slice(0, 10); } };

/** "Cold check passed · sql-window-functions · Dec 4" (the year is added when it is not this year). */
export function proofLabel(p, { today = todayIn(getSettings().timezone || 'UTC') } = {}) {
  return `${KIND_LABEL[p.kind] || p.kind} · ${p.topic} · ${dateWords(p.at, dayOf(p.at).slice(0, 4) !== String(today).slice(0, 4))}`;
}
/** Neutral experience wording: "Verified in practice: passed a cold check on SQL window functions (Dec 4, 2026)". */
export function experienceText(p) {
  const what = p.kind === 'skill.mastered' ? 'reached mastered on' : 'passed a cold check on';
  return `Verified in practice: ${what} ${topicWords(p.topic)} (${dateWords(p.at, true)})`;
}

// ----- the Experiences list -----
const usedJoin = `SELECT p.*, e.id AS exp_id FROM skill_proofs p LEFT JOIN experiences e ON e.id = p.used_experience_id`;

// Tag can re-issue a topic's mastered fact (`skill.mastered:<topic>:current` from a fallback, later
// `skill.mastered:<topic>:<attempt id>` from the replay). The list shows one mastered row per topic: an attempt-id row
// over `:current`, then the newest `at`. The group is Used when any member is. Stored rows are never merged or
// rewritten, and cold passes (one per qualifying check) are never grouped.
const isFallback = (p) => p.fact_id.endsWith(':current');
function shownRows(rows) {
  const groups = new Map(), out = [];
  for (const p of rows) {
    if (p.kind !== 'skill.mastered') { out.push({ shown: p, used: p.exp_id ?? null }); continue; }
    let g = groups.get(p.topic);
    if (!g) { g = { members: [] }; groups.set(p.topic, g); out.push(g); }
    g.members.push(p);
  }
  return out.map(g => {
    if (!g.members) return g;
    const best = [...g.members].sort((a, b) => (isFallback(a) - isFallback(b)) || (a.at < b.at ? 1 : a.at > b.at ? -1 : 0) || (a.fact_id < b.fact_id ? 1 : -1))[0];
    return { shown: best, used: best.exp_id ?? g.members.find(m => m.exp_id != null)?.exp_id ?? null };
  });
}
const groupUsed = (p) => p.kind !== 'skill.mastered' ? null
  : get('SELECT e.id FROM skill_proofs p JOIN experiences e ON e.id = p.used_experience_id WHERE p.kind = ? AND p.topic = ? ORDER BY p.at DESC LIMIT 1', p.kind, p.topic)?.id ?? null;

/** What the "From Tag (verified)" list shows. Nothing (enabled: false) when Tag is not configured. */
export function proofsView({ env = process.env } = {}) {
  const cfg = tagConfig(env);
  if (!cfg) return { enabled: false, proofs: [] };
  const today = todayIn(getSettings().timezone || 'UTC');
  const proofs = shownRows(all(`${usedJoin} ORDER BY p.at DESC, p.fact_id DESC`))
    .map(({ shown: p, used }) => ({ fact_id: p.fact_id, kind: p.kind, topic: p.topic, at: p.at, label: proofLabel(p, { today }), used: used != null, experience_id: used }))
    .sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : a.fact_id < b.fact_id ? 1 : -1));
  return { enabled: true, status: getSettings().tag_status || null, proofs, ...(cfg.error ? { error: cfg.error } : {}) };
}

/** "Use as experience": a non-public experience with neutral wording, linked to the proof. Pressing it again is a no-op. */
export function useProof(factId) {
  const p = get(`${usedJoin} WHERE p.fact_id = ?`, String(factId));
  if (!p) throw Object.assign(new Error('Proof not found'), { status: 404 });
  if (p.exp_id != null) return { experience_id: p.exp_id, created: false };
  const sibling = groupUsed(p); // another fact for the same mastered topic is already an experience
  if (sibling != null) return { experience_id: sibling, created: false };
  return tx(() => {
    const id = Number(run('INSERT INTO experiences(text, public_ok, created_at) VALUES(?, 0, ?)', experienceText(p), now()).lastInsertRowid);
    run('UPDATE skill_proofs SET used_experience_id = ? WHERE fact_id = ?', id, p.fact_id);
    return { experience_id: id, created: true };
  });
}
