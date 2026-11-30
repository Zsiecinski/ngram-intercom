// Topics: groups of merchant requests that mean the same thing, across wording and language.
// A topic has a stable id and a fixed centre, so it can be followed week after week.
import type { Db } from '../db/schema.js';
import { CORPUS } from '../ingest/aggregate.js';
import { textHash } from '../ingest/clean.js';
import { type AnyLists, conversationGrams, resolveLists, stripGreetingsAndSignoffs, type WordLists } from '../ingest/ngrams.js';
import { center, type Cluster, dot, fitClusters, meanVector, nearest, type Vec } from './cluster.js';
import { type Embedder, fromInt8, requestText, toInt8 } from './embed.js';

export interface TopicParams {
  /** Clusters whose centres are at least this similar are one topic. */
  mergeSim: number;
  /** A request further than this from its topic's centre is left without a topic. */
  minSim: number;
  minSize: number;
  /** An app needs this many requests before it gets topics of its own. */
  minAppConversations: number;
  /** New-topic discovery looks at requests without a topic from this many recent weeks. */
  discoverWeeks: number;
  discoverMin: number;
  discoverMinSize: number;
  discoverCohesion: number;
  phrasesPerTopic: number;
  /**
   * A request that fits no topic's own radius still joins its nearest topic at this similarity,
   * once it is older than `looseAfterDays` and so no longer a candidate for a new topic.
   */
  looseSim: number;
  looseAfterDays: number;
}

export const TOPIC_PARAMS: TopicParams = {
  mergeSim: 0.8,
  minSim: 0.3,
  minSize: 4,
  minAppConversations: 20,
  discoverWeeks: 8,
  discoverMin: 25,
  discoverMinSize: 5,
  discoverCohesion: 0.45,
  phrasesPerTopic: 8,
  looseSim: 0.2,
  looseAfterDays: 14,
};

export function f32ToBuffer(v: Float32Array): Buffer {
  return Buffer.from(v.buffer, v.byteOffset, v.byteLength);
}

export function bufferToF32(b: Buffer): Float32Array {
  return new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
}

const MEAN_KEY = (model: string) => `embed_mean:${model}`;

// ---- embeddings -------------------------------------------------------------

/** Embeds every merchant request that has no vector yet, or whose opening text changed. */
export async function embedPending(db: Db, embedder: Embedder, opts: { lists?: AnyLists; batch?: number; onProgress?: (done: number, total: number) => void; shouldStop?: () => boolean } = {}): Promise<{ embedded: number; skipped: number; total: number }> {
  const convs = db.prepare(`SELECT c.id, COALESCE(c.language, 'und') AS lang, e.text_hash AS have, e.model FROM conversations c LEFT JOIN embeddings e ON e.conversation_id = c.id WHERE ${CORPUS.replace(/\b(deleted|excluded|merchant_msg_count|week|kind)\b/g, 'c.$1')}`).all() as Array<{ id: string; lang: string; have: string | null; model: string | null }>;
  const msgs = db.prepare('SELECT text FROM messages WHERE conversation_id = ? AND is_dup = 0 ORDER BY seq LIMIT 4');
  const todo: Array<{ id: string; text: string; hash: string }> = [];
  let skipped = 0;
  for (const c of convs) {
    // Greetings and sign-offs say nothing about the subject, so they are left out of the vector.
    const raw = (msgs.all(c.id) as Array<{ text: string }>).map((m) => m.text);
    const l = opts.lists ? resolveLists(opts.lists, c.lang) : null;
    const text = requestText(l ? raw.map((m) => stripGreetingsAndSignoffs(m, l)).filter((m) => m.length > 0) : raw);
    if (text.length < 8) {
      skipped += 1;
      continue;
    }
    const hash = textHash(text);
    if (c.have === hash && c.model === embedder.model) continue;
    todo.push({ id: c.id, text, hash });
  }
  const save = db.prepare('INSERT INTO embeddings (conversation_id, model, text_hash, vec) VALUES (?, ?, ?, ?) ON CONFLICT (conversation_id) DO UPDATE SET model = excluded.model, text_hash = excluded.text_hash, vec = excluded.vec');
  const clear = db.prepare('UPDATE conversations SET topic_id = NULL, topic_sim = NULL WHERE id = ?');
  const batch = opts.batch ?? 16;
  let done = 0;
  for (let i = 0; i < todo.length; i += batch) {
    if (opts.shouldStop?.()) break;
    const chunk = todo.slice(i, i + batch);
    const vectors = await embedder.embed(chunk.map((c) => c.text));
    db.transaction(() => {
      chunk.forEach((c, j) => {
        save.run(c.id, embedder.model, c.hash, toInt8(vectors[j]!));
        // A changed request is no longer where its old topic assumed it was.
        clear.run(c.id);
      });
    })();
    done += chunk.length;
    opts.onProgress?.(done, todo.length);
  }
  return { embedded: done, skipped, total: convs.length };
}

