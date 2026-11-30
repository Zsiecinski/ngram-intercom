import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export type Db = Database.Database;

/**
 * Redaction markers are stored in messages.text as [EMAIL], [PHONE], [TOKEN], [NAME], [URL:host].
 * FTS indexes a transformed copy in which each marker is one unusual token, so a search for the
 * word "email" or "phone" never matches a redaction marker. Snippets are mapped back for display.
 */
export const FTS_MARKERS: Array<[string, string]> = [
  ['[EMAIL]', '[xqemailqx]'],
  ['[PHONE]', '[xqphoneqx]'],
  ['[TOKEN]', '[xqtokenqx]'],
  ['[NAME]', '[xqnameqx]'],
  ['[URL:', '[xqurlqx:'],
];

function ftsExpr(column: string): string {
  return FTS_MARKERS.reduce((expr, [from, to]) => `replace(${expr}, '${from}', '${to}')`, column);
}

/** Maps FTS marker tokens in a snippet back to their display form. */
export function restoreMarkers(text: string): string {
  return FTS_MARKERS.reduce((acc, [from, to]) => acc.split(to).join(from), text);
}

const MIGRATIONS: string[] = [
  // 1: core tables
  `
  CREATE TABLE conversations (
    id TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    first_merchant_at INTEGER,
    week TEXT,
    day TEXT,
    app_key TEXT NOT NULL DEFAULT 'unknown',
    shop_id TEXT,
    shop_key TEXT,
    brand_id TEXT,
    team_assignee_id TEXT,
    admin_assignee_id TEXT,
    state TEXT,
    source_type TEXT,
    channel TEXT,
    tags_json TEXT NOT NULL DEFAULT '[]',
    plan TEXT,
    app_plan TEXT,
    language TEXT,
    ai_agent_participated INTEGER NOT NULL DEFAULT 0,
    fin_source_type TEXT,
    fin_resolution_state TEXT,
    fin_last_answer_type TEXT,
    segment TEXT NOT NULL DEFAULT 'no_reply',
    rating INTEGER,
    has_rating_remark INTEGER NOT NULL DEFAULT 0,
    merchant_msg_count INTEGER NOT NULL DEFAULT 0,
    contact_hash TEXT,
    parts_truncated INTEGER NOT NULL DEFAULT 0,
    deleted INTEGER NOT NULL DEFAULT 0,
    excluded TEXT,
    synced_at INTEGER NOT NULL,
    -- inputs kept so app rules can be reapplied without refetching (npm run remap)
    source_url_host TEXT,
    fin_source_title TEXT,
    contact_app TEXT
  );
  CREATE INDEX conversations_week ON conversations (week, app_key, segment);
  CREATE INDEX conversations_day ON conversations (day);
  CREATE INDEX conversations_updated ON conversations (updated_at);
  CREATE INDEX conversations_first ON conversations (first_merchant_at);

  CREATE TABLE messages (
    rid INTEGER PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    conversation_id TEXT NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    seq INTEGER NOT NULL,
    author_type TEXT NOT NULL,
    text TEXT NOT NULL,
    text_hash TEXT NOT NULL,
    is_dup INTEGER NOT NULL DEFAULT 0,
    lang TEXT
  );
  CREATE INDEX messages_conversation ON messages (conversation_id, seq);

  CREATE VIEW messages_fts_src AS
    SELECT rid AS rowid, ${ftsExpr('text')} AS text FROM messages;

  CREATE VIRTUAL TABLE messages_fts USING fts5(
    text, content='messages_fts_src', content_rowid='rowid',
    tokenize='unicode61 remove_diacritics 2'
  );
  CREATE VIRTUAL TABLE messages_fts_stem USING fts5(
    text, content='messages_fts_src', content_rowid='rowid',
    tokenize='porter unicode61'
  );

  CREATE TRIGGER messages_ai AFTER INSERT ON messages BEGIN
    INSERT INTO messages_fts (rowid, text) VALUES (new.rid, ${ftsExpr('new.text')});
    INSERT INTO messages_fts_stem (rowid, text) VALUES (new.rid, ${ftsExpr('new.text')});
  END;
  CREATE TRIGGER messages_ad AFTER DELETE ON messages BEGIN
    INSERT INTO messages_fts (messages_fts, rowid, text) VALUES ('delete', old.rid, ${ftsExpr('old.text')});
    INSERT INTO messages_fts_stem (messages_fts_stem, rowid, text) VALUES ('delete', old.rid, ${ftsExpr('old.text')});
  END;
  CREATE TRIGGER messages_au AFTER UPDATE OF text ON messages BEGIN
    INSERT INTO messages_fts (messages_fts, rowid, text) VALUES ('delete', old.rid, ${ftsExpr('old.text')});
    INSERT INTO messages_fts_stem (messages_fts_stem, rowid, text) VALUES ('delete', old.rid, ${ftsExpr('old.text')});
    INSERT INTO messages_fts (rowid, text) VALUES (new.rid, ${ftsExpr('new.text')});
    INSERT INTO messages_fts_stem (rowid, text) VALUES (new.rid, ${ftsExpr('new.text')});
  END;

  CREATE TABLE weekly_totals (
    week TEXT NOT NULL,
    app_key TEXT NOT NULL,
    segment TEXT NOT NULL,
    conversations INTEGER NOT NULL,
    shops INTEGER NOT NULL,
    PRIMARY KEY (week, app_key, segment)
  ) WITHOUT ROWID;

  CREATE TABLE ngram_weekly (
    week TEXT NOT NULL,
    app_key TEXT NOT NULL,
    n INTEGER NOT NULL,
    gram TEXT NOT NULL,
    conv_count INTEGER NOT NULL,
    shop_count INTEGER NOT NULL,
    fin_escalated_count INTEGER NOT NULL,
    rated_count INTEGER NOT NULL,
    rating_sum INTEGER NOT NULL,
    PRIMARY KEY (week, app_key, gram)
  ) WITHOUT ROWID;
  CREATE INDEX ngram_weekly_gram ON ngram_weekly (gram, app_key, week);

  CREATE TABLE phrase_state (
    gram TEXT NOT NULL,
    app_key TEXT NOT NULL DEFAULT '*',
    status TEXT NOT NULL DEFAULT 'none' CHECK (status IN ('muted', 'pinned', 'none')),
    label TEXT,
    label_source TEXT,
    hidden_reason TEXT,
    note TEXT,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (gram, app_key)
  ) WITHOUT ROWID;

  CREATE TABLE apps (
    key TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    sort INTEGER NOT NULL DEFAULT 0
  ) WITHOUT ROWID;

  CREATE TABLE app_rules (
    position INTEGER PRIMARY KEY,
    kind TEXT NOT NULL DEFAULT 'rule' CHECK (kind IN ('rule', 'exclude')),
    field TEXT NOT NULL,
    match TEXT NOT NULL,
    pattern TEXT NOT NULL,
    app_key TEXT,
    reason TEXT
  );

  CREATE TABLE term_groups (
    name TEXT PRIMARY KEY,
    terms_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  ) WITHOUT ROWID;

  CREATE TABLE events (
    id INTEGER PRIMARY KEY,
    date TEXT NOT NULL,
    label TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'other',
    app_key TEXT,
    url TEXT,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE boilerplate_lines (
    line_hash TEXT PRIMARY KEY,
    conv_count INTEGER NOT NULL,
    text TEXT NOT NULL,
    is_boilerplate INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
  ) WITHOUT ROWID;

  CREATE TABLE contacts_cache (
    contact_hash TEXT PRIMARY KEY,
    shop_id TEXT,
    plan TEXT,
    app_plan TEXT,
    application TEXT,
    fetched_at INTEGER NOT NULL
  ) WITHOUT ROWID;

  CREATE TABLE sync_state (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  ) WITHOUT ROWID;

  CREATE TABLE fetch_queue (
    conversation_id TEXT PRIMARY KEY,
    updated_at INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done', 'failed')),
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    enqueued_at INTEGER NOT NULL,
    finished_at INTEGER
  ) WITHOUT ROWID;
  CREATE INDEX fetch_queue_status ON fetch_queue (status);

  CREATE TABLE sync_runs (
    id INTEGER PRIMARY KEY,
    kind TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    finished_at INTEGER,
    status TEXT NOT NULL DEFAULT 'running',
    stats_json TEXT,
    error TEXT
  );
  `,
  // 2: stored feed results, and an override that lets a restored phrase bypass the noise filters
  `
  CREATE TABLE movers (
    week TEXT NOT NULL,
    app_key TEXT NOT NULL,
    list TEXT NOT NULL CHECK (list IN ('rising', 'new', 'falling', 'hidden')),
    rank INTEGER NOT NULL,
    gram TEXT NOT NULL,
    n INTEGER NOT NULL,
    score REAL NOT NULL,
    z REAL NOT NULL,
    lift REAL NOT NULL,
    cur_count INTEGER NOT NULL,
    cur_shops INTEGER NOT NULL,
    reason TEXT,
    target TEXT,
    data_json TEXT,
    PRIMARY KEY (week, app_key, gram)
  ) WITHOUT ROWID;
  CREATE INDEX movers_list ON movers (week, app_key, list, rank);
  ALTER TABLE phrase_state ADD COLUMN allow INTEGER NOT NULL DEFAULT 0;
  `,
  // 3: what kind of conversation this is (only merchant_request counts in the feed and totals)
  `
  ALTER TABLE conversations ADD COLUMN kind TEXT NOT NULL DEFAULT 'merchant_request';
  ALTER TABLE conversations ADD COLUMN kind_score REAL;
  ALTER TABLE conversations ADD COLUMN kind_signals TEXT;
  ALTER TABLE conversations ADD COLUMN body_fp TEXT;
  ALTER TABLE conversations ADD COLUMN auto_dropped INTEGER NOT NULL DEFAULT 0;
  CREATE INDEX conversations_body_fp ON conversations (body_fp);
  CREATE INDEX conversations_kind ON conversations (kind, week);
  `,
  // 4: detector features, so a kind can be recomputed without the original text
  `
  ALTER TABLE conversations ADD COLUMN kind_features TEXT;
  `,
  // 5: aggregates and the stored feed are kept per language (derived tables, rebuilt from conversations)
  `
  DROP TABLE weekly_totals;
  CREATE TABLE weekly_totals (
    week TEXT NOT NULL,
    app_key TEXT NOT NULL,
    segment TEXT NOT NULL,
    lang TEXT NOT NULL,
    conversations INTEGER NOT NULL,
    shops INTEGER NOT NULL,
    PRIMARY KEY (week, app_key, segment, lang)
  ) WITHOUT ROWID;
  DROP TABLE ngram_weekly;
  CREATE TABLE ngram_weekly (
    week TEXT NOT NULL,
    app_key TEXT NOT NULL,
    lang TEXT NOT NULL,
    n INTEGER NOT NULL,
    gram TEXT NOT NULL,
    conv_count INTEGER NOT NULL,
    shop_count INTEGER NOT NULL,
    fin_escalated_count INTEGER NOT NULL,
    rated_count INTEGER NOT NULL,
    rating_sum INTEGER NOT NULL,
    PRIMARY KEY (week, app_key, lang, gram)
  ) WITHOUT ROWID;
  CREATE INDEX ngram_weekly_gram ON ngram_weekly (gram, app_key, lang, week);
  DROP TABLE movers;
  CREATE TABLE movers (
    week TEXT NOT NULL,
    app_key TEXT NOT NULL,
    lang TEXT NOT NULL,
    list TEXT NOT NULL CHECK (list IN ('rising', 'new', 'falling', 'hidden')),
    rank INTEGER NOT NULL,
    gram TEXT NOT NULL,
    n INTEGER NOT NULL,
    score REAL NOT NULL,
    z REAL NOT NULL,
    lift REAL NOT NULL,
    cur_count INTEGER NOT NULL,
    cur_shops INTEGER NOT NULL,
    reason TEXT,
    target TEXT,
    data_json TEXT,
    PRIMARY KEY (week, app_key, lang, gram)
  ) WITHOUT ROWID;
  CREATE INDEX movers_list ON movers (week, app_key, lang, list, rank);
  `,
  // 6: local embeddings and topics (groups of requests that mean the same thing)
  `
  CREATE TABLE embeddings (
    conversation_id TEXT PRIMARY KEY,
    model TEXT NOT NULL,
    text_hash TEXT NOT NULL,
    vec BLOB NOT NULL
  );
  CREATE TABLE topics (
    id INTEGER PRIMARY KEY,
    app_key TEXT NOT NULL,
    centroid BLOB NOT NULL,
    radius REAL NOT NULL,
    size INTEGER NOT NULL DEFAULT 0,
    cohesion REAL,
    first_week TEXT,
    last_week TEXT,
    title TEXT,
    label TEXT,
    title_source TEXT,
    phrases_json TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'active',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX topics_app ON topics (app_key);
  ALTER TABLE conversations ADD COLUMN topic_id INTEGER;
  ALTER TABLE conversations ADD COLUMN topic_sim REAL;
  CREATE INDEX conversations_topic ON conversations (topic_id, week);
  `,
  // 7: themes (groups of topics), topic noise, help articles, insights, briefs, feedback, event ranges
  `
  CREATE TABLE themes (
    id INTEGER PRIMARY KEY,
    app_key TEXT NOT NULL,
    centroid BLOB NOT NULL,
    title TEXT,
    label TEXT,
    title_source TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  ALTER TABLE topics ADD COLUMN theme_id INTEGER;
  ALTER TABLE topics ADD COLUMN noise TEXT;
  ALTER TABLE topics ADD COLUMN noise_source TEXT;
  ALTER TABLE events ADD COLUMN end_date TEXT;
  ALTER TABLE events ADD COLUMN source TEXT;

  CREATE TABLE articles (
    id TEXT PRIMARY KEY,
    app_key TEXT,
    help_center TEXT,
    locale TEXT,
    title TEXT NOT NULL,
    url TEXT,
    state TEXT,
    text_hash TEXT,
    vec BLOB,
    model TEXT,
    updated_at INTEGER,
    fetched_at INTEGER NOT NULL
  );
  CREATE INDEX articles_app ON articles (app_key);

  CREATE TABLE insights (
    id INTEGER PRIMARY KEY,
    week TEXT NOT NULL,
    app_key TEXT NOT NULL,
    key TEXT NOT NULL,
    kind TEXT NOT NULL,
    impact REAL NOT NULL,
    shops INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'shown',
    reason TEXT,
    title TEXT NOT NULL,
    confidence TEXT,
    action TEXT,
    continuing INTEGER NOT NULL DEFAULT 0,
    data_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE (week, key)
  );
  CREATE INDEX insights_week ON insights (week, app_key, status, impact);

  CREATE TABLE briefs (
    week TEXT NOT NULL,
    app_key TEXT NOT NULL,
    data_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (week, app_key)
  ) WITHOUT ROWID;

  CREATE TABLE insight_feedback (
    week TEXT NOT NULL,
    key TEXT NOT NULL,
    useful INTEGER NOT NULL,
    reason TEXT,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (week, key)
  ) WITHOUT ROWID;
  `,
  // 8: help article text (public content) and cached model-written insight text
  `
  ALTER TABLE articles ADD COLUMN body TEXT;
  CREATE TABLE insight_texts (
    cache_key TEXT PRIMARY KEY,
    data_json TEXT NOT NULL,
    created_at INTEGER NOT NULL
  ) WITHOUT ROWID;
  `,
  // 9: insights marked as handled, with the numbers at that moment
  `
  CREATE TABLE insight_handled (
    key TEXT PRIMARY KEY,
    app_key TEXT NOT NULL,
    title TEXT NOT NULL,
    tag TEXT NOT NULL,
    week TEXT NOT NULL,
    snapshot_json TEXT NOT NULL,
    created_at INTEGER NOT NULL
  ) WITHOUT ROWID;
  `,
  // 10: what Fin and agents replied (redacted like merchant text), reply times, CSAT comments, spike alerts sent
  `
  CREATE TABLE replies (
    id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    seq INTEGER NOT NULL,
    author TEXT NOT NULL,
    text TEXT NOT NULL
  ) WITHOUT ROWID;
  CREATE INDEX replies_conversation ON replies (conversation_id, seq);
  CREATE TABLE conv_extra (
    conversation_id TEXT PRIMARY KEY,
    first_reply_secs INTEGER,
    human_reply_secs INTEGER,
    close_secs INTEGER,
    rating_remark TEXT
  ) WITHOUT ROWID;
  CREATE TABLE alerts_sent (
    key TEXT NOT NULL,
    sent_at INTEGER NOT NULL,
    detail TEXT,
    PRIMARY KEY (key, sent_at)
  ) WITHOUT ROWID;
  `,
  // 11: draft articles saved to Intercom, kept apart from insights (which are rebuilt nightly)
  `
  CREATE TABLE insight_drafts (
    week TEXT NOT NULL,
    key TEXT NOT NULL,
    status TEXT NOT NULL,
    article_id TEXT,
    url TEXT,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (week, key)
  ) WITHOUT ROWID;
  `,
  // 12: insights marked as expected ("this is by design"): never flagged again until undone
  `
  CREATE TABLE insight_expected (
    key TEXT PRIMARY KEY,
    app_key TEXT NOT NULL,
    title TEXT NOT NULL,
    created_at INTEGER NOT NULL
  ) WITHOUT ROWID;
  `,
  // 13: Intercom's CX Score (1 to 5, given by Intercom's AI to most closed conversations) and its reason labels
  `
  ALTER TABLE conv_extra ADD COLUMN cx_score INTEGER;
  ALTER TABLE conv_extra ADD COLUMN cx_reasons TEXT;
  `,
];

export function migrate(db: Db): void {
  const current = db.pragma('user_version', { simple: true }) as number;
  for (let version = current; version < MIGRATIONS.length; version++) {
    db.transaction(() => {
      db.exec(MIGRATIONS[version]!);
      db.pragma(`user_version = ${version + 1}`);
    })();
  }
}

export function openDb(path: string): Db {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 10000');
  migrate(db);
  return db;
}

export function dbPath(dataDir: string): string {
  return `${dataDir.replace(/[\\/]+$/, '')}/ngram.db`;
}
