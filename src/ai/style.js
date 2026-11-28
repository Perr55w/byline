// The writing-style profile (Settings → Suggestions, stored as writing_profile.style) applied to generated drafts.
// Every generator honours it: the local templates through applyStyle(), the LLM providers through stylePrompt() in
// the prompt and applyStyle() on the result as a hard guarantee. Only generated text is touched: the owner's own
// perspective notes, approved experiences and the source list are never rewritten. Nothing is invented: hashtags come
// from the story's own topics and companies, and a closing question is a neutral prompt, not an opinion.

const EMOJI = /(?:\p{Extended_Pictographic}(?:️|‍\p{Extended_Pictographic})*)/gu;
const HASHTAG = /(^|\s)#[\p{L}\p{N}_]+/gu;
const KEEP = new Set(['sources', 'perspective', 'experience', 'checklist']);
const NEUTRAL_QUESTION = 'What would you want to see before putting this into a production workflow?';

export const styleFrom = (profile) => (profile && typeof profile.style === 'object' && profile.style) || {};
const words = (t) => String(t || '').trim().split(/\s+/).filter(Boolean);
const sentences = (t) => String(t || '').split(/(?<=[.!?…][”"’)\]]?)\s+(?=[“"'(\[]?[A-Z0-9#])/).map(s => s.trim()).filter(Boolean);
const tidy = (t) => t.replace(/[ \t]{2,}/g, ' ').replace(/\s+([,.;:!?])/g, '$1').replace(/([,;:])(?=[.!?])/g, '').replace(/^[\s,;:—–-]+/gm, '').replace(/\(\s*\)/g, '').trim();
const cap = (t) => t.replace(/^(\W*)(\p{Ll})/u, (_, a, b) => a + b.toUpperCase());

export function shortenHook(text, max) {
  if (!max || words(text).length <= max) return text;
  const first = sentences(text)[0] || text;
  if (words(first).length <= max) return first;
  const clause = first.split(/(?<=[,:;—–])\s+/)[0].replace(/[,:;—–]$/, '').trim();
  if (words(clause).length <= max && words(clause).length >= 3) return /[.!?…]$/.test(clause) ? clause : `${clause}.`;
  return `${words(first).slice(0, max).join(' ').replace(/[,;:—–-]+$/, '')}…`;
}

function splitLong(text, max) {
  if (!max) return text;
  return text.split(/(\n+)/).map(par => /^\n+$/.test(par) ? par : sentences(par).map(s => {
    if (words(s).length <= max) return s;
    const parts = s.split(/;\s+|\s+[—–]\s+|,\s+but\s+|,\s+and\s+(?=\w+\s+\w+\s+\w+)/).map(p => p.trim()).filter(Boolean);
    if (parts.length < 2 || parts.some(p => words(p).length < 3)) return s;
    return parts.map((p, i) => cap(i < parts.length - 1 ? p.replace(/[,;:]$/, '') + (/[.!?…]$/.test(p) ? '' : '.') : p)).join(' ');
  }).join(' ')).join('');
}

function removePhrase(text, phrase) {
  const p = String(phrase || '').trim();
  if (!p) return text;
  const re = new RegExp(`(^|[^\\p{L}\\p{N}])${p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+')}(?=$|[^\\p{L}\\p{N}])`, 'giu');
  return text.replace(re, '$1');
}

/** Hashtags for a story from its own topics and companies (never invented words). */
export function hashtagsFor(story = {}, n = 0) {
  const raw = [...(story.topics || []), ...(Array.isArray(story.companies) ? story.companies : [])].filter(t => t && !/^De-emphasize/i.test(t));
  const tags = [...new Set(raw.map(t => `#${String(t).replace(/&/g, 'and').split(/[^\p{L}\p{N}]+/u).filter(Boolean).map(w => w[0].toUpperCase() + w.slice(1)).join('')}`).filter(t => t.length > 2))];
  return tags.slice(0, Math.max(0, n));
}

/**
 * Apply the style profile to draft sections. Idempotent; an empty profile returns the sections unchanged.
 * style: { hook_max_words, emoji_policy: 'none'|'few', hashtag_count, cta_style: 'none'|'question', max_sentence_words, banned_phrases[] }
 */
export function applyStyle(sections, style = {}, { story = {}, channel = 'linkedin' } = {}) {
  if (!Array.isArray(sections) || !style || !Object.values(style).some(v => v != null && !(Array.isArray(v) && !v.length))) return sections;
  let out = sections.map(s => ({ ...s }));
  const gen = (s) => !KEEP.has(s.kind) && typeof s.text === 'string';
  const textual = channel !== 'video';
  for (const s of out) {
    if (!gen(s)) continue;
    let t = s.text;
    for (const p of style.banned_phrases || []) t = removePhrase(t, p);
    if (style.emoji_policy === 'none') t = t.replace(EMOJI, '');
    if (textual && style.hashtag_count != null && s.kind !== 'hashtags') t = t.replace(HASHTAG, '$1');
    if (textual && style.max_sentence_words) t = splitLong(t, style.max_sentence_words);
    if ((s.kind === 'hook' || s.kind === 'humor_variant') && style.hook_max_words) t = shortenHook(tidy(t), style.hook_max_words);
    s.text = t === s.text ? t : tidy(t);
  }
  if (style.emoji_policy === 'few') {
    let seen = 0;
    for (const s of out) if (gen(s)) s.text = s.text.replace(EMOJI, (m) => (++seen <= 2 ? m : ''));
  }
  if (!textual) return out;
  const before = () => { const i = out.findIndex(s => s.kind === 'sources'); return i < 0 ? out.length : i; };
  if (style.cta_style === 'none') out = out.filter(s => s.kind !== 'closing');
  if (style.cta_style === 'question' && !out.some(s => s.kind === 'closing')) out.splice(before(), 0, { id: 'closing', kind: 'closing', label: 'Closing', text: NEUTRAL_QUESTION, locked: false });
  if (style.hashtag_count != null) {
    const tags = hashtagsFor(story, style.hashtag_count);
    const i = out.findIndex(s => s.kind === 'hashtags');
    if (!tags.length) { if (i >= 0 && !out[i].locked) out.splice(i, 1); }
    else if (i >= 0) { if (!out[i].locked) out[i] = { ...out[i], text: tags.join(' ') }; }
    else out.splice(before(), 0, { id: 'hashtags', kind: 'hashtags', label: 'Hashtags', text: tags.join(' '), locked: false });
  }
  return out;
}

/** The style profile as prompt lines for the LLM providers ('' when nothing is set). */
export function stylePrompt(style = {}) {
  const l = [];
  if (style.hook_max_words) l.push(`- The opening line (hook) has at most ${style.hook_max_words} words.`);
  if (style.emoji_policy === 'none') l.push('- Use no emojis.');
  if (style.emoji_policy === 'few') l.push('- At most 2 emojis in the whole post.');
  if (style.hashtag_count === 0) l.push('- No hashtags.');
  else if (style.hashtag_count) l.push(`- Do not put hashtags in the body; Byline adds ${style.hashtag_count} from the story's topics.`);
  if (style.cta_style === 'none') l.push('- End without a question or call to action.');
  if (style.cta_style === 'question') l.push('- End with one genuine question for readers.');
  if (style.max_sentence_words) l.push(`- Keep sentences under ${style.max_sentence_words} words.`);
  if (style.banned_phrases?.length) l.push(`- Never use these words or phrases: ${style.banned_phrases.map(p => JSON.stringify(p)).join(', ')}.`);
  if (style.preferred_phrases?.length) l.push(`- Where it reads naturally, the author likes these words and phrases: ${style.preferred_phrases.map(p => JSON.stringify(p)).join(', ')}.`);
  return l.length ? `Style rules learned from the author's own edits (follow them):\n${l.join('\n')}` : '';
}
