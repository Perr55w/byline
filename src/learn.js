// Preference learning: private, local, deterministic, $0. Nothing here touches the network.
//
// 1. Signals (table `signals`) are recorded as the owner works: how an approved or published draft differs from what
//    Byline generated (metrics and a few changed words only: never a second copy of the text), which visual style
//    they switch to, regenerations, and stories dismissed or saved (by topic and source).
// 2. analyze() runs weekly from the scheduler (and on demand) over the last 30 days. A rule produces a suggestion only
//    when the evidence clears the bar: at least 5 occurrences and at least 70 % consistency.
// 3. A suggestion is never applied automatically. Apply changes one setting (logged in `learn_log` with the value
//    before), Undo puts that value back, Ignore hides it.
import { all, get, run, now, parse, getSettings, setSetting, cacheGet, cacheSet } from './db.js';
import { publicText } from './store.js';

export const WINDOW_DAYS = 30, MIN_COUNT = 5, MIN_SHARE = 0.7;

// ----------------------------------------------------------------- text metrics
const STOP = new Set(('a an and are as at be been but by can could did do does for from had has have how i if in into is it its just ' +
  'more most my no not of on or our out so than that the their them then there these they this those to up was we were what when where which ' +
  'while who why will with would you your about after also because before being both each even here over same some such through very').split(' '));
