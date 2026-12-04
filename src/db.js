import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { matchEmployers } from './text.js';

export const DATA_DIR = process.env.BYLINE_DATA_DIR || path.resolve('data');
export const MEDIA_DIR = path.join(DATA_DIR, 'media');
fs.mkdirSync(MEDIA_DIR, { recursive: true });

export const db = new DatabaseSync(path.join(DATA_DIR, 'byline.db'));
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');

// The baseline schema (every table as it stood before versioned migrations). CREATE IF NOT EXISTS, so it is safe on
// any database; everything after it is an ordered, recorded migration.
export const BASE_SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS sources (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'rss',
  url TEXT, grp TEXT DEFAULT 'General', evidence_kind TEXT DEFAULT 'reporting',
  employer TEXT, paused INTEGER DEFAULT 0, last_sync_at TEXT, last_error TEXT,
  last_count INTEGER DEFAULT 0, is_demo INTEGER DEFAULT 0, created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(kind, url)
);

CREATE TABLE IF NOT EXISTS stories (
  id INTEGER PRIMARY KEY, title TEXT NOT NULL, summary TEXT, first_seen TEXT, updated_at TEXT,
  score REAL DEFAULT 0, breakdown_json TEXT DEFAULT '{}', explanation TEXT, topics TEXT DEFAULT '[]',
  companies TEXT DEFAULT '[]', last_viewed_at TEXT, status TEXT DEFAULT 'new',
  lens_json TEXT, is_demo INTEGER DEFAULT 0
);

CREATE TABLE IF NOT EXISTS articles (
  id INTEGER PRIMARY KEY, source_id INTEGER REFERENCES sources(id) ON DELETE SET NULL,
  url TEXT UNIQUE NOT NULL, domain TEXT, title TEXT NOT NULL, summary TEXT, content TEXT,
  author TEXT, image_url TEXT, published_at TEXT, fetched_at TEXT, evidence_kind TEXT,
  engagement_json TEXT, story_id INTEGER REFERENCES stories(id) ON DELETE SET NULL,
  is_demo INTEGER DEFAULT 0
);

CREATE TABLE IF NOT EXISTS claims (
  id INTEGER PRIMARY KEY, story_id INTEGER REFERENCES stories(id) ON DELETE CASCADE,
  article_id INTEGER REFERENCES articles(id) ON DELETE CASCADE, text TEXT NOT NULL,
  evidence_kind TEXT, has_number INTEGER DEFAULT 0, UNIQUE(story_id, text)
);

CREATE TABLE IF NOT EXISTS watchlists (
  id INTEGER PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL, terms TEXT DEFAULT '[]',
  weight REAL DEFAULT 1, pinned INTEGER DEFAULT 0, employer TEXT, notes TEXT
);

CREATE TABLE IF NOT EXISTS employers (
  id INTEGER PRIMARY KEY, name TEXT UNIQUE NOT NULL, parent TEXT, topics TEXT DEFAULT '[]',
  terms TEXT DEFAULT '[]', pinned INTEGER DEFAULT 0, notes TEXT
);

CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY, run_date TEXT NOT NULL, trigger TEXT, status TEXT, started_at TEXT,
  finished_at TEXT, stats_json TEXT DEFAULT '{}', cost_usd REAL DEFAULT 0, error TEXT
);
CREATE TABLE IF NOT EXISTS run_stages (
  id INTEGER PRIMARY KEY, run_id INTEGER REFERENCES runs(id) ON DELETE CASCADE, stage TEXT,
  status TEXT, started_at TEXT, finished_at TEXT, detail_json TEXT DEFAULT '{}', error TEXT
);

CREATE TABLE IF NOT EXISTS briefs (
  id INTEGER PRIMARY KEY, run_date TEXT UNIQUE NOT NULL, run_id INTEGER, summary TEXT,
  items_json TEXT DEFAULT '[]', quiet INTEGER DEFAULT 0, reading_minutes REAL, draft_id INTEGER,
  created_at TEXT, updated_at TEXT
);

