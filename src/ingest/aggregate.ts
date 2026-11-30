import type { Db } from '../db/schema.js';
import { boilerplateCandidates, echoKey, normalizeLine, removeBoilerplate, stripFormMetadata, stripQuotedReplies, textHash } from './clean.js';

export const BOILERPLATE_LONG_LEN = 40;
export const BOILERPLATE_LONG_MIN_CONVS = 5;
import { bodyFingerprint, decideKind, extractKindFeatures, HEAVY_CONTACT_MIN, type KindContext, type KindFeatures, refreshRequestSignals } from './kind.js';
import { type AnyLists, conversationGrams, resolveLists, tokenize } from './ngrams.js';
import { redact } from './redact.js';

/**
 * Reapplies redaction and boilerplate removal to every stored message (after the rules change).
 * Contact names are not available here, but they were already replaced at ingest.
 */
export function recleanMessages(db: Db): { scanned: number; changed: number; removed: number } {
  const boilerplate = loadBoilerplate(db);
  const result = { scanned: 0, changed: 0, removed: 0 };
  const touched = new Set<string>();
  db.transaction(() => {
    const update = db.prepare('UPDATE messages SET text = ?, text_hash = ? WHERE rid = ?');
    const remove = db.prepare('DELETE FROM messages WHERE rid = ?');
    for (const m of db.prepare('SELECT rid, conversation_id AS cid, text FROM messages').all() as Array<{ rid: number; cid: string; text: string }>) {
      result.scanned += 1;
      const cleaned = redact(removeBoilerplate(redact(stripFormMetadata(stripQuotedReplies(m.text))), boilerplate));
      if (cleaned === m.text) continue;
      touched.add(m.cid);
      if (/[\p{L}\p{N}]/u.test(cleaned)) {
        update.run(cleaned, textHash(cleaned), m.rid);
        result.changed += 1;
      } else {
        remove.run(m.rid);
        result.removed += 1;
      }
    }
    const recount = db.prepare('UPDATE conversations SET merchant_msg_count = (SELECT COUNT(*) FROM messages WHERE conversation_id = conversations.id) WHERE id = ?');
    for (const cid of touched) recount.run(cid);
  })();
  return result;
}

/** The corpus: conversations that count toward totals, charts and the feed. */
/** Every stored conversation with merchant text, whatever its kind (bulk email, notifications too). */
export const CORPUS_ANY = `deleted = 0 AND excluded IS NULL AND merchant_msg_count > 0 AND week IS NOT NULL`;
/** Only a merchant writing to us counts in totals, phrase counts, the feed and outcome stats. */
export const CORPUS = `${CORPUS_ANY} AND kind = 'merchant_request'`;

export const ALL = '*';

function weekFilter(weeks: string[] | undefined, column = 'week'): { sql: string; params: string[] } {
  if (!weeks) return { sql: '', params: [] };
  if (weeks.length === 0) return { sql: ' AND 0', params: [] };
  return { sql: ` AND ${column} IN (${weeks.map(() => '?').join(', ')})`, params: weeks };
}

/** Language key for aggregates: the conversation language, or "und" when unknown. */
export const LANG_SQL = `COALESCE(language, 'und')`;

/**
 * weekly_totals holds one row per (week, app, segment, language) plus rollups where any of app,
 * segment and language is "*". Distinct shops cannot be summed across rows, so the rollups are
 * computed, not added up.
 */
export function rebuildWeeklyTotals(db: Db, weeks?: string[]): void {
  const f = weekFilter(weeks);
  db.transaction(() => {
    db.prepare(`DELETE FROM weekly_totals WHERE 1 = 1${f.sql}`).run(...f.params);
    for (const app of ['app_key', `'${ALL}'`]) {
      for (const segment of ['segment', `'${ALL}'`]) {
        for (const lang of [LANG_SQL, `'${ALL}'`]) {
          const groupBy = ['week', app, segment, lang].filter((x) => !x.startsWith("'")).join(', ');
          db.prepare(
            `INSERT INTO weekly_totals (week, app_key, segment, lang, conversations, shops)
             SELECT week, ${app}, ${segment}, ${lang}, COUNT(*), COUNT(DISTINCT shop_key)
             FROM conversations WHERE ${CORPUS}${f.sql} GROUP BY ${groupBy}`,
          ).run(...f.params);
        }
      }
    }
  })();
}