interface Loaded {
  ids: string[];
  vectors: Vec[];
}

/** A language needs this many embedded requests to get its own mean. Smaller ones use the overall mean. */
const LANGUAGE_MEAN_MIN = 40;

export interface Means {
  all: Vec;
  byLang: Map<string, Vec>;
}

/**
 * The mean vector overall and per language. A small multilingual model puts every German request
 * near every other German request whatever the subject. Subtracting the mean of the request's own
 * language removes that "this is German" direction, so requests group by subject across languages.
 */
export function corpusMeans(db: Db, model: string, recompute = false): Means | null {
  const row = db.prepare('SELECT value FROM sync_state WHERE key = ?').get(MEAN_KEY(model)) as { value: string } | undefined;
  if (row && !recompute) {
    const stored = JSON.parse(row.value) as { all: string; byLang: Record<string, string> };
    if (stored && typeof stored === 'object' && stored.all) {
      return { all: bufferToF32(Buffer.from(stored.all, 'base64')), byLang: new Map(Object.entries(stored.byLang).map(([l, b]) => [l, bufferToF32(Buffer.from(b, 'base64'))])) };
    }
  }
  const rows = db.prepare("SELECT COALESCE(c.language, 'und') AS lang, e.vec FROM embeddings e JOIN conversations c ON c.id = e.conversation_id WHERE e.model = ?").all(model) as Array<{ lang: string; vec: Buffer }>;
  if (rows.length === 0) return null;
  const groups = new Map<string, Vec[]>();
  const everything: Vec[] = [];
  for (const r of rows) {
    const v = fromInt8(r.vec);
    everything.push(v);
    const list = groups.get(r.lang);
    if (list) list.push(v);
    else groups.set(r.lang, [v]);
  }
  const means: Means = { all: meanVector(everything), byLang: new Map() };
  for (const [lang, list] of groups) if (list.length >= LANGUAGE_MEAN_MIN) means.byLang.set(lang, meanVector(list));
  const value = JSON.stringify({ all: f32ToBuffer(means.all).toString('base64'), byLang: Object.fromEntries([...means.byLang].map(([l, v]) => [l, f32ToBuffer(v).toString('base64')])) });
  db.prepare('INSERT INTO sync_state (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at').run(MEAN_KEY(model), value, Math.floor(Date.now() / 1000));
  return means;
}

function load(db: Db, model: string, means: Means, where: string, params: unknown[] = []): Loaded {
  const rows = db
    .prepare(`SELECT c.id, COALESCE(c.language, 'und') AS lang, e.vec FROM conversations c JOIN embeddings e ON e.conversation_id = c.id WHERE e.model = ? AND ${CORPUS.replace(/\b(deleted|excluded|merchant_msg_count|week|kind)\b/g, 'c.$1')} AND ${where} ORDER BY c.id`)
    .all(model, ...params) as Array<{ id: string; lang: string; vec: Buffer }>;
  return { ids: rows.map((r) => r.id), vectors: rows.map((r) => center(fromInt8(r.vec), means.byLang.get(r.lang) ?? means.all)) };
}
// ---- topics -----------------------------------------------------------------

function percentile(values: number[], q: number): number {
  if (values.length === 0) return 0;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.floor(q * (s.length - 1))))]!;
}