CREATE TABLE IF NOT EXISTS images (
  id INTEGER PRIMARY KEY, filename TEXT NOT NULL, mime TEXT, origin TEXT, source_url TEXT,
  attribution TEXT, license TEXT, generated INTEGER DEFAULT 0, alt TEXT, kind TEXT DEFAULT 'image',
  rights_json TEXT DEFAULT '{}', created_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS campaigns (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, story_id INTEGER, project_id INTEGER,
  goal TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS drafts (
  id INTEGER PRIMARY KEY, auto_key TEXT UNIQUE, story_id INTEGER REFERENCES stories(id) ON DELETE SET NULL,
  project_id INTEGER, campaign_id INTEGER, channel TEXT NOT NULL DEFAULT 'linkedin',
  format TEXT NOT NULL DEFAULT 'short', title TEXT, angle TEXT, status TEXT DEFAULT 'draft',
  sections_json TEXT DEFAULT '[]', image_id INTEGER, tags_json TEXT DEFAULT '[]',
  source_ids_json TEXT DEFAULT '[]', planned_date TEXT, approved_hash TEXT, approved_at TEXT,
  published_at TEXT, publish_ref TEXT, metrics_json TEXT DEFAULT '{}', meta_json TEXT DEFAULT '{}',
  created_at TEXT, updated_at TEXT
);
CREATE TABLE IF NOT EXISTS draft_versions (
  id INTEGER PRIMARY KEY, draft_id INTEGER REFERENCES drafts(id) ON DELETE CASCADE,
  sections_json TEXT, note TEXT, created_at TEXT
);

CREATE TABLE IF NOT EXISTS notes (
  id INTEGER PRIMARY KEY, draft_id INTEGER REFERENCES drafts(id) ON DELETE CASCADE,
  story_id INTEGER, text TEXT NOT NULL, kind TEXT DEFAULT 'observation',
  include INTEGER DEFAULT 0, public_ok INTEGER DEFAULT 0, created_at TEXT, updated_at TEXT
);

CREATE TABLE IF NOT EXISTS experiences (
  id INTEGER PRIMARY KEY, text TEXT NOT NULL, public_ok INTEGER DEFAULT 0, created_at TEXT
);

CREATE TABLE IF NOT EXISTS feedback (
  id INTEGER PRIMARY KEY, story_id INTEGER REFERENCES stories(id) ON DELETE CASCADE,
  kind TEXT NOT NULL, topics TEXT, source_ids TEXT, created_at TEXT
);

CREATE TABLE IF NOT EXISTS saved (
  id INTEGER PRIMARY KEY, story_id INTEGER REFERENCES stories(id) ON DELETE CASCADE,
  collection TEXT NOT NULL, note TEXT, created_at TEXT, UNIQUE(story_id, collection)
);

CREATE TABLE IF NOT EXISTS projects (
  id INTEGER PRIMARY KEY, story_id INTEGER, title TEXT, kind TEXT DEFAULT 'experiment',
  question TEXT, inputs TEXT, deliverable TEXT, success TEXT, extension TEXT,
  status TEXT DEFAULT 'idea', tested TEXT, findings TEXT, next_steps TEXT, employer TEXT,
  created_at TEXT, updated_at TEXT
);

CREATE TABLE IF NOT EXISTS job_posts (
  id INTEGER PRIMARY KEY, title TEXT, employer TEXT, url TEXT, text TEXT, created_at TEXT
);

CREATE TABLE IF NOT EXISTS contacts (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, role TEXT, org TEXT, employer TEXT, team TEXT,
  email TEXT, email_source TEXT, linkedin TEXT, instagram TEXT, why TEXT,
  details_json TEXT DEFAULT '[]', dnc INTEGER DEFAULT 0, next_step TEXT, next_date TEXT,
  private_note TEXT, stage TEXT DEFAULT 'researching', created_at TEXT, updated_at TEXT
);
CREATE TABLE IF NOT EXISTS interactions (
  id INTEGER PRIMARY KEY, contact_id INTEGER REFERENCES contacts(id) ON DELETE CASCADE,
  kind TEXT, date TEXT, notes TEXT, created_at TEXT
);
CREATE TABLE IF NOT EXISTS outreach (
  id INTEGER PRIMARY KEY, contact_id INTEGER REFERENCES contacts(id) ON DELETE CASCADE,
  purpose TEXT, channel TEXT, subject TEXT, body TEXT, personal_detail TEXT,
  basis_json TEXT DEFAULT '[]', status TEXT DEFAULT 'draft', send_at TEXT, recipient TEXT,
  approved_hash TEXT, approved_at TEXT, sent_at TEXT, idempotency_key TEXT UNIQUE,
  campaign_id INTEGER, story_id INTEGER, created_at TEXT, updated_at TEXT
);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY, employer TEXT, title TEXT, date TEXT, notes TEXT, kind TEXT DEFAULT 'event'
);

CREATE TABLE IF NOT EXISTS cache (key TEXT PRIMARY KEY, value TEXT, created_at TEXT);
CREATE TABLE IF NOT EXISTS usage (
  id INTEGER PRIMARY KEY, run_id INTEGER, provider TEXT, operation TEXT,
  input_tokens INTEGER, output_tokens INTEGER, cost_usd REAL, created_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_articles_story ON articles(story_id);
CREATE INDEX IF NOT EXISTS idx_claims_story ON claims(story_id);
CREATE INDEX IF NOT EXISTS idx_drafts_story ON drafts(story_id);
`;

const hasColumn = (d, table, col) => d.prepare(`PRAGMA table_info(${table})`).all().some(c => c.name === col);
const addColumn = (d, table, col, def) => { if (!hasColumn(d, table, col)) d.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`); };
const hasTable = (d, name) => !!d.prepare("SELECT 1 FROM sqlite_master WHERE name = ?").get(name);