const EMOJI = /\p{Extended_Pictographic}/gu;
const HASHTAG = /(^|\s)#[\p{L}\p{N}_]+/gu;
const CTA = /\b(what do you think|let me know|share your|drop a comment|comment below|follow (me|for)|thoughts\?|agree\?|curious where|what would you|how are you|what's your|what is your|would you)\b/i;

export const sentencesOf = (t) => String(t || '').replace(/\s+/g, ' ').split(/(?<=[.!?…])\s+(?=[“"'(\[]?[A-Z0-9#])/).map(s => s.trim()).filter(Boolean);
export const wordsOf = (t) => (String(t || '').match(/[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu) || []);
const bodyOf = (text) => String(text || '').split(/\n\s*Sources:\s*\n/)[0];
const firstLine = (text) => { const p = bodyOf(text).split(/\n+/).map(s => s.trim()).find(Boolean) || ''; return sentencesOf(p)[0] || p; };
const lastPara = (text) => bodyOf(text).split(/\n\s*\n/).map(s => s.trim()).filter(Boolean).pop() || '';
export const hasCta = (text) => { const l = lastPara(text); return CTA.test(l) || /\?\s*$/.test(l); };
const countOf = (re, t) => (String(t || '').match(re) || []).length;
const avgSentence = (t) => { const s = sentencesOf(bodyOf(t)); return s.length ? wordsOf(bodyOf(t)).length / s.length : 0; };
const contentWords = (t) => wordsOf(bodyOf(t)).map(w => w.toLowerCase().replace(/[’']s$/, '')).filter(w => w.length >= 4 && !STOP.has(w) && !/^\d+$/.test(w));
function phraseSet(t) {
  const w = contentWords(t), out = new Set(w);
  const all = wordsOf(bodyOf(t)).map(x => x.toLowerCase());
  for (let i = 0; i + 1 < all.length; i++) if (!STOP.has(all[i]) || !STOP.has(all[i + 1])) { if (all[i].length + all[i + 1].length >= 7) out.add(`${all[i]} ${all[i + 1]}`); }
  return out;
}

/** Compact difference between the generated and the final text: numbers and at most 12 changed words/phrases each way. */
export function diffMetrics(generated, final) {
  const g = String(generated || ''), f = String(final || '');
  const gw = wordsOf(bodyOf(g)).length, fw = wordsOf(bodyOf(f)).length;
  const go = wordsOf(firstLine(g)).length, fo = wordsOf(firstLine(f)).length;
  const gp = phraseSet(g), fp = phraseSet(f);
  const removed = [...gp].filter(x => !fp.has(x)), added = [...fp].filter(x => !gp.has(x));
  const rank = (list) => list.sort((a, b) => b.split(' ').length - a.split(' ').length || b.length - a.length).slice(0, 12);
  const ctaG = hasCta(g), ctaF = hasCta(f);
  return {
    opening_words: { from: go, to: fo, delta: fo - go },
    words: { from: gw, to: fw, delta: fw - gw, ratio: gw ? Math.round((fw / gw) * 100) / 100 : 1 },
    emoji: { from: countOf(EMOJI, g), to: countOf(EMOJI, f) },
    hashtags: { from: countOf(HASHTAG, g), to: countOf(HASHTAG, f) },
    cta: ctaG === ctaF ? (ctaF ? 'kept' : 'none') : ctaF ? 'added' : 'removed',
    sentence_words: { from: Math.round(avgSentence(g) * 10) / 10, to: Math.round(avgSentence(f) * 10) / 10 },
    removed: rank(removed), added: rank(added),
    changed: g.trim() !== f.trim()
  };
}

// ----------------------------------------------------------------- recording (never throws into the caller)
const safe = (fn) => (...a) => { try { return fn(...a); } catch (e) { console.warn('[learn] signal not recorded:', e.message); return null; } };
const insert = (kind, { draft_id = null, story_id = null, topic = null, source_id = null, value = null, metrics = {} } = {}) =>
  run('INSERT INTO signals(kind, draft_id, story_id, topic, source_id, value, metrics_json, created_at) VALUES(?,?,?,?,?,?,?,?)', kind, draft_id, story_id, topic, source_id, value, JSON.stringify(metrics), now());

/** The text Byline generated for a draft: its latest "generated" / "regenerated" version (draft_versions already keeps it). */
function generatedSections(draftId) {
  const v = get("SELECT sections_json FROM draft_versions WHERE draft_id = ? AND note IN ('generated', 'regenerated') ORDER BY id DESC LIMIT 1", draftId);
  return v ? parse(v.sections_json, null) : null;
}

/** On approve / publish / mark-published: one draft_edit signal per draft (the latest stage wins). */
export const recordDraftEdit = safe((draft, stage) => {
  if (!draft || draft.channel === 'video') return null;
  const gen = generatedSections(draft.id);
  if (!gen) return null;
  const m = { ...diffMetrics(publicText({ ...draft, sections: gen }), publicText(draft)), stage, channel: draft.channel, format: draft.format };
  run("DELETE FROM signals WHERE kind = 'draft_edit' AND draft_id = ?", draft.id);
  insert('draft_edit', { draft_id: draft.id, story_id: draft.story_id, metrics: m });
  return m;
});
export const recordRegenerate = safe((draft, { scope = 'whole', angle = null, format = null, section_kind = null } = {}) =>
  insert('regenerate', { draft_id: draft.id, story_id: draft.story_id, value: scope, metrics: { angle, format, section_kind, from_angle: draft.angle, from_format: draft.format } }));
export const recordVisual = safe((draft, style, from = null) =>
  insert('visual', { draft_id: draft.id, story_id: draft.story_id, value: style, metrics: { from, format: draft.format, channel: draft.channel } }));
/** Story feedback: one row per topic and per source, so topics and sources can be weighed separately. */
export const recordStory = safe((storyId, action, topics = [], sourceIds = []) => {
  for (const t of [...new Set(topics)].filter(Boolean)) insert(`story_${action}`, { story_id: storyId, topic: t });
  for (const s of [...new Set(sourceIds)].filter(x => x != null)) insert(`story_${action}`, { story_id: storyId, source_id: s });
});

// ----------------------------------------------------------------- analysis
const STYLE_DEFAULTS = { hook_max_words: null, emoji_policy: null, hashtag_count: null, cta_style: null, max_sentence_words: null, banned_phrases: [], preferred_phrases: [] };
export const styleOf = (s = getSettings()) => ({ ...STYLE_DEFAULTS, ...(s.writing_profile?.style || {}) });
const median = (xs) => { const a = [...xs].sort((x, y) => x - y); return a.length ? a[Math.floor((a.length - 1) / 2)] : 0; };
const pct = (x) => `${Math.round(x * 100)}%`;
const confidence = (hits, total) => Math.round((hits / total) * (1 - 1 / (hits + 1)) * 100) / 100;
const passes = (hits, total, o) => hits >= o.minCount && total > 0 && hits / total >= o.minShare;
const LENGTHS = ['short', 'medium', 'long'];
const VISUAL_NAMES = { chart: 'verified chart', card: 'text card', diagram: 'diagram', upload: 'your own upload', import: 'imported image' };

/**
 * Deterministic rules over the last `days` days. Returns candidate suggestions:
 * { key, title, evidence, change: { setting, path, op, value }, confidence, hits, total }
 */
export function analyze({ days = WINDOW_DAYS, minCount = MIN_COUNT, minShare = MIN_SHARE, at = Date.now(), settings = getSettings() } = {}) {
  const o = { minCount, minShare };
  const since = new Date(at - days * 864e5).toISOString();
  const sig = (kind) => all('SELECT * FROM signals WHERE kind = ? AND created_at >= ? ORDER BY id DESC', kind, since).map(r => ({ ...r, m: parse(r.metrics_json, {}) }));
  const style = styleOf(settings);
  const out = [];
  const push = (x) => out.push({ ...x, confidence: confidence(x.hits, x.total) });

  const edits = sig('draft_edit').filter(e => e.m.changed !== false);
  const N = edits.length;
  if (N) {
    // opening line
    const shorter = edits.filter(e => e.m.opening_words?.delta <= -2);
    if (passes(shorter.length, N, o)) {
      const to = Math.max(6, median(shorter.map(e => e.m.opening_words.to)));
      if (style.hook_max_words == null || style.hook_max_words > to) push({ key: 'style.hook_max_words', title: `Keep opening lines to about ${to} words`,
        evidence: `You shortened the opening line in ${shorter.length} of your last ${N} drafts (to a median of ${to} words).`,
        change: { setting: 'writing_profile', path: ['style', 'hook_max_words'], op: 'set', value: to }, hits: shorter.length, total: N });
    }
    // emojis
    const hadEmoji = edits.filter(e => e.m.emoji?.from > 0), cutEmoji = hadEmoji.filter(e => e.m.emoji.to < e.m.emoji.from);
    if (passes(cutEmoji.length, hadEmoji.length, o) && style.emoji_policy !== 'none') push({ key: 'style.emoji_policy', title: 'Leave emojis out',
      evidence: `You removed emojis in ${cutEmoji.length} of the ${hadEmoji.length} drafts that had them.`,
      change: { setting: 'writing_profile', path: ['style', 'emoji_policy'], op: 'set', value: 'none' }, hits: cutEmoji.length, total: hadEmoji.length });
    const addEmoji = edits.filter(e => e.m.emoji?.to > e.m.emoji?.from);
    if (passes(addEmoji.length, N, o) && style.emoji_policy !== 'few') push({ key: 'style.emoji_policy', title: 'Allow a couple of emojis',
      evidence: `You added emojis in ${addEmoji.length} of your last ${N} drafts.`,
      change: { setting: 'writing_profile', path: ['style', 'emoji_policy'], op: 'set', value: 'few' }, hits: addEmoji.length, total: N });
    // hashtags: the count you settle on
    const tagEdits = edits.filter(e => e.m.hashtags && e.m.hashtags.to !== e.m.hashtags.from);
    if (tagEdits.length >= minCount) {
      const counts = {}; for (const e of tagEdits) counts[e.m.hashtags.to] = (counts[e.m.hashtags.to] || 0) + 1;
      const [mode, hits] = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
      if (passes(hits, tagEdits.length, o) && style.hashtag_count !== Number(mode)) push({ key: 'style.hashtag_count', title: Number(mode) ? `Use ${mode} hashtag${mode === '1' ? '' : 's'}` : 'No hashtags',
        evidence: `In ${hits} of the ${tagEdits.length} drafts where you changed hashtags, you ended with ${mode}.`,
        change: { setting: 'writing_profile', path: ['style', 'hashtag_count'], op: 'set', value: Number(mode) }, hits, total: tagEdits.length });
    }
    // call to action
    const hadCta = edits.filter(e => ['kept', 'removed'].includes(e.m.cta)), cutCta = hadCta.filter(e => e.m.cta === 'removed');
    if (passes(cutCta.length, hadCta.length, o) && style.cta_style !== 'none') push({ key: 'style.cta_style', title: 'End without a call to action',
      evidence: `You removed the closing question or call to action in ${cutCta.length} of the ${hadCta.length} drafts that had one.`,
      change: { setting: 'writing_profile', path: ['style', 'cta_style'], op: 'set', value: 'none' }, hits: cutCta.length, total: hadCta.length });
    const noCta = edits.filter(e => ['none', 'added'].includes(e.m.cta)), addCta = noCta.filter(e => e.m.cta === 'added');
    if (passes(addCta.length, noCta.length, o) && style.cta_style !== 'question') push({ key: 'style.cta_style', title: 'End with a question',
      evidence: `You added a closing question in ${addCta.length} of the ${noCta.length} drafts that ended without one.`,
      change: { setting: 'writing_profile', path: ['style', 'cta_style'], op: 'set', value: 'question' }, hits: addCta.length, total: noCta.length });
    // overall length → the writing profile's length
    const cut = edits.filter(e => e.m.words?.ratio <= 0.85), grew = edits.filter(e => e.m.words?.ratio >= 1.15);
    const cur = LENGTHS.indexOf(settings.writing_profile?.length || 'medium');
    if (passes(cut.length, N, o) && cur > 0) push({ key: 'profile.length', title: LENGTHS[cur - 1] === 'short' ? 'Write shorter drafts' : 'Write medium-length drafts',
      evidence: `You cut ${cut.length} of your last ${N} drafts by 15% or more (median ${pct(1 - median(cut.map(e => e.m.words.ratio)))} shorter).`,
      change: { setting: 'writing_profile', path: ['length'], op: 'set', value: LENGTHS[cur - 1] }, hits: cut.length, total: N });
    if (passes(grew.length, N, o) && cur < 2 && cur >= 0) push({ key: 'profile.length', title: LENGTHS[cur + 1] === 'long' ? 'Write longer drafts' : 'Write medium-length drafts',
      evidence: `You lengthened ${grew.length} of your last ${N} drafts by 15% or more.`,
      change: { setting: 'writing_profile', path: ['length'], op: 'set', value: LENGTHS[cur + 1] }, hits: grew.length, total: N });
    // sentence length
    const tighter = edits.filter(e => e.m.sentence_words && e.m.sentence_words.from && e.m.sentence_words.to <= e.m.sentence_words.from - 3);
    if (passes(tighter.length, N, o)) {
      const to = Math.max(10, Math.round(median(tighter.map(e => e.m.sentence_words.to)) * 1.4));
      if (style.max_sentence_words == null || style.max_sentence_words > to) push({ key: 'style.max_sentence_words', title: `Keep sentences under about ${to} words`,
        evidence: `You broke up long sentences in ${tighter.length} of your last ${N} drafts (average sentence ${median(tighter.map(e => e.m.sentence_words.from))} → ${median(tighter.map(e => e.m.sentence_words.to))} words).`,
        change: { setting: 'writing_profile', path: ['style', 'max_sentence_words'], op: 'set', value: to }, hits: tighter.length, total: N });
    }
    // words and phrases you keep removing / adding
    const rem = {}, add = {};
    for (const e of edits) { for (const w of e.m.removed || []) rem[w] = (rem[w] || 0) + 1; for (const w of e.m.added || []) add[w] = (add[w] || 0) + 1; }
    const banned = new Set((style.banned_phrases || []).map(x => x.toLowerCase())), preferred = new Set((style.preferred_phrases || []).map(x => x.toLowerCase()));
    for (const [w, hits] of Object.entries(rem).sort((a, b) => b[1] - a[1]).slice(0, 3)) {
      if (!passes(hits, N, o) || banned.has(w)) continue;
      push({ key: `style.ban:${w}`, title: `Avoid “${w}”`, evidence: `You deleted “${w}” from ${hits} of your last ${N} drafts.`,
        change: { setting: 'writing_profile', path: ['style', 'banned_phrases'], op: 'add', value: w }, hits, total: N });
    }
    for (const [w, hits] of Object.entries(add).sort((a, b) => b[1] - a[1]).slice(0, 3)) {
      if (!passes(hits, N, o) || preferred.has(w)) continue;
      push({ key: `style.prefer:${w}`, title: `Use “${w}” more`, evidence: `You added “${w}” to ${hits} of your last ${N} drafts.`,
        change: { setting: 'writing_profile', path: ['style', 'preferred_phrases'], op: 'add', value: w }, hits, total: N });
    }
  }

  // default visual: the style you switch to
  const vis = sig('visual');
  if (vis.length >= minCount) {
    const counts = {}; for (const v of vis) counts[v.value] = (counts[v.value] || 0) + 1;
    const [style0, hits] = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
    if (['chart', 'card', 'diagram'].includes(style0) && passes(hits, vis.length, o) && settings.default_visual !== style0)
      push({ key: 'visual.default', title: `Start drafts with a ${VISUAL_NAMES[style0]}`, evidence: `You switched the visual to a ${VISUAL_NAMES[style0]} ${hits} of the last ${vis.length} times you changed it.`,
        change: { setting: 'default_visual', path: [], op: 'set', value: style0 }, hits, total: vis.length });
  }

  // topic and source weights from dismissed vs saved stories
  const lw = settings.learned_weights || { topic: {}, source: {} };
  const tally = (field) => {
    const t = {};
    for (const r of all(`SELECT kind, ${field} AS k, COUNT(DISTINCT story_id) AS n FROM signals WHERE kind IN ('story_dismissed', 'story_saved', 'story_useful') AND ${field} IS NOT NULL AND created_at >= ? GROUP BY kind, ${field}`, since)) {
      t[r.k] ||= { down: 0, up: 0 };
      if (r.kind === 'story_dismissed') t[r.k].down += r.n; else t[r.k].up += r.n;
    }
    return t;
  };
  for (const [topic, c] of Object.entries(tally('topic'))) {
    const total = c.down + c.up;
    if (passes(c.down, total, o) && !(lw.topic?.[topic] <= -0.2)) push({ key: `weight.topic:${topic}`, title: `Show fewer “${topic}” stories`, evidence: `You dismissed ${c.down} of the ${total} “${topic}” stories you reacted to.`,
      change: { setting: 'learned_weights', path: ['topic', topic], op: 'set', value: -0.2 }, hits: c.down, total });
    if (passes(c.up, total, o) && !(lw.topic?.[topic] >= 0.2)) push({ key: `weight.topic:${topic}`, title: `Show more “${topic}” stories`, evidence: `You saved or marked useful ${c.up} of the ${total} “${topic}” stories you reacted to.`,
      change: { setting: 'learned_weights', path: ['topic', topic], op: 'set', value: 0.2 }, hits: c.up, total });
  }
  const names = Object.fromEntries(all('SELECT id, name FROM sources').map(r => [String(r.id), r.name]));
  for (const [sid, c] of Object.entries(tally('source_id'))) {
    const total = c.down + c.up, name = names[sid] || `source #${sid}`;
    if (passes(c.down, total, o) && !(lw.source?.[sid] <= -0.2)) push({ key: `weight.source:${sid}`, title: `Rank ${name} lower`, evidence: `You dismissed ${c.down} of the ${total} stories from ${name} you reacted to.`,
      change: { setting: 'learned_weights', path: ['source', sid], op: 'set', value: -0.2 }, hits: c.down, total });
    if (passes(c.up, total, o) && !(lw.source?.[sid] >= 0.2)) push({ key: `weight.source:${sid}`, title: `Rank ${name} higher`, evidence: `You saved or marked useful ${c.up} of the ${total} stories from ${name} you reacted to.`,
      change: { setting: 'learned_weights', path: ['source', sid], op: 'set', value: 0.2 }, hits: c.up, total });
  }
  return out;
}

/** Summary numbers for the card ("what Byline has noticed"), counts only. */
export function signalStats({ days = WINDOW_DAYS, at = Date.now() } = {}) {
  const since = new Date(at - days * 864e5).toISOString();
  const n = (kind) => get('SELECT COUNT(*) AS n FROM signals WHERE kind = ? AND created_at >= ?', kind, since).n;
  const nd = (kind) => get('SELECT COUNT(DISTINCT story_id) AS n FROM signals WHERE kind = ? AND created_at >= ?', kind, since).n;
  const drafts = get("SELECT COUNT(*) AS n FROM drafts WHERE created_at >= ? AND channel != 'video'", since).n;
  const regenDrafts = get("SELECT COUNT(DISTINCT draft_id) AS n FROM signals WHERE kind = 'regenerate' AND created_at >= ?", since).n;
  return { days, draft_edits: n('draft_edit'), regenerations: n('regenerate'), regenerated_drafts: regenDrafts, drafts, visual_changes: n('visual'), dismissed: nd('story_dismissed'), saved: nd('story_saved') + nd('story_useful') };
}

// ----------------------------------------------------------------- suggestions: store, apply, ignore, undo
const hydrateSug = (r) => r && ({ ...r, change: parse(r.change_json, null), before: parse(r.before_json, null), change_json: undefined, before_json: undefined });

/** Run the analyzer and store new suggestions. An open, applied, or recently ignored or undone suggestion for the same change is not repeated. */
export function runAnalysis(opts = {}) {
  const found = analyze(opts);
  const created = [];
  for (const c of found) {
    const same = get("SELECT id, status, decided_at, undone_at FROM suggestions WHERE key = ? AND change_json = ? ORDER BY id DESC LIMIT 1", c.key, JSON.stringify(c.change));
    // ignored or undone: not suggested again for 30 days
    const quiet = same && ['ignored', 'undone'].includes(same.status) && Date.now() - Date.parse(same.undone_at || same.decided_at) < WINDOW_DAYS * 864e5;
    if (same && (same.status === 'open' || same.status === 'applied' || quiet)) {
      if (same.status === 'open') run('UPDATE suggestions SET evidence = ?, confidence = ?, title = ? WHERE id = ?', c.evidence, c.confidence, c.title, same.id);
      continue;
    }
    // a newer opposite suggestion for the same key replaces an older open one
    run("UPDATE suggestions SET status = 'superseded', decided_at = ? WHERE key = ? AND status = 'open'", now(), c.key);
    const r = run('INSERT INTO suggestions(key, status, title, evidence, change_json, confidence, created_at) VALUES(?,?,?,?,?,?,?)', c.key, 'open', c.title, c.evidence, JSON.stringify(c.change), c.confidence, now());
    created.push(Number(r.lastInsertRowid));
  }
  cacheSet('learn:last_run', now());
  return { found: found.length, created: created.length };
}

/** Weekly from the scheduler: once every 7 days. */
export function weeklyAnalysis() {
  if (cacheGet('learn:last_run', 24 * 7)) return null;
  return runAnalysis();
}

const clone = (v) => (v === undefined ? undefined : structuredClone(v));
function getPath(obj, path) { return path.reduce((o, k) => (o == null ? undefined : o[k]), obj); }
function setPath(obj, path, value) {
  if (!path.length) return value;
  const root = obj && typeof obj === 'object' ? obj : {};
  let o = root;
  for (const k of path.slice(0, -1)) { if (!o[k] || typeof o[k] !== 'object') o[k] = {}; o = o[k]; }
  if (value === undefined) delete o[path[path.length - 1]]; else o[path[path.length - 1]] = value;
  return root;
}
const ALLOWED_SETTINGS = new Set(['writing_profile', 'default_visual', 'learned_weights']);

export function applySuggestion(id) {
  const s = hydrateSug(get('SELECT * FROM suggestions WHERE id = ?', id));
  if (!s) throw Object.assign(new Error('Suggestion not found'), { status: 404 });
  if (s.status !== 'open') throw Object.assign(new Error(`This suggestion is already ${s.status}.`), { status: 409 });
  const { setting, path, op, value } = s.change;
  if (!ALLOWED_SETTINGS.has(setting)) throw Object.assign(new Error('Not a setting suggestions may change'), { status: 400 });
  const cur = getSettings()[setting];
  const before = clone(getPath(cur, path));
  let next;
  if (op === 'add') { const list = Array.isArray(before) ? [...before] : []; if (!list.map(x => String(x).toLowerCase()).includes(String(value).toLowerCase())) list.push(value); next = list; }
  else next = value;
  setSetting(setting, setPath(clone(cur) ?? (path.length ? {} : null), path, next));
  run("UPDATE suggestions SET status = 'applied', before_json = ?, decided_at = ? WHERE id = ?", JSON.stringify({ value: before ?? null, existed: before !== undefined }), now(), id);
  run('INSERT INTO learn_log(suggestion_id, action, setting, path_json, before_json, after_json, created_at) VALUES(?,?,?,?,?,?,?)', id, 'apply', setting, JSON.stringify(path), JSON.stringify(before ?? null), JSON.stringify(next), now());
  return hydrateSug(get('SELECT * FROM suggestions WHERE id = ?', id));
}

export function undoSuggestion(id) {
  const s = hydrateSug(get('SELECT * FROM suggestions WHERE id = ?', id));
  if (!s) throw Object.assign(new Error('Suggestion not found'), { status: 404 });
  if (s.status !== 'applied') throw Object.assign(new Error('Only an applied suggestion can be undone.'), { status: 409 });
  const { setting, path, op, value } = s.change;
  const cur = getSettings()[setting];
  const nowVal = clone(getPath(cur, path));
  let restored;
  if (op === 'add') restored = (Array.isArray(nowVal) ? nowVal : []).filter(x => String(x).toLowerCase() !== String(value).toLowerCase()); // only remove what this added
  else restored = s.before?.existed ? s.before.value : undefined;
  setSetting(setting, setPath(clone(cur) ?? {}, path, restored));
  run("UPDATE suggestions SET status = 'undone', undone_at = ? WHERE id = ?", now(), id);
  run('INSERT INTO learn_log(suggestion_id, action, setting, path_json, before_json, after_json, created_at) VALUES(?,?,?,?,?,?,?)', id, 'undo', setting, JSON.stringify(path), JSON.stringify(nowVal ?? null), JSON.stringify(restored ?? null), now());
  return hydrateSug(get('SELECT * FROM suggestions WHERE id = ?', id));
}

export function ignoreSuggestion(id) {
  const s = get('SELECT status FROM suggestions WHERE id = ?', id);
  if (!s) throw Object.assign(new Error('Suggestion not found'), { status: 404 });
  if (s.status !== 'open') throw Object.assign(new Error(`This suggestion is already ${s.status}.`), { status: 409 });
  run("UPDATE suggestions SET status = 'ignored', decided_at = ? WHERE id = ?", now(), id);
  run('INSERT INTO learn_log(suggestion_id, action, setting, created_at) VALUES(?,?,?,?)', id, 'ignore', null, now());
  return hydrateSug(get('SELECT * FROM suggestions WHERE id = ?', id));
}

export function suggestionsView() {
  return {
    open: all("SELECT * FROM suggestions WHERE status = 'open' ORDER BY confidence DESC, id DESC").map(hydrateSug),
    applied: all("SELECT * FROM suggestions WHERE status = 'applied' ORDER BY decided_at DESC LIMIT 20").map(hydrateSug),
    log: all('SELECT l.*, s.title FROM learn_log l LEFT JOIN suggestions s ON s.id = l.suggestion_id ORDER BY l.id DESC LIMIT 20').map(r => ({ ...r, path: parse(r.path_json, []), before: parse(r.before_json, null), after: parse(r.after_json, null), path_json: undefined, before_json: undefined, after_json: undefined })),
    style: styleOf(), default_visual: getSettings().default_visual || null, learned_weights: getSettings().learned_weights || { topic: {}, source: {} },
    stats: signalStats(), last_run: cacheGet('learn:last_run', 24 * 365) || null,
    thresholds: { days: WINDOW_DAYS, min_count: MIN_COUNT, min_share: MIN_SHARE }
  };
}