function insertTopic(db: Db, app: string, cluster: Cluster, ids: string[], now: number, p: TopicParams): number {
  const members = cluster.members.map((i) => ids[i]!);
  // New requests join later when they are at least as close as the loosest tenth of the founders.
  const radius = Math.max(p.minSim, percentile(cluster.sims, 0.1));
  const cohesion = cluster.sims.reduce((a, b) => a + b, 0) / Math.max(1, cluster.sims.length);
  const id = Number(
    db.prepare('INSERT INTO topics (app_key, centroid, radius, size, cohesion, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(app, f32ToBuffer(cluster.centroid), radius, members.length, cohesion, now, now).lastInsertRowid,
  );
  const set = db.prepare('UPDATE conversations SET topic_id = ?, topic_sim = ? WHERE id = ?');
  members.forEach((cid, j) => set.run(id, cluster.sims[j]!, cid));
  return id;
}

function refreshTopicStats(db: Db): void {
  db.prepare(
    `UPDATE topics SET
       size = (SELECT COUNT(*) FROM conversations c WHERE c.topic_id = topics.id AND c.deleted = 0 AND c.kind = 'merchant_request'),
       first_week = (SELECT MIN(week) FROM conversations c WHERE c.topic_id = topics.id AND c.deleted = 0 AND c.kind = 'merchant_request'),
       last_week = (SELECT MAX(week) FROM conversations c WHERE c.topic_id = topics.id AND c.deleted = 0 AND c.kind = 'merchant_request')`,
  ).run();
}

export interface FitResult {
  apps: Record<string, { conversations: number; topics: number; assigned: number }>;
  topics: number;
  assigned: number;
  conversations: number;
}

/** Builds topics from scratch for every app with enough requests. Ids change: use only for a first fit or a reset. */
export function fitTopics(db: Db, model: string, now: number, p: TopicParams = TOPIC_PARAMS): FitResult {
  const mean = corpusMeans(db, model, true);
  const result: FitResult = { apps: {}, topics: 0, assigned: 0, conversations: 0 };
  if (!mean) return result;
  db.transaction(() => {
    db.prepare('DELETE FROM topics').run();
    db.prepare('UPDATE conversations SET topic_id = NULL, topic_sim = NULL').run();
  })();
  const apps = (db.prepare(`SELECT app_key, COUNT(*) AS n FROM conversations WHERE ${CORPUS} GROUP BY app_key ORDER BY n DESC`).all() as Array<{ app_key: string; n: number }>).filter((a) => a.n >= p.minAppConversations);
  for (const app of apps) {
    const data = load(db, model, mean, 'c.app_key = ?', [app.app_key]);
    const clusters = fitClusters(data.vectors, { mergeSim: p.mergeSim, minSim: p.minSim, minSize: p.minSize });
    let assigned = 0;
    db.transaction(() => {
      for (const cluster of clusters) {
        insertTopic(db, app.app_key, cluster, data.ids, now, p);
        assigned += cluster.members.length;
      }
    })();
    result.apps[app.app_key] = { conversations: data.ids.length, topics: clusters.length, assigned };
    result.topics += clusters.length;
    result.assigned += assigned;
    result.conversations += data.ids.length;
  }
  refreshTopicStats(db);
  return result;
}

/**
 * Nightly: places requests that have no topic into the nearest existing topic of their app when
 * they are close enough, then looks for new topics among recent requests that fit nowhere.
 * Existing topics keep their id and centre, which is what makes "week 3 of this issue" possible.
 */
export function assignAndDiscover(db: Db, model: string, now: number, p: TopicParams = TOPIC_PARAMS): { assigned: number; newTopics: number; unassigned: number } {
  const mean = corpusMeans(db, model);
  if (!mean) return { assigned: 0, newTopics: 0, unassigned: 0 };
  const topics = db.prepare("SELECT id, app_key, centroid, radius FROM topics WHERE status != 'retired'").all() as Array<{ id: number; app_key: string; centroid: Buffer; radius: number }>;
  const byApp = new Map<string, Array<{ id: number; centroid: Vec; radius: number }>>();
  for (const t of topics) {
    const list = byApp.get(t.app_key) ?? [];
    list.push({ id: t.id, centroid: bufferToF32(t.centroid), radius: t.radius });
    byApp.set(t.app_key, list);
  }
  let assigned = 0;
  let newTopics = 0;
  const apps = (db.prepare(`SELECT DISTINCT app_key FROM conversations WHERE ${CORPUS}`).all() as Array<{ app_key: string }>).map((r) => r.app_key);
  const set = db.prepare('UPDATE conversations SET topic_id = ?, topic_sim = ? WHERE id = ?');
  for (const app of apps) {
    const open = load(db, model, mean, 'c.app_key = ? AND c.topic_id IS NULL', [app]);
    const list = byApp.get(app) ?? [];
    let left: number[] = [];
    db.transaction(() => {
      open.vectors.forEach((v, i) => {
        const hit = list.length ? nearest(v, list.map((t) => t.centroid)) : { index: -1, sim: -2 };
        if (hit.index >= 0 && hit.sim >= list[hit.index]!.radius) {
          set.run(list[hit.index]!.id, hit.sim, open.ids[i]!);
          assigned += 1;
        } else {
          left.push(i);
        }
      });
    })();
    // Older leftovers join their nearest topic on a looser test, so they are counted somewhere.
    if (list.length > 0) {
      const looseCutoff = new Date((now - p.looseAfterDays * 86400) * 1000).toISOString().slice(0, 10);
      const young = new Set((db.prepare(`SELECT id FROM conversations WHERE ${CORPUS} AND app_key = ? AND topic_id IS NULL AND day >= ?`).all(app, looseCutoff) as Array<{ id: string }>).map((r) => r.id));
      const still: number[] = [];
      db.transaction(() => {
        for (const i of left) {
          const hit = young.has(open.ids[i]!) ? { index: -1, sim: -2 } : nearest(open.vectors[i]!, list.map((t) => t.centroid));
          if (hit.index >= 0 && hit.sim >= p.looseSim) {
            set.run(list[hit.index]!.id, hit.sim, open.ids[i]!);
            assigned += 1;
          } else still.push(i);
        }
      })();
      left = still;
    }
    // Discovery among recent leftovers only: an old one-off is not a new topic.
    const cutoff = new Date((now - p.discoverWeeks * 7 * 86400) * 1000).toISOString().slice(0, 10);
    const recent = new Set((db.prepare(`SELECT id FROM conversations WHERE ${CORPUS} AND app_key = ? AND topic_id IS NULL AND week >= ?`).all(app, cutoff) as Array<{ id: string }>).map((r) => r.id));
    const idx = left.filter((i) => recent.has(open.ids[i]!));
    if (idx.length < p.discoverMin) continue;
    const vectors = idx.map((i) => open.vectors[i]!);
    const ids = idx.map((i) => open.ids[i]!);
    const clusters = fitClusters(vectors, { k: Math.max(2, Math.round(idx.length / 10)), mergeSim: p.mergeSim, minSim: Math.max(p.minSim, 0.4), minSize: p.discoverMinSize });
    db.transaction(() => {
      for (const cluster of clusters) {
        const cohesion = cluster.sims.reduce((a, b) => a + b, 0) / cluster.sims.length;
        if (cohesion < p.discoverCohesion) continue;
        // Skip a cluster that is really an existing topic's fringe.
        if (list.some((t) => dot(t.centroid, cluster.centroid) >= p.mergeSim)) continue;
        insertTopic(db, app, cluster, ids, now, p);
        newTopics += 1;
      }
    })();
  }
  refreshTopicStats(db);
  const unassigned = (db.prepare(`SELECT COUNT(*) AS n FROM conversations WHERE ${CORPUS} AND topic_id IS NULL`).get() as { n: number }).n;
  return { assigned, newTopics, unassigned };
}

// ---- phrases ----------------------------------------------------------------

const NUMERIC_RE = /^[0-9]+$/;

function cleanPhrase(gram: string, lists: WordLists): boolean {
  const tokens = gram.split(' ');
  const empty = (t: string) => lists.stopwords.has(t) || NUMERIC_RE.test(t);
  if (empty(tokens[0]!) || empty(tokens[tokens.length - 1]!)) return false;
  return tokens.some((t) => !empty(t) && !lists.politeness.has(t) && !lists.filler.has(t));
}

/**
 * Top phrases for every topic: phrases common inside the topic and uncommon in the rest of the
 * app (a TF-IDF over topics). Two and three word phrases are preferred over single words.
 */
/**
 * A phrase must come from at least this many shops to describe a topic. A person's name or a
 * store's name is used by one shop, so this keeps both out of titles and out of anything sent
 * to the naming API.
 */
export const PHRASE_MIN_SHOPS = 3;

export function computeTopicPhrases(db: Db, lists: AnyLists, p: TopicParams = TOPIC_PARAMS): number {
  const rows = db
    .prepare(
      `SELECT c.id, c.app_key, c.topic_id, COALESCE(c.language, 'und') AS lang, COALESCE(c.shop_key, c.contact_hash, c.id) AS shop, m.text
       FROM conversations c JOIN messages m ON m.conversation_id = c.id
       WHERE ${CORPUS.replace(/\b(deleted|excluded|merchant_msg_count|week|kind)\b/g, 'c.$1')} AND m.is_dup = 0 AND m.seq < 3 ORDER BY c.id, m.seq`,
    )
    .iterate() as IterableIterator<{ id: string; app_key: string; topic_id: number | null; lang: string; shop: string; text: string }>;
  const appDf = new Map<string, Map<string, number>>();
  const appN = new Map<string, number>();
  const topicTf = new Map<number, Map<string, { n: number; count: number; shops: Set<string> }>>();
  const topicSize = new Map<number, number>();
  const flush = (conv: { app_key: string; topic_id: number | null; lang: string; shop: string } | null, texts: string[]) => {
    if (!conv) return;
    const l = resolveLists(lists, conv.lang);
    const grams = conversationGrams([requestText(texts)], l);
    let df = appDf.get(conv.app_key);
    if (!df) appDf.set(conv.app_key, (df = new Map()));
    appN.set(conv.app_key, (appN.get(conv.app_key) ?? 0) + 1);
    let tf: Map<string, { n: number; count: number; shops: Set<string> }> | undefined;
    if (conv.topic_id !== null) {
      tf = topicTf.get(conv.topic_id);
      if (!tf) topicTf.set(conv.topic_id, (tf = new Map()));
      topicSize.set(conv.topic_id, (topicSize.get(conv.topic_id) ?? 0) + 1);
    }
    for (const [gram, n] of grams) {
      if (!cleanPhrase(gram, l)) continue;
      df.set(gram, (df.get(gram) ?? 0) + 1);
      if (tf) {
        const e = tf.get(gram);
        if (e) {
          e.count += 1;
          if (e.shops.size < PHRASE_MIN_SHOPS) e.shops.add(conv.shop);
        } else tf.set(gram, { n, count: 1, shops: new Set([conv.shop]) });
      }
    }
  };
  let current: { id: string; app_key: string; topic_id: number | null; lang: string; shop: string } | null = null;
  let texts: string[] = [];
  for (const r of rows) {
    if (!current || current.id !== r.id) {
      flush(current, texts);
      current = r;
      texts = [];
    }
    texts.push(r.text);
  }
  flush(current, texts);

  const apps = new Map((db.prepare('SELECT id, app_key FROM topics').all() as Array<{ id: number; app_key: string }>).map((t) => [t.id, t.app_key]));
  const update = db.prepare('UPDATE topics SET phrases_json = ? WHERE id = ?');
  let updated = 0;
  db.transaction(() => {
    for (const [topicId, tf] of topicTf) {
      const app = apps.get(topicId);
      if (!app) continue;
      const size = topicSize.get(topicId) ?? 1;
      const df = appDf.get(app)!;
      const total = appN.get(app) ?? 1;
      const floor = Math.max(2, Math.ceil(size * 0.08));
      const scored = [...tf.entries()]
        .filter(([, e]) => e.count >= floor && e.shops.size >= PHRASE_MIN_SHOPS)
        .map(([gram, e]) => ({ gram, n: e.n, count: e.count, score: (e.count / size) * Math.log(1 + total / (df.get(gram) ?? 1)) * (e.n >= 2 ? 1.6 : 1) }))
        .sort((a, b) => b.score - a.score)
        .slice(0, 40);
      // Drop a phrase when a longer kept phrase contains it and covers most of the same requests.
      const kept: typeof scored = [];
      for (const s of scored) {
        if (kept.some((k) => ` ${k.gram} `.includes(` ${s.gram} `) && k.count >= 0.6 * s.count)) continue;
        if (kept.some((k) => ` ${s.gram} `.includes(` ${k.gram} `) && s.count >= 0.8 * k.count)) {
          const i = kept.findIndex((k) => ` ${s.gram} `.includes(` ${k.gram} `));
          kept[i] = s;
          continue;
        }
        kept.push(s);
        if (kept.length >= p.phrasesPerTopic) break;
      }
      update.run(JSON.stringify(kept.map((k) => ({ phrase: k.gram, share: Number((k.count / size).toFixed(2)) }))), topicId);
      updated += 1;
    }
  })();
  return updated;
}

export function topicCoverage(db: Db): { conversations: number; withTopic: number; topics: number; byApp: Array<{ app: string; conversations: number; withTopic: number; topics: number }> } {
  const byApp = db
    .prepare(
      `SELECT app_key AS app, COUNT(*) AS conversations, SUM(topic_id IS NOT NULL) AS withTopic,
              (SELECT COUNT(*) FROM topics t WHERE t.app_key = conversations.app_key) AS topics
       FROM conversations WHERE ${CORPUS} GROUP BY app_key ORDER BY conversations DESC`,
    )
    .all() as Array<{ app: string; conversations: number; withTopic: number; topics: number }>;
  return {
    conversations: byApp.reduce((a, r) => a + r.conversations, 0),
    withTopic: byApp.reduce((a, r) => a + r.withTopic, 0),
    topics: (db.prepare('SELECT COUNT(*) AS n FROM topics').get() as { n: number }).n,
    byApp,
  };
}