// Full-text search (A3): one trigram FTS5 index over the searchable text of six tables, kept current by triggers.
// rowid = id * 8 + kind, so a row is found and replaced by rowid. Trigram keeps the old LIKE behaviour (any
// substring of 3+ characters matches) while using an index.
export const FTS_KINDS = {
  stories: { k: 1, body: "coalesce(NEW.title,'') || ' ' || coalesce(NEW.summary,'') || ' ' || coalesce(NEW.companies,'') || ' ' || coalesce(NEW.topics,'')" },
  claims: { k: 2, body: "coalesce(NEW.text,'')" },
  briefs: { k: 3, body: "coalesce(NEW.summary,'') || ' ' || coalesce(NEW.items_json,'')" },
  drafts: { k: 4, body: "coalesce(NEW.title,'') || ' ' || coalesce(NEW.sections_json,'')" },
  notes: { k: 5, body: "coalesce(NEW.text,'')" },
  contacts: { k: 6, body: "coalesce(NEW.name,'') || ' ' || coalesce(NEW.role,'') || ' ' || coalesce(NEW.org,'') || ' ' || coalesce(NEW.employer,'') || ' ' || coalesce(NEW.team,'') || ' ' || coalesce(NEW.why,'')" }
};
function ftsAvailable(d) {
  try { d.exec("CREATE VIRTUAL TABLE temp.__fts_probe USING fts5(x, tokenize='trigram'); DROP TABLE temp.__fts_probe;"); return true; } catch { return false; }
}
function buildFts(d) {
  if (!ftsAvailable(d)) return { skipped: 'FTS5 with the trigram tokenizer is not available: search uses LIKE' };
  d.exec("CREATE VIRTUAL TABLE IF NOT EXISTS search_fts USING fts5(body, tokenize='trigram')");
  for (const [table, { k, body }] of Object.entries(FTS_KINDS)) {
    d.exec(`DROP TRIGGER IF EXISTS fts_${table}_ai; DROP TRIGGER IF EXISTS fts_${table}_au; DROP TRIGGER IF EXISTS fts_${table}_ad;
      CREATE TRIGGER fts_${table}_ai AFTER INSERT ON ${table} BEGIN INSERT INTO search_fts(rowid, body) VALUES (NEW.id * 8 + ${k}, ${body}); END;
      CREATE TRIGGER fts_${table}_au AFTER UPDATE ON ${table} BEGIN DELETE FROM search_fts WHERE rowid = OLD.id * 8 + ${k}; INSERT INTO search_fts(rowid, body) VALUES (NEW.id * 8 + ${k}, ${body}); END;
      CREATE TRIGGER fts_${table}_ad AFTER DELETE ON ${table} BEGIN DELETE FROM search_fts WHERE rowid = OLD.id * 8 + ${k}; END;`);
    d.exec(`DELETE FROM search_fts WHERE rowid % 8 = ${k}`);
    d.exec(`INSERT INTO search_fts(rowid, body) SELECT id * 8 + ${k}, ${body.replace(/NEW\./g, '')} FROM ${table}`);
  }
  return { built: true };
}

