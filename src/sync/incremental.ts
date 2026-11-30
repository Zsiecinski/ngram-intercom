import type { Db } from '../db/schema.js';
import { AppMatcher } from '../ingest/apps.js';
import { purgeConversation } from '../ingest/pipeline.js';
import type { DeletedConversationsPage, SearchQuery } from '../intercom/types.js';
import {
  enqueue, excludeTagFilter, finishRun, getState, nowSeconds, prepareDb, processQueue, rebuildDerived,
  serializableStats, setState, startRun, type SyncDeps,
} from './runner.js';

const CHECKPOINT_KEY = 'incremental';
const DELETED_KEY = 'deleted_purge';
const OVERLAP_SECONDS = 2 * 3600;
const MONTH_SECONDS = Math.round(30.44 * 86400);

interface Checkpoint {
  updatedAt: number;
}

/** Where the incremental sync starts when it has never run: the newest update we already hold. */
function initialCheckpoint(db: Db, now: number): number {
  const row = db.prepare('SELECT MAX(updated_at) AS m FROM conversations').get() as { m: number | null };
  return row.m ?? now - 86400;
}

/**
 * Removes conversations older than the retention window, with their messages and aggregates.
 * Age is measured from the first merchant message (or creation when there is none).
 */
export function enforceRetention(db: Db, retentionMonths: number, now: number): { removed: number; cutoff: number } {
  const cutoff = now - retentionMonths * MONTH_SECONDS;
  return db.transaction(() => {
    const old = db.prepare('SELECT id FROM conversations WHERE COALESCE(first_merchant_at, created_at) < ?').all(cutoff) as Array<{ id: string }>;
    const delMessages = db.prepare('DELETE FROM messages WHERE conversation_id = ?');
    const delConv = db.prepare('DELETE FROM conversations WHERE id = ?');
    const delQueue = db.prepare('DELETE FROM fetch_queue WHERE conversation_id = ?');
    for (const { id } of old) {
      delMessages.run(id);
      delConv.run(id);
      delQueue.run(id);
    }
    // A week is dropped once its Monday is more than a week before the cutoff (fully outside).
    const lastGone = new Date((cutoff - 7 * 86400) * 1000).toISOString().slice(0, 10);
    db.prepare('DELETE FROM weekly_totals WHERE week < ?').run(lastGone);
    db.prepare('DELETE FROM ngram_weekly WHERE week < ?').run(lastGone);
    return { removed: old.length, cutoff };
  })();
}

/** Purges conversations that Intercom reports as deleted. Returns stale weeks. */
async function purgeDeleted(deps: SyncDeps, weeks: Set<string>): Promise<{ checked: number; purged: number }> {
  const { db, client } = deps;
  const now = (deps.now ?? nowSeconds)();
  const state = getState<{ lastDeletedAt: number }>(db, DELETED_KEY);
  // Re-read one day of overlap each night. The first run reads everything Intercom lists.
  const stopBefore = state ? state.lastDeletedAt - 86400 : 0;
  let checked = 0;
  let purged = 0;
  let newest = state?.lastDeletedAt ?? 0;
  for (let page = 1; page <= 2000; page++) {
    const res: DeletedConversationsPage = await client.listDeletedConversations(page, 60);
    const items = res.conversations ?? [];
    if (items.length === 0) break;
    let reachedOld = false;
    for (const item of items) {
      checked += 1;
      const deletedAt = Number(item.deleted_at ?? 0);
      newest = Math.max(newest, deletedAt);
      if (deletedAt && deletedAt < stopBefore) reachedOld = true;
      const week = purgeConversation(db, String(item.id), now);
      if (week) {
        weeks.add(week);
        purged += 1;
      }
    }
    const totalPages = Number((res.pages as { total_pages?: number } | null | undefined)?.total_pages ?? 0);
    if (reachedOld || (totalPages && page >= totalPages) || items.length < 60) break;
  }
  setState(db, DELETED_KEY, { lastDeletedAt: newest || now }, now);
  return { checked, purged };
}

export interface IncrementalOptions {
  shouldStop?: () => boolean;
  /** Called after a successful run, for the movers job. */
  after?: (deps: SyncDeps, changedWeeks: string[]) => Promise<unknown> | unknown;
}

