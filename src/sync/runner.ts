import type { Config } from '../config.js';
import { type Db } from '../db/schema.js';
import { loadBoilerplate, rebuildBoilerplate, rebuildNgramWeekly, rebuildWeeklyTotals } from '../ingest/aggregate.js';
import { AppMatcher, type AppsConfig, syncAppsToDb } from '../ingest/apps.js';
import type { AnyLists } from '../ingest/ngrams.js';
import { type IngestContext, processConversation, purgeConversation, upsertConversation } from '../ingest/pipeline.js';
import { IntercomClient, IntercomError } from '../intercom/client.js';
import type { SearchFilter } from '../intercom/types.js';
import type { Logger } from '../logger.js';
import { ContactResolver, fetchFullConversation } from './fetch.js';

export interface SyncDeps {
  db: Db;
  client: IntercomClient;
  config: Config;
  apps: AppsConfig;
  lists: AnyLists;
  logger: Logger;
  now?: () => number;
}

export const nowSeconds = (): number => Math.floor(Date.now() / 1000);

// ---- sync_state and sync_runs ---------------------------------------------

export function getState<T>(db: Db, key: string): T | null {
  const row = db.prepare('SELECT value FROM sync_state WHERE key = ?').get(key) as { value: string } | undefined;
  return row ? (JSON.parse(row.value) as T) : null;
}