/**
 * Ordered migrations. Each runs once, in a transaction, and is recorded in schema_version. Every step is written so
 * it is also harmless on a database that already has the change (earlier versions added columns ad hoc).
 * Append new steps at the end; never edit or reorder a released one.
 */
export const MIGRATIONS = [
  { version: 1, name: 'columns added before versioned migrations', up: (d) => {
    for (const [table, col, def] of [['contacts', 'segment', "TEXT DEFAULT 'target_team'"], ['contacts', 'ksu_alumni', 'INTEGER DEFAULT 0'], ['briefs', 'delivered_json', "TEXT DEFAULT '{}'"],
      ['outreach', 'last_error', 'TEXT'], ['images', 'blurhash', 'TEXT'], ['images', 'ar', 'REAL'], ['stories', 'viewed_score', 'REAL']]) addColumn(d, table, col, def);
  } },
  { version: 2, name: 'indexes for common lookups', up: (d) => {
    d.exec(`CREATE INDEX IF NOT EXISTS idx_articles_source ON articles(source_id);
      CREATE INDEX IF NOT EXISTS idx_drafts_planned ON drafts(channel, planned_date);
      CREATE INDEX IF NOT EXISTS idx_runs_date ON runs(run_date, trigger);`);
  } },
  { version: 3, name: 'full-text search index (FTS5 trigram)', up: (d) => buildFts(d) },
  { version: 4, name: 'preference learning: signals, suggestions, learn_log', up: (d) => {
    d.exec(`CREATE TABLE IF NOT EXISTS signals (
        id INTEGER PRIMARY KEY, kind TEXT NOT NULL, draft_id INTEGER, story_id INTEGER, topic TEXT, source_id INTEGER,
        value TEXT, metrics_json TEXT DEFAULT '{}', created_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS idx_signals_kind ON signals(kind, created_at);
      CREATE INDEX IF NOT EXISTS idx_signals_draft ON signals(draft_id);
      CREATE TABLE IF NOT EXISTS suggestions (
        id INTEGER PRIMARY KEY, key TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open', title TEXT, evidence TEXT,
        change_json TEXT NOT NULL, before_json TEXT, confidence REAL, created_at TEXT, decided_at TEXT, undone_at TEXT);
      CREATE INDEX IF NOT EXISTS idx_suggestions_status ON suggestions(status, key);
      CREATE TABLE IF NOT EXISTS learn_log (
        id INTEGER PRIMARY KEY, suggestion_id INTEGER, action TEXT NOT NULL, setting TEXT, path_json TEXT,
        before_json TEXT, after_json TEXT, created_at TEXT);`);
  } },
  { version: 5, name: 'anonymous health counters (route timings, error classes)', up: (d) => {
    d.exec(`CREATE TABLE IF NOT EXISTS route_stats (
        day TEXT NOT NULL, route TEXT NOT NULL, count INTEGER DEFAULT 0, errors INTEGER DEFAULT 0, slow INTEGER DEFAULT 0,
        total_ms REAL DEFAULT 0, max_ms REAL DEFAULT 0, hist_json TEXT DEFAULT '[]', PRIMARY KEY (day, route));
      CREATE TABLE IF NOT EXISTS error_stats (
        day TEXT NOT NULL, route TEXT NOT NULL, class TEXT NOT NULL, count INTEGER DEFAULT 0, PRIMARY KEY (day, route, class));`);
  } },
  // Verified skills read from Tag's contract (src/tagproofs.js). Local only: never part of Byline's own contract facts.
  { version: 6, name: 'skill proofs from Tag (cold checks passed, topics mastered)', up: (d) => {
    d.exec(`CREATE TABLE IF NOT EXISTS skill_proofs (
        fact_id TEXT PRIMARY KEY, kind TEXT NOT NULL, topic TEXT NOT NULL, at TEXT NOT NULL, seen_at TEXT NOT NULL,
        used_experience_id INTEGER NULL);`);
  } }
];

