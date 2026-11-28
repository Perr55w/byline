// Preference learning: signals are captured by the real route handlers, the analyzer stays silent below its
// thresholds, suggestions apply and undo exactly, and every generator honours the learned style profile.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.BYLINE_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'byline-learn-'));
let db, L, R = {}, storyIds = [];
before(async () => {
  db = await import('../src/db.js');
  L = await import('../src/learn.js');
  const { loadDemo } = await import('../src/demo.js');
  const { registerDrafts } = await import('../src/routes/drafts.js');
  const { registerContent } = await import('../src/routes/content.js');
  const { registerSystem } = await import('../src/routes/system.js');
  const route = (m, p, h) => { R[`${m} ${p}`] = h; };
  registerDrafts(route); registerContent(route); registerSystem(route);
  loadDemo();
  storyIds = db.all('SELECT id FROM stories ORDER BY score DESC').map(r => r.id);
});
const call = (key, params = {}, body = {}) => R[key]({ params, body, query: {}, req: { headers: {} } });
const clearSignals = () => { db.run('DELETE FROM signals'); db.run('DELETE FROM suggestions'); db.run('DELETE FROM learn_log'); };
const sig = (kind, metrics, extra = {}) => db.run('INSERT INTO signals(kind, draft_id, story_id, topic, source_id, value, metrics_json, created_at) VALUES(?,?,?,?,?,?,?,?)',
  kind, extra.draft_id ?? null, extra.story_id ?? null, extra.topic ?? null, extra.source_id ?? null, extra.value ?? null, JSON.stringify(metrics), extra.at || new Date().toISOString());
const edit = (o = {}) => ({ opening_words: { from: 20, to: 9, delta: -11 }, words: { from: 120, to: 118, ratio: 0.98 }, emoji: { from: 0, to: 0 }, hashtags: { from: 0, to: 0 }, cta: 'kept', sentence_words: { from: 15, to: 15 }, removed: [], added: [], changed: true, ...o });

async function editedDraft(storyId, { hook = 'Agents need audits.', dropClosing = true } = {}) {
  const { draft_id } = await call('POST /api/stories/:id/drafts', { id: storyId });
  const d = call('GET /api/drafts/:id', { id: draft_id });
  let sections = d.sections.map(s => s.kind === 'hook' ? { ...s, text: hook } : s.kind === 'perspective' ? { ...s, text: 'I would test this on our intake workflow first.' } : s);
  if (dropClosing) sections = sections.filter(s => s.kind !== 'closing');
  const d2 = call('PATCH /api/drafts/:id', { id: draft_id }, { sections });
  return { id: draft_id, hash: d2.current_hash, d: d2 };
}

test('signals: approve and mark-published record a compact draft diff (no copy of the text)', async () => {
  clearSignals();
  const { id, hash, d } = await editedDraft(storyIds[0]);
  assert.equal(d.blocking, 0, JSON.stringify(d.flags));
  call('POST /api/drafts/:id/approve', { id }, { hash, no_image: true });
  let rows = db.all("SELECT * FROM signals WHERE kind = 'draft_edit' AND draft_id = ?", id);
  assert.equal(rows.length, 1);
  const m = JSON.parse(rows[0].metrics_json);
  assert.ok(m.opening_words.delta < 0, 'opening line got shorter');
  assert.equal(m.opening_words.to, 3);
  assert.equal(m.cta, 'removed');
  assert.equal(m.stage, 'approve');
  assert.ok(Array.isArray(m.removed) && m.removed.length <= 12);
  assert.ok(rows[0].metrics_json.length < 2000, 'a compact summary, not the text');
  call('POST /api/drafts/:id/mark-published', { id }, {});
  rows = db.all("SELECT * FROM signals WHERE kind = 'draft_edit' AND draft_id = ?", id);
  assert.equal(rows.length, 1, 'one signal per draft: the latest stage replaces the earlier one');
  assert.equal(JSON.parse(rows[0].metrics_json).stage, 'mark-published');
});