export async function runIncremental(deps: SyncDeps, opts: IncrementalOptions = {}): Promise<Record<string, unknown>> {
  const { db, client, config, logger } = deps;
  const now = deps.now ?? nowSeconds;
  prepareDb(deps);
  const runId = startRun(db, 'incremental', now());
  const t0 = Date.now();
  try {
    const checkpoint = getState<Checkpoint>(db, CHECKPOINT_KEY)?.updatedAt ?? initialCheckpoint(db, now());
    const from = checkpoint - OVERLAP_SECONDS;
    const retentionCutoff = now() - config.retentionMonths * MONTH_SECONDS;

    // 1. Find conversations updated since the checkpoint (minus two hours of overlap).
    const exclude = await excludeTagFilter(client, deps.apps);
    const query: SearchQuery = { operator: 'AND', value: [{ field: 'updated_at', operator: '>', value: from }, ...exclude] };
    const known = db.prepare('SELECT updated_at FROM conversations WHERE id = ?');
    let seen = 0;
    let queued = 0;
    let maxUpdated = checkpoint;
    let stopped = false;
    for await (const page of client.iterateSearchPages(query, { sort: { field: 'updated_at', order: 'ascending' }, perPage: 150 })) {
      db.transaction(() => {
        for (const c of page.conversations) {
          seen += 1;
          const updatedAt = Number(c.updated_at ?? 0);
          maxUpdated = Math.max(maxUpdated, updatedAt);
          if (Number(c.created_at ?? 0) < retentionCutoff) continue;
          const row = known.get(String(c.id)) as { updated_at: number } | undefined;
          if (row && row.updated_at >= updatedAt) continue; // already holds this version
          if (enqueue(db, String(c.id), updatedAt, now())) queued += 1;
        }
      })();
      if (opts.shouldStop?.()) {
        stopped = true;
        break;
      }
    }

    // 2. Refetch and replace merchant messages for everything queued (and earlier failures).
    db.prepare("UPDATE fetch_queue SET status = 'pending' WHERE status = 'failed' AND attempts < 3").run();
    const queue = stopped ? null : await processQueue(deps, { shouldStop: opts.shouldStop });
    const interrupted = stopped || queue?.stopped === true;
    const weeks = new Set<string>(queue?.weeks ?? []);

    // 3. Purge deletions, then enforce retention.
    const deleted = interrupted ? { checked: 0, purged: 0 } : await purgeDeleted(deps, weeks);
    const retention = interrupted ? { removed: 0, cutoff: retentionCutoff } : enforceRetention(db, config.retentionMonths, now());

    // 4. Rebuild aggregates for the weeks that changed. Nothing changed means nothing to do.
    let derived: unknown = null;
    if (!interrupted && (weeks.size > 0 || retention.removed > 0)) {
      derived = rebuildDerived(deps, [...weeks], { boilerplate: true });
    }

    // 5. Advance the checkpoint only when the whole run completed.
    if (!interrupted) setState(db, CHECKPOINT_KEY, { updatedAt: maxUpdated }, now());

    const failedRows = db.prepare("SELECT conversation_id AS id, attempts, last_error AS error FROM fetch_queue WHERE status = 'failed' ORDER BY conversation_id").all();
    const report = {
      checkpointBefore: checkpoint,
      checkpointAfter: interrupted ? checkpoint : maxUpdated,
      searched: seen,
      queued,
      ...(queue ? serializableStats(queue) : {}),
      changedWeeks: [...weeks].sort(),
      deleted,
      retention,
      derived,
      failedConversations: failedRows,
      apiCalls: client.calls,
      seconds: Math.round((Date.now() - t0) / 1000),
      interrupted,
    };
    if (!interrupted && opts.after) (report as Record<string, unknown>).after = await opts.after(deps, [...weeks]);
    finishRun(db, runId, interrupted || failedRows.length ? 'partial' : 'ok', report, null, now());
    logger.info({ searched: seen, queued, changed: queue?.changed ?? 0, failed: failedRows.length, seconds: report.seconds }, 'incremental sync finished');
    return report;
  } catch (err) {
    const message = err instanceof Error ? `${err.name}: ${err.message}`.slice(0, 500) : 'unknown error';
    finishRun(db, runId, 'failed', { apiCalls: client.calls }, message, now());
    throw err;
  }
}

/** Reapplies config/apps.json to stored conversations without calling Intercom (npm run remap). */
export function remap(deps: SyncDeps): { conversations: number; changed: number; excluded: number } {
  const { db } = deps;
  prepareDb(deps);
  const matcher = new AppMatcher(deps.apps);
  const rows = db
    .prepare('SELECT id, app_key, excluded, brand_id, source_url_host, tags_json, fin_source_title, contact_app, team_assignee_id FROM conversations WHERE deleted = 0')
    .all() as Array<{ id: string; app_key: string; excluded: string | null; brand_id: string | null; source_url_host: string | null; tags_json: string; fin_source_title: string | null; contact_app: string | null; team_assignee_id: string | null }>;
  const update = db.prepare('UPDATE conversations SET app_key = ?, excluded = ? WHERE id = ?');
  let changed = 0;
  let excluded = 0;
  db.transaction(() => {
    for (const r of rows) {
      const input = {
        brand: r.brand_id,
        sourceUrl: r.source_url_host ? `https://${r.source_url_host}/` : null,
        tags: JSON.parse(r.tags_json) as string[],
        finSourceTitle: r.fin_source_title,
        contactApplication: r.contact_app,
        teamAssigneeId: r.team_assignee_id,
      };
      const app = matcher.match(input);
      const ex = matcher.excluded(input);
      if (ex) excluded += 1;
      if (app !== r.app_key || ex !== r.excluded) {
        update.run(app, ex, r.id);
        changed += 1;
      }
    }
  })();
  if (changed > 0) rebuildDerived(deps, undefined);
  return { conversations: rows.length, changed, excluded };
}