export function schemaVersion(d = db) {
  if (!hasTable(d, 'schema_version')) return 0;
  return d.prepare('SELECT COALESCE(MAX(version), 0) AS v FROM schema_version').get().v;
}

/** Bring a database up to the latest schema. Idempotent; returns the versions applied. */
export function migrate(d) {
  d.exec(BASE_SCHEMA);
  d.exec('CREATE TABLE IF NOT EXISTS schema_version (version INTEGER PRIMARY KEY, name TEXT, applied_at TEXT, note TEXT)');
  const current = schemaVersion(d);
  const applied = [];
  for (const m of MIGRATIONS) {
    if (m.version <= current) continue;
    d.exec('BEGIN');
    try {
      const r = m.up(d);
      d.prepare('INSERT INTO schema_version(version, name, applied_at, note) VALUES(?,?,?,?)').run(m.version, m.name, new Date().toISOString(), r ? JSON.stringify(r) : null);
      d.exec('COMMIT');
      applied.push(m.version);
    } catch (e) { d.exec('ROLLBACK'); throw new Error(`Migration ${m.version} (${m.name}) failed: ${e.message}`); }
  }
  return applied;
}

export const ftsEnabled = (d = db) => hasTable(d, 'search_fts');

migrate(db);

export const now = () => new Date().toISOString();
export const all = (sql, ...p) => db.prepare(sql).all(...p);
export const get = (sql, ...p) => db.prepare(sql).get(...p);
export const run = (sql, ...p) => db.prepare(sql).run(...p);

export function tx(fn) {
  db.exec('BEGIN');
  try { const r = fn(); db.exec('COMMIT'); return r; }
  catch (e) { db.exec('ROLLBACK'); throw e; }
}

export const parse = (v, fallback) => {
  if (v == null || v === '') return fallback;
  try { return JSON.parse(v); } catch { return fallback; }
};

/** Expand *_json columns into parsed fields (sections_json -> sections). */
export function hydrate(row) {
  if (!row) return row;
  const out = {};
  for (const [k, v] of Object.entries(row)) {
    if (k.endsWith('_json')) out[k.slice(0, -5)] = parse(v, null);
    else if (['topics', 'companies', 'terms'].includes(k)) out[k] = parse(v, []);
    else out[k] = v;
  }
  if (Array.isArray(out.companies) && out.companies.length && row.id != null && typeof row.companies === 'string') out.companies = fixCompanies(row, out.companies);
  return out;
}

// R3 S12 (F, R14): stories.companies was stored by a matcher that let a bare sibling term ("Google") match inside a
// longer sibling's name ("Google Cloud") and counted topic terms that merely start with a capital ("AI adoption") as
// names. Read paths re-check the stored list against the article text with the fixed matcher (text.js
// matchEmployers); entries it no longer finds are dropped, nothing is ever added. Rows are never rewritten here.
// Memoised per story + stored list (one articles query per story, once).
let empCache = { at: 0, list: [], sig: '' };
function employersForMatch() {
  if (Date.now() - empCache.at > 5000) {
    const list = all('SELECT name, parent, terms FROM employers').map(r => ({ name: r.name, parent: r.parent || null, terms: parse(r.terms, []) }));
    empCache = { at: Date.now(), list, sig: JSON.stringify(list) };
  }
  return empCache;
}
const fixMemo = new Map();
function fixCompanies(row, list) {
  let emps;
  try { emps = employersForMatch(); } catch { return list; }
  const known = new Set(emps.list.map(e => e.name));
  if (!list.some(n => known.has(n))) return list;
  const key = `${row.id}|${row.companies}|${row.updated_at || ''}|${emps.sig.length}:${emps.sig.slice(0, 64)}`;
  let named = fixMemo.get(key);
  if (!named) {
    try {
      const arts = all('SELECT title, summary, substr(content, 1, 1500) AS content FROM articles WHERE story_id = ?', row.id);
      if (!arts.length) return list;
      named = new Set(matchEmployers(arts.map(a => `${a.title} ${a.summary || ''} ${a.content || ''}`).join(' '), emps.list));
    } catch { return list; }
    fixMemo.set(key, named);
    if (fixMemo.size > 2000) fixMemo.delete(fixMemo.keys().next().value);
  }
  return list.filter(n => !known.has(n) || named.has(n));
}