test('signals: regenerate, visual switches, dismissed and saved stories', async () => {
  clearSignals();
  const { draft_id } = await call('POST /api/stories/:id/drafts', { id: storyIds[1] });
  await call('POST /api/drafts/:id/regenerate', { id: draft_id }, { angle: 'experiment' });
  const rg = db.all("SELECT * FROM signals WHERE kind = 'regenerate'");
  assert.equal(rg.length, 1); assert.equal(rg[0].value, 'whole'); assert.equal(JSON.parse(rg[0].metrics_json).angle, 'experiment');
  assert.ok(db.get("SELECT id FROM draft_versions WHERE draft_id = ? AND note = 'regenerated'", draft_id), 'the regenerated baseline is kept as a version');
  call('POST /api/drafts/:id/visual', { id: draft_id }, { kind: 'diagram' });
  call('POST /api/drafts/:id/visual', { id: draft_id }, { kind: 'card' });
  assert.deepEqual(db.all("SELECT value FROM signals WHERE kind = 'visual' ORDER BY id").map(r => r.value), ['diagram', 'card']);
  const story = db.hydrate(db.get('SELECT * FROM stories WHERE id = ?', storyIds[2]));
  call('POST /api/stories/:id/feedback', { id: story.id }, { kind: 'off_topic' });
  const dis = db.all("SELECT * FROM signals WHERE kind = 'story_dismissed'");
  assert.deepEqual(dis.filter(r => r.topic).map(r => r.topic).sort(), [...story.topics].sort());
  assert.ok(dis.some(r => r.source_id != null), 'by source id too');
  call('POST /api/stories/:id/save', { id: storyIds[3] }, { collection: 'Read later' });
  assert.ok(db.get("SELECT id FROM signals WHERE kind = 'story_saved' AND story_id = ?", storyIds[3]));
});

test('analyzer: nothing below 5 occurrences or below 70% consistency', () => {
  clearSignals();
  for (let i = 0; i < 4; i++) sig('draft_edit', edit());
  assert.equal(L.analyze().filter(s => s.key === 'style.hook_max_words').length, 0, '4 of 4 is not enough evidence');
  for (let i = 0; i < 3; i++) sig('draft_edit', edit({ opening_words: { from: 12, to: 12, delta: 0 } }));
  sig('draft_edit', edit()); // 5 shortened of 8 = 62%
  assert.equal(L.analyze().filter(s => s.key === 'style.hook_max_words').length, 0, '62% is not consistent enough');
  // old evidence (outside 30 days) does not count
  for (let i = 0; i < 6; i++) sig('draft_edit', edit(), { at: new Date(Date.now() - 40 * 864e5).toISOString() });
  assert.equal(L.analyze().filter(s => s.key === 'style.hook_max_words').length, 0);
  L.runAnalysis();
  assert.equal(db.get("SELECT COUNT(*) AS n FROM suggestions WHERE key = 'style.hook_max_words'").n, 0);
});

test('analyzer: clears the bar with evidence, a concrete change and a confidence', () => {
  clearSignals();
  for (let i = 0; i < 8; i++) sig('draft_edit', edit({ emoji: { from: 2, to: 0 }, cta: 'removed', removed: ['game changer'] }));
  for (let i = 0; i < 2; i++) sig('draft_edit', edit({ opening_words: { from: 10, to: 10, delta: 0 }, emoji: { from: 1, to: 1 }, cta: 'kept' }));
  const out = L.analyze();
  const hook = out.find(s => s.key === 'style.hook_max_words');
  assert.ok(hook);
  assert.equal(hook.evidence, 'You shortened the opening line in 8 of your last 10 drafts (to a median of 9 words).');
  assert.deepEqual(hook.change, { setting: 'writing_profile', path: ['style', 'hook_max_words'], op: 'set', value: 9 });
  assert.ok(hook.confidence > 0.6 && hook.confidence < 1);
  assert.ok(out.find(s => s.key === 'style.emoji_policy' && s.change.value === 'none'));
  assert.ok(out.find(s => s.key === 'style.cta_style' && s.change.value === 'none'));
  assert.ok(out.find(s => s.key === 'style.ban:game changer'));
  // visual default and topic/source weights
  for (let i = 0; i < 5; i++) sig('visual', {}, { value: 'diagram' });
  sig('visual', {}, { value: 'card' });
  for (let i = 1; i <= 6; i++) sig('story_dismissed', {}, { story_id: 1000 + i, topic: 'Analytics' });
  sig('story_saved', {}, { story_id: 2000, topic: 'Analytics' });
  for (let i = 1; i <= 3; i++) sig('story_dismissed', {}, { story_id: 3000 + i, topic: 'Evaluation' }); // only 3: no suggestion
  const out2 = L.analyze();
  assert.ok(out2.find(s => s.key === 'visual.default' && s.change.value === 'diagram'));
  const t = out2.find(s => s.key === 'weight.topic:Analytics');
  assert.equal(t.evidence, 'You dismissed 6 of the 7 “Analytics” stories you reacted to.');
  assert.ok(!out2.find(s => s.key === 'weight.topic:Evaluation'));
});