export function setState(db: Db, key: string, value: unknown, now = nowSeconds()): void {
  db.prepare(
    `INSERT INTO sync_state (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).run(key, JSON.stringify(value), now);
}

export function clearState(db: Db, key: string): void {
  db.prepare('DELETE FROM sync_state WHERE key = ?').run(key);
}

export function startRun(db: Db, kind: string, now = nowSeconds()): number {
  // A run still marked as running was killed: only one job of a kind runs at a time.
  db.prepare("UPDATE sync_runs SET status = 'failed', error = 'interrupted', finished_at = ? WHERE kind = ? AND status = 'running'").run(now, kind);
  return Number(db.prepare("INSERT INTO sync_runs (kind, started_at, status) VALUES (?, ?, 'running')").run(kind, now).lastInsertRowid);
}

export function finishRun(db: Db, id: number, status: 'ok' | 'failed' | 'partial', stats: unknown, error: string | null = null, now = nowSeconds()): void {
  db.prepare('UPDATE sync_runs SET finished_at = ?, status = ?, stats_json = ?, error = ? WHERE id = ?').run(now, status, JSON.stringify(stats), error, id);
}

// ---- queue ----------------------------------------------------------------

/** Adds or refreshes a queue entry. An entry already done for this updated_at is left alone. */
export function enqueue(db: Db, id: string, updatedAt: number, now = nowSeconds()): boolean {
  const info = db
    .prepare(
      `INSERT INTO fetch_queue (conversation_id, updated_at, status, attempts, enqueued_at) VALUES (?, ?, 'pending', 0, ?)
       ON CONFLICT (conversation_id) DO UPDATE SET
         status = 'pending', attempts = 0, last_error = NULL, updated_at = excluded.updated_at, enqueued_at = excluded.enqueued_at
       WHERE fetch_queue.updated_at < excluded.updated_at OR fetch_queue.status = 'failed'`,
    )
    .run(id, updatedAt, now);
  return info.changes > 0;
}

export interface QueueStats {
  processed: number;
  changed: number;
  failed: number;
  notFound: number;
  excluded: number;
  noMerchantText: number;
  messages: number;
  autoRepliesDropped: number;
  partsPaged: number;
  partsTruncated: number;
  unknownPartTypes: Record<string, number>;
  weeks: Set<string>;
  stopped: boolean;
}

/** Resolves the Intercom tag ids behind `exclude` rules on tags, for use as a search filter. */
export async function excludeTagFilter(client: IntercomClient, apps: AppsConfig): Promise<SearchFilter[]> {
  const names = apps.exclude.filter((r) => r.field === 'tags' && r.match === 'equals').map((r) => r.pattern.toLowerCase());
  if (names.length === 0) return [];
  const tags = await client.request<{ data?: Array<{ id: string; name: string }> }>('GET', '/tags');
  const ids = (tags.data ?? []).filter((t) => names.includes(String(t.name).toLowerCase())).map((t) => String(t.id));
  return ids.length ? [{ field: 'tag_ids', operator: 'NIN', value: ids }] : [];
}

/**
 * Worker pool over the pending queue. Each conversation is fetched, processed and written in its
 * own transaction, so the process can be killed at any point and resumed without duplicates.
 */
export async function processQueue(deps: SyncDeps, opts: { shouldStop?: () => boolean; progressEvery?: number } = {}): Promise<QueueStats> {
  const { db, client, config, logger } = deps;
  const now = deps.now ?? nowSeconds;
  const matcher = new AppMatcher(deps.apps);
  const contacts = new ContactResolver(client, db, config.hashSecret, now);
  const boilerplate = loadBoilerplate(db);
  const stats: QueueStats = {
    processed: 0, changed: 0, failed: 0, notFound: 0, excluded: 0, noMerchantText: 0, messages: 0,
    autoRepliesDropped: 0, partsPaged: 0, partsTruncated: 0, unknownPartTypes: {}, weeks: new Set(), stopped: false,
  };
  const sameBody = db.prepare('SELECT COUNT(DISTINCT contact_hash) AS n FROM conversations WHERE body_fp = ? AND contact_hash IS NOT ?');
  const sameBodyContacts = (fp: string, contactHash: string | null) => (sameBody.get(fp, contactHash) as { n: number }).n;
  const contactCount = db.prepare('SELECT COUNT(*) AS n FROM conversations WHERE contact_hash = ?');
  const contactConversations = (contactHash: string) => (contactCount.get(contactHash) as { n: number }).n;
  const pending = (db.prepare("SELECT conversation_id AS id FROM fetch_queue WHERE status = 'pending' ORDER BY enqueued_at, conversation_id").all() as Array<{ id: string }>).map((r) => r.id);
  const done = db.prepare("UPDATE fetch_queue SET status = 'done', finished_at = ?, last_error = NULL WHERE conversation_id = ?");
  const fail = db.prepare("UPDATE fetch_queue SET status = 'failed', attempts = attempts + 1, last_error = ?, finished_at = ? WHERE conversation_id = ?");
  const total = pending.length;
  const every = opts.progressEvery ?? 500;
  const started = Date.now();
  let cursor = 0;

  const one = async (id: string): Promise<void> => {
    try {
      const fetched = await fetchFullConversation(client, id);
      const contactId = fetched.conv.contacts?.contacts?.[0]?.id;
      const contact = await contacts.get(contactId ? String(contactId) : null);
      const ctx: IngestContext = { matcher, boilerplate, hashSecret: config.hashSecret, now: now(), sameBodyContacts, contactConversations };
      const processed = processConversation(fetched.conv, contact, ctx, { partsTruncated: fetched.partsTruncated });
      const result = upsertConversation(db, processed);
      done.run(now(), id);
      for (const w of result.weeks) stats.weeks.add(w);
      if (result.changed) stats.changed += 1;
      if (processed.row.excluded) stats.excluded += 1;
      else if (processed.messages.length === 0) stats.noMerchantText += 1;
      stats.messages += processed.messages.length;
      stats.autoRepliesDropped += processed.dropped.autoReplies;
      if (fetched.pagesFetched > 1) stats.partsPaged += 1;
      if (fetched.partsTruncated) stats.partsTruncated += 1;
      for (const t of processed.unknownPartTypes) stats.unknownPartTypes[t] = (stats.unknownPartTypes[t] ?? 0) + 1;
    } catch (err) {
      if (err instanceof IntercomError && err.status === 404) {
        const week = purgeConversation(db, id, now());
        if (week) stats.weeks.add(week);
        done.run(now(), id);
        stats.notFound += 1;
      } else {
        // IntercomError messages carry status and error code only, never a body.
        const message = err instanceof Error ? `${err.name}: ${err.message}`.slice(0, 300) : 'unknown error';
        fail.run(message, now(), id);
        stats.failed += 1;
        logger.warn({ conversation: id, error: message }, 'conversation failed');
      }
    }
    stats.processed += 1;
    if (stats.processed % every === 0) {
      const rate = stats.processed / ((Date.now() - started) / 1000);
      logger.info({ processed: stats.processed, total, failed: stats.failed, perSecond: Number(rate.toFixed(2)), etaMinutes: Math.round((total - stats.processed) / rate / 60) }, 'queue progress');
    }
  };

  const worker = async (): Promise<void> => {
    for (;;) {
      if (opts.shouldStop?.()) {
        stats.stopped = true;
        return;
      }
      const id = pending[cursor++];
      if (id === undefined) return;
      await one(id);
    }
  };
  // More workers than the HTTP concurrency cap is fine: the client limiter is the real gate.
  await Promise.all(Array.from({ length: Math.max(1, config.intercomConcurrency) }, () => worker()));
  return stats;
}

/** Rebuilds derived tables. `weeks` limits the work to stale weeks; omit it for a full rebuild. */
export function rebuildDerived(deps: SyncDeps, weeks?: string[], opts: { boilerplate?: boolean } = {}): { boilerplateFlagged: number; messagesRecleaned: number; ngramRows: number; weeks: number } {
  const { db, config, lists } = deps;
  const now = (deps.now ?? nowSeconds)();
  let boilerplateFlagged = 0;
  let messagesRecleaned = 0;
  let target = weeks;
  if (opts.boilerplate) {
    const b = rebuildBoilerplate(db, config.boilerplateMinConvs, now, config.boilerplateLongMinConvs, lists);
    boilerplateFlagged = b.flagged;
    messagesRecleaned = b.messagesChanged;
    if (b.messagesChanged > 0) target = undefined; // text changed across the corpus: rebuild everything
  }
  rebuildWeeklyTotals(db, target);
  const ngrams = rebuildNgramWeekly(db, lists, target);
  return { boilerplateFlagged, messagesRecleaned, ngramRows: ngrams.rows, weeks: ngrams.weeks };
}

export function prepareDb(deps: SyncDeps): void {
  syncAppsToDb(deps.db, deps.apps);
}

export function serializableStats(stats: QueueStats): Record<string, unknown> {
  return { ...stats, weeks: stats.weeks.size };
}