export const PRIORITIES = [
  { topic: 'Agent orchestration', weight: 2.0, terms: ['agent', 'agents', 'agentic', 'orchestration', 'multi-agent', 'tool use', 'mcp', 'workflow'] },
  { topic: 'AI governance', weight: 2.0, terms: ['governance', 'regulation', 'policy', 'compliance', 'risk', 'safety', 'audit', 'eu ai act', 'responsible ai'] },
  { topic: 'Product management', weight: 1.9, terms: ['product manager', 'product management', 'roadmap', 'pricing', 'launch', 'user research', 'pm', 'prd'] },
  { topic: 'Evaluation', weight: 1.4, terms: ['eval', 'evals', 'evaluation', 'benchmark', 'measure', 'metrics', 'accuracy'] },
  { topic: 'Analytics', weight: 1.3, terms: ['analytics', 'dashboard', 'data quality', 'sql', 'bi', 'data warehouse', 'snowflake', 'dbt', 'semantic layer'] },
  { topic: 'Business adoption', weight: 1.3, terms: ['enterprise', 'adoption', 'customers', 'roi', 'productivity', 'deployment', 'pilot', 'business'] },
  { topic: 'AI engineering', weight: 1.2, terms: ['python', 'sdk', 'rag', 'retrieval', 'fine-tuning', 'inference', 'mlops', 'llmops', 'api'] },
  { topic: 'Business analysis', weight: 1.1, terms: ['business analyst', 'requirements', 'process', 'process improvement', 'stakeholder', 'kpi'] },
  { topic: 'Machine learning', weight: 1.0, terms: ['model', 'models', 'training', 'llm', 'open-weight', 'machine learning'] },
  { topic: 'De-emphasize: model horse-races', weight: -1.2, terms: ['leaderboard', 'tops leaderboard', 'beats gpt', 'state-of-the-art', 'sota', 'arena'] },
  { topic: 'De-emphasize: funding & valuation', weight: -1.5, terms: ['funding round', 'series a', 'series b', 'series c', 'valuation', 'raises', 'raised', 'investors', 'ipo', 'initial public offering', 's-1', 'market cap', 'share price'] }
];

const DEFAULT_SETTINGS = {
  timezone: 'America/New_York',
  schedule: { enabled: false, time: '07:00', weekly_roundup_day: 'Fri' },
  publish_threshold: 55,
  brief_size: 6,
  priorities: PRIORITIES,
  posting_days: ['Mon', 'Wed', 'Fri'],
  editorial: { block_unsupported_numbers: true, min_independent_sources: 2, block_hype: false },
  delivery: { email: false, push: false, email_to: '' },
  ai: { provider: 'local', model: 'claude-opus-5-5', effort: 'low' },
  budget: { monthly_usd: 0 },
  writing_profile: { tone: 'story-driven and investigative, analytical and measured, fair-minded', length: 'long', depth: 'analytical',
    humor: 'variant-only (I vet every joke)', avoid: 'hype, emojis, hashtag spam, assuming motives', samples: [] },
  synthetic_media_opt_in: false,
  outreach_goal_per_week: 3,
  intro_format: 'I\'m Perry, a KSU student focused on AI product management and analytics.'
};

export function getSettings() {
  const rows = all('SELECT key, value FROM settings');
  const s = structuredClone(DEFAULT_SETTINGS);
  for (const r of rows) s[r.key] = parse(r.value, s[r.key]);
  return s;
}
export function setSetting(key, value) {
  run('INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, JSON.stringify(value));
}

export function cacheGet(key, maxAgeHours = 24) {
  const r = get('SELECT value, created_at FROM cache WHERE key = ?', key);
  if (!r) return null;
  if (Date.now() - Date.parse(r.created_at) > maxAgeHours * 3600e3) return null;
  return parse(r.value, null);
}
export function cacheSet(key, value) {
  run('INSERT INTO cache(key, value, created_at) VALUES(?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, created_at = excluded.created_at', key, JSON.stringify(value), now());
}