test('suggestions: never applied by themselves; apply, undo and ignore are exact and logged', () => {
  clearSignals();
  db.setSetting('writing_profile', { ...db.getSettings().writing_profile, style: { banned_phrases: ['synergy'] } });
  for (let i = 0; i < 6; i++) sig('draft_edit', edit({ removed: ['game changer'] }));
  const before = JSON.stringify(db.getSettings());
  L.runAnalysis();
  assert.equal(JSON.stringify(db.getSettings()), before, 'running the analyzer changes no setting');
  const v = call('GET /api/learn/suggestions');
  const hook = v.open.find(s => s.key === 'style.hook_max_words');
  const ban = v.open.find(s => s.key === 'style.ban:game changer');
  assert.ok(hook && ban);
  call('POST /api/learn/suggestions/:id/apply', { id: hook.id });
  call('POST /api/learn/suggestions/:id/apply', { id: ban.id });
  let st = db.getSettings().writing_profile.style;
  assert.equal(st.hook_max_words, 9);
  assert.deepEqual(st.banned_phrases, ['synergy', 'game changer']);
  assert.equal(db.all("SELECT * FROM learn_log WHERE action = 'apply'").length, 2);
  // someone edits another style field in between: undo only reverts its own change
  db.setSetting('writing_profile', { ...db.getSettings().writing_profile, style: { ...st, emoji_policy: 'few' } });
  call('POST /api/learn/suggestions/:id/undo', { id: ban.id });
  call('POST /api/learn/suggestions/:id/undo', { id: hook.id });
  st = db.getSettings().writing_profile.style;
  assert.deepEqual(st.banned_phrases, ['synergy']);
  assert.equal('hook_max_words' in st, false, 'restored to "not set"');
  assert.equal(st.emoji_policy, 'few');
  assert.equal(db.get('SELECT status FROM suggestions WHERE id = ?', hook.id).status, 'undone');
  assert.equal(db.all("SELECT * FROM learn_log WHERE action = 'undo'").length, 2);
  assert.throws(() => L.undoSuggestion(hook.id), /Only an applied/);
  // ignore: hidden and not suggested again on the next run
  const open = call('GET /api/learn/suggestions').open;
  for (const s of open) call('POST /api/learn/suggestions/:id/ignore', { id: s.id });
  L.runAnalysis();
  assert.deepEqual(call('GET /api/learn/suggestions').open.map(s => [s.key, s.change.value]), []);
});

test('learned topic and source weights feed ranking preferences; default visual is used for new drafts', async () => {
  const { storyPreferences } = await import('../src/store.js');
  db.setSetting('learned_weights', { topic: { Analytics: -0.2 }, source: { 7: 0.2 } });
  const p = storyPreferences();
  assert.equal(p.topic.Analytics, -0.2);
  assert.equal(p.source[7], 0.2);
  db.setSetting('learned_weights', { topic: {}, source: {} });
  db.setSetting('default_visual', 'diagram');
  const { draft_id } = await call('POST /api/stories/:id/drafts', { id: storyIds[0] });
  const d = call('GET /api/drafts/:id', { id: draft_id });
  assert.equal(d.image.origin, 'diagram');
  db.setSetting('default_visual', null);
});

// ----- the generators honour the style profile -----
const STYLE = { hook_max_words: 6, emoji_policy: 'none', hashtag_count: 2, cta_style: 'none', banned_phrases: ['headline'], max_sentence_words: 18 };
const words = (t) => t.trim().split(/\s+/).filter(Boolean).length;