interface GramStat {
  n: number;
  convs: number;
  shops: Set<string>;
  finEscalated: number;
  rated: number;
  ratingSum: number;
}

export const NGRAM_MIN_CONVS = 3;

/**
 * Rebuilds ngram_weekly for the given weeks (all weeks when omitted), one week at a time.
 * A conversation's phrases are counted under its own language only, per app and for all apps,
 * so a phrase is always compared with conversations in the same language.
 */
export function rebuildNgramWeekly(db: Db, lists: AnyLists, weeks?: string[], minConvs = NGRAM_MIN_CONVS): { weeks: number; rows: number } {
  const target =
    weeks ?? (db.prepare(`SELECT DISTINCT week FROM conversations WHERE ${CORPUS} ORDER BY week`).all() as Array<{ week: string }>).map((r) => r.week);
  const convStmt = db.prepare(`SELECT id, app_key, ${LANG_SQL} AS lang, shop_key, segment, rating FROM conversations WHERE ${CORPUS} AND week = ?`);
  const msgStmt = db.prepare(
    `SELECT m.conversation_id AS cid, m.text FROM messages m JOIN conversations c ON c.id = m.conversation_id
     WHERE c.week = ? AND m.is_dup = 0 ORDER BY m.conversation_id, m.seq`,
  );
  const insert = db.prepare(
    `INSERT INTO ngram_weekly (week, app_key, lang, n, gram, conv_count, shop_count, fin_escalated_count, rated_count, rating_sum)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  let rows = 0;
  for (const week of target) {
    const convs = convStmt.all(week) as Array<{ id: string; app_key: string; lang: string; shop_key: string; segment: string; rating: number | null }>;
    const texts = new Map<string, string[]>();
    for (const m of msgStmt.all(week) as Array<{ cid: string; text: string }>) {
      const list = texts.get(m.cid);
      if (list) list.push(m.text);
      else texts.set(m.cid, [m.text]);
    }
    const stats = new Map<string, Map<string, GramStat>>(); // "app|lang" -> gram -> stat
    const bump = (app: string, gram: string, n: number, c: (typeof convs)[number]) => {
      const key = `${app}|${c.lang}`;
      let byGram = stats.get(key);
      if (!byGram) stats.set(key, (byGram = new Map()));
      let s = byGram.get(gram);
      if (!s) byGram.set(gram, (s = { n, convs: 0, shops: new Set(), finEscalated: 0, rated: 0, ratingSum: 0 }));
      s.convs += 1;
      s.shops.add(c.shop_key);
      if (c.segment === 'fin_escalated') s.finEscalated += 1;
      if (c.rating !== null) {
        s.rated += 1;
        s.ratingSum += c.rating;
      }
    };
    for (const c of convs) {
      const grams = conversationGrams(texts.get(c.id) ?? [], resolveLists(lists, c.lang));
      for (const [gram, n] of grams) {
        bump(c.app_key, gram, n, c);
        bump(ALL, gram, n, c);
      }
    }
    db.transaction(() => {
      db.prepare('DELETE FROM ngram_weekly WHERE week = ?').run(week);
      for (const [key, byGram] of stats) {
        const [app, lang] = key.split('|') as [string, string];
        for (const [gram, s] of byGram) {
          if (s.convs < minConvs) continue;
          insert.run(week, app, lang, s.n, gram, s.convs, s.shops.size, s.finEscalated, s.rated, s.ratingSum);
          rows += 1;
        }
      }
    })();
  }
  return { weeks: target.length, rows };
}

export function loadBoilerplate(db: Db): Set<string> {
  return new Set((db.prepare('SELECT line_hash FROM boilerplate_lines WHERE is_boilerplate = 1').all() as Array<{ line_hash: string }>).map((r) => r.line_hash));
}

/**
 * Counts in how many distinct conversations each long line appears, flags lines seen in more than
 * `minConvs` conversations as boilerplate (the flag is sticky), then removes those lines from stored
 * messages. Returns the weeks whose aggregates are stale.
 */
/** A content-free whole message seen in this many conversations is a button echo. */
export const ECHO_MIN_CONVS = 30;

export function rebuildBoilerplate(db: Db, minConvs: number, now: number, longMinConvs = BOILERPLATE_LONG_MIN_CONVS, lists?: AnyLists): { flagged: number; messagesChanged: number; weeks: string[] } {
  const counts = new Map<string, { count: number; line: string }>();
  const echoes = new Map<string, { count: number; line: string }>();
  let currentConv = '';
  let seen = new Set<string>();
  const all = db.prepare('SELECT conversation_id AS cid, text FROM messages ORDER BY conversation_id').iterate() as IterableIterator<{ cid: string; text: string }>;
  for (const m of all) {
    if (m.cid !== currentConv) {
      currentConv = m.cid;
      seen = new Set();
    }
    for (const { hash, line } of boilerplateCandidates(m.text)) {
      if (seen.has(hash)) continue;
      seen.add(hash);
      const entry = counts.get(hash);
      if (entry) entry.count += 1;
      else counts.set(hash, { count: 1, line });
    }
    // Whole short messages, to find button echoes ("Proceed", "This was helpful", "Talk to a human").
    const key = echoKey(m.text);
    if (key && !seen.has(key)) {
      seen.add(key);
      const entry = echoes.get(key);
      if (entry) entry.count += 1;
      else echoes.set(key, { count: 1, line: m.text.replace(/\n+/g, ' ').trim() });
    }
  }
  // An echo is flagged only when it is common AND carries no topic word. A common short message
  // that names a subject ("size chart not showing", often a menu choice) is real signal and stays.
  if (lists) {
    const l = resolveLists(lists, 'en');
    const empty = (t: string) => /^[0-9]+$/.test(t) || l.stopwords.has(t) || l.politeness.has(t) || l.filler.has(t) || l.greetings.has(t) || l.signoffs.has(t);
    for (const [key, entry] of echoes) {
      if (entry.count >= ECHO_MIN_CONVS && tokenize(entry.line).every(empty)) counts.set(key, { count: Math.max(entry.count, minConvs + 1), line: entry.line });
    }
  }

  let flagged = 0;
  db.transaction(() => {
    const upsert = db.prepare(
      `INSERT INTO boilerplate_lines (line_hash, conv_count, text, is_boilerplate, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (line_hash) DO UPDATE SET
         conv_count = MAX(conv_count, excluded.conv_count),
         is_boilerplate = MAX(is_boilerplate, excluded.is_boilerplate),
         updated_at = excluded.updated_at`,
    );
    for (const [hash, entry] of counts) {
      // Only keep rows that matter: flagged lines, or lines at least a fifth of the way there.
      // A long line repeated word for word in several conversations is a template, not a merchant
      // describing something: on real data 21% of long email lines repeat, against 3% in chat.
      const isLong = normalizeLine(entry.line).length >= BOILERPLATE_LONG_LEN;
      const isBoilerplate = entry.count > minConvs || (isLong && entry.count >= longMinConvs) ? 1 : 0;
      if (!isBoilerplate && entry.count < Math.max(3, Math.ceil(minConvs / 5))) continue;
      upsert.run(hash, entry.count, entry.line.slice(0, 300), isBoilerplate, now);
      flagged += isBoilerplate;
    }
  })();

  const boilerplate = loadBoilerplate(db);
  if (boilerplate.size === 0) return { flagged, messagesChanged: 0, weeks: [] };

  const touched = new Set<string>();
  let messagesChanged = 0;
  db.transaction(() => {
    const update = db.prepare('UPDATE messages SET text = ?, text_hash = ? WHERE rid = ?');
    const remove = db.prepare('DELETE FROM messages WHERE rid = ?');
    const rows = db.prepare('SELECT rid, conversation_id AS cid, text FROM messages').all() as Array<{ rid: number; cid: string; text: string }>;
    for (const m of rows) {
      const cleaned = redact(removeBoilerplate(m.text, boilerplate));
      if (cleaned === m.text) continue;
      messagesChanged += 1;
      touched.add(m.cid);
      if (/[\p{L}\p{N}]/u.test(cleaned)) update.run(cleaned, textHash(cleaned), m.rid);
      else remove.run(m.rid);
    }
    const recount = db.prepare(
      `UPDATE conversations SET
         merchant_msg_count = (SELECT COUNT(*) FROM messages WHERE conversation_id = conversations.id),
         first_merchant_at = (SELECT MIN(created_at) FROM messages WHERE conversation_id = conversations.id)
       WHERE id = ?`,
    );
    for (const cid of touched) recount.run(cid);
  })();

  const weeks =
    touched.size === 0
      ? []
      : (db.prepare('SELECT DISTINCT week FROM conversations WHERE week IS NOT NULL').all() as Array<{ week: string }>).map((r) => r.week);
  return { flagged, messagesChanged, weeks };
}

/**
 * Recomputes every conversation's kind locally (no API calls). Conversations ingested with the
 * detector carry stored features and a fingerprint taken before boilerplate removal; older ones
 * are read from stored text. Either way the count of other senders with the same body is fresh.
 */
export function reclassifyKinds(db: Db): Record<string, number> {
  const convs = db.prepare('SELECT id, source_type, channel, segment, contact_hash, excluded, auto_dropped, kind_features, body_fp, app_key, shop_id FROM conversations WHERE deleted = 0').all() as Array<{ app_key: string; shop_id: string | null; id: string; source_type: string | null; channel: string | null; segment: string; contact_hash: string | null; excluded: string | null; auto_dropped: number; kind_features: string | null; body_fp: string | null }>;
  const texts = new Map<string, string[]>();
  for (const m of db.prepare('SELECT conversation_id AS cid, text FROM messages ORDER BY conversation_id, seq').iterate() as IterableIterator<{ cid: string; text: string }>) {
    const list = texts.get(m.cid);
    if (list) list.push(m.text);
    else texts.set(m.cid, [m.text]);
  }
  const fps = new Map<string, string | null>();
  const contactsByFp = new Map<string, Set<string>>();
  for (const c of convs) {
    const first = texts.get(c.id)?.[0];
    const fp = c.kind_features ? c.body_fp : first ? bodyFingerprint(first) : null;
    fps.set(c.id, fp);
    if (!fp) continue;
    let set = contactsByFp.get(fp);
    if (!set) contactsByFp.set(fp, (set = new Set()));
    set.add(c.contact_hash ?? `v:${c.id}`);
  }
  const perContact = new Map<string, number>();
  for (const c of convs) if (c.contact_hash) perContact.set(c.contact_hash, (perContact.get(c.contact_hash) ?? 0) + 1);
  const extraFor = (c: (typeof convs)[number]): KindContext => {
    const n = c.contact_hash ? (perContact.get(c.contact_hash) ?? 0) : 0;
    return { unattributed: c.app_key === 'unknown' && !c.shop_id, heavyContact: !c.shop_id && n > HEAVY_CONTACT_MIN ? n : 0 };
  };
  const counts: Record<string, number> = {};
  const update = db.prepare('UPDATE conversations SET kind = ?, kind_score = ?, kind_signals = ?, body_fp = ? WHERE id = ?');
  db.transaction(() => {
    for (const c of convs) {
      const fp = fps.get(c.id) ?? null;
      const others = fp ? contactsByFp.get(fp)!.size - 1 : 0;
      let result: { kind: string; score: number; signals: string[] };
      if (c.excluded) result = { kind: 'other', score: 0, signals: ['excluded'] };
      else if (c.kind_features) result = decideKind(refreshRequestSignals(JSON.parse(c.kind_features) as KindFeatures, texts.get(c.id) ?? []), c.segment, others, extraFor(c));
      else {
        result = decideKind(
          extractKindFeatures({ isEmail: c.source_type === 'email' || c.channel === 'email', messages: texts.get(c.id) ?? [], autoRepliesDropped: c.auto_dropped }),
          c.segment,
          others,
          extraFor(c),
        );
      }
      update.run(result.kind, result.score, JSON.stringify(result.signals), fp, c.id);
      counts[result.kind] = (counts[result.kind] ?? 0) + 1;
    }
  })();
  // Topics flagged as outreach or machine-sent mail keep their conversations out of the corpus.
  const moved = db.prepare(
    `UPDATE conversations SET kind = CASE (SELECT noise FROM topics t WHERE t.id = conversations.topic_id) WHEN 'outreach' THEN 'bulk_email' ELSE 'notification' END
     WHERE deleted = 0 AND kind = 'merchant_request' AND topic_id IN (SELECT id FROM topics WHERE noise IN ('outreach', 'automated'))`,
  ).run().changes;
  if (moved > 0) counts.byTopic = moved;
  return counts;
}