test('local templates honour the style profile; an empty profile changes nothing', async () => {
  const { local } = await import('../src/ai/local.js');
  const { loadStory } = await import('../src/store.js');
  const ctx = loadStory(storyIds[0]);
  const base = { ...ctx, format: 'long', angle: 'tradeoff', notes: [{ include: 1, text: 'My headline note stays exactly as I wrote it.' }], experiences: [], channel: 'linkedin' };
  const plain = await local.draft({ ...base, profile: { tone: 'measured' } });
  assert.deepEqual(plain, await local.draftRaw(base), 'no style: identical to the templates');
  const styled = await local.draft({ ...base, profile: { tone: 'measured', style: STYLE } });
  const hook = styled.find(s => s.kind === 'hook').text;
  assert.ok(words(hook) <= 6, `hook "${hook}" has at most 6 words`);
  assert.ok(!styled.some(s => s.kind === 'closing'), 'no call to action');
  const tags = styled.find(s => s.kind === 'hashtags');
  assert.equal(tags.text.split(' ').length, 2);
  assert.ok(tags.text.split(' ').every(t => /^#\p{L}/u.test(t)));
  assert.ok(styled.indexOf(tags) < styled.findIndex(s => s.kind === 'sources'), 'hashtags sit above the sources');
  for (const s of styled.filter(x => !['perspective', 'sources'].includes(x.kind))) {
    assert.doesNotMatch(s.text, /headline/i, `${s.kind} avoids the banned word`);
    assert.doesNotMatch(s.text, /\p{Extended_Pictographic}/u);
  }
  assert.equal(styled.find(s => s.kind === 'perspective').text, 'My headline note stays exactly as I wrote it.', 'the owner’s own words are never edited');
  const { applyStyle } = await import('../src/ai/style.js');
  const [split] = applyStyle([{ id: 'insight', kind: 'insight', text: 'Adopting this could speed teams up in the first quarter of use; it also shifts cost, control and risk to places most teams have not mapped yet.' }], { max_sentence_words: 18 });
  assert.equal(split.text, 'Adopting this could speed teams up in the first quarter of use. It also shifts cost, control and risk to places most teams have not mapped yet.');
  // a closing question is added when asked for, and hashtags can be turned off entirely
  const q = await local.draft({ ...base, format: 'short', profile: { style: { cta_style: 'question', hashtag_count: 0 } } });
  assert.ok(q.some(s => s.kind === 'closing'));
  assert.ok(!q.some(s => s.kind === 'hashtags'));
});

test('LLM providers get the style rules in the prompt and the result is enforced', async () => {
  const { makeLLMProvider } = await import('../src/ai/llm.js');
  const { loadStory } = await import('../src/store.js');
  const ctx = loadStory(storyIds[0]);
  let prompt = '';
  const provider = makeLLMProvider({ name: 'fake', ask: async (op, instruction) => {
    prompt = instruction;
    const shape = JSON.parse(instruction.match(/exact structure and keep ids: (\[.*?\])\.\n/s)[1]);
    return { sections: shape.map(s => ({ ...s, text: s.kind === 'hook' ? 'This headline is a total game changer for every single team out there 🚀🚀' : s.kind === 'closing' ? 'What do you think? 🙌' : `Body for ${s.kind} with the headline. #Hype` })) };
  } });
  const out = await provider.draft({ ...ctx, format: 'short', angle: 'tradeoff', notes: [], experiences: [], channel: 'linkedin', profile: { tone: 'measured', style: STYLE } });
  assert.match(prompt, /Style rules learned from the author's own edits/);
  assert.match(prompt, /at most 6 words/);
  assert.match(prompt, /Never use these words or phrases: "headline"/);
  assert.doesNotMatch(prompt, /"style":/, 'the raw style object is not repeated in the profile JSON');
  const hook = out.find(s => s.kind === 'hook').text;
  assert.ok(words(hook) <= 6, hook);
  assert.ok(!out.some(s => s.kind === 'closing'));
  for (const s of out.filter(x => !['perspective', 'sources'].includes(x.kind))) {
    assert.doesNotMatch(s.text, /🚀|🙌/);
    assert.doesNotMatch(s.text, /headline/i);
    if (s.kind !== 'hashtags') assert.doesNotMatch(s.text, /#Hype/);
  }
  assert.equal(out.find(s => s.kind === 'hashtags').text.split(' ').length, 2);
});

test('diffMetrics measures the edit', () => {
  const m = L.diffMetrics('This is a very long opening line about the release that goes on and on. More text 🚀 here.\n\nWhat do you think?', 'Short hook.\n\nMore text here. #AI #PM');
  assert.equal(m.opening_words.to, 2);
  assert.ok(m.opening_words.delta < -5);
  assert.deepEqual(m.emoji, { from: 1, to: 0 });
  assert.deepEqual(m.hashtags, { from: 0, to: 2 });
  assert.equal(m.cta, 'removed');
});
