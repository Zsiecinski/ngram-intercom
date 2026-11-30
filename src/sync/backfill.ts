import type { SearchQuery } from '../intercom/types.js';
import {
  clearState, enqueue, excludeTagFilter, finishRun, getState, nowSeconds, prepareDb, processQueue, rebuildDerived,
  serializableStats, setState, startRun, type SyncDeps,
} from './runner.js';

const STATE_KEY = 'backfill';
const DAY = 86400;

interface BackfillState {
  since: number;
  until: number;
  /** [from, to) windows in unix seconds, oldest first. */
  windows: Array<[number, number]>;
  windowIndex: number;
  cursor: string | null;
  enumerated: number;
  enumerationDone: boolean;
  startedAt: number;
}

export interface BackfillOptions {
  /** Unix seconds. Defaults to 12 months back. */
  since?: number;
  until?: number;
  /** Ignore a saved checkpoint and start enumeration again. Queue rows already done are kept. */
  restart?: boolean;
  shouldStop?: () => boolean;
}

/** Month sized windows (30 days), oldest first. */
export function buildWindows(since: number, until: number, size = 30 * DAY): Array<[number, number]> {
  const windows: Array<[number, number]> = [];
  for (let from = since; from < until; from += size) windows.push([from, Math.min(from + size, until)]);
  return windows;
}

export async function runBackfill(deps: SyncDeps, opts: BackfillOptions = {}): Promise<Record<string, unknown>> {
  const { db, client, logger } = deps;
  const now = deps.now ?? nowSeconds;
  prepareDb(deps);
  const runId = startRun(db, 'backfill', now());
  const t0 = Date.now();
  try {
    let state = opts.restart ? null : getState<BackfillState>(db, STATE_KEY);
    if (state && ((opts.since !== undefined && opts.since !== state.since) || (opts.until !== undefined && opts.until !== state.until))) {
      logger.info({}, 'backfill: window differs from the saved checkpoint, starting enumeration again');
      state = null;
    }
    if (!state) {
      const until = opts.until ?? now();
      const since = opts.since ?? until - 365 * DAY;
      state = { since, until, windows: buildWindows(since, until), windowIndex: 0, cursor: null, enumerated: 0, enumerationDone: false, startedAt: now() };
      setState(db, STATE_KEY, state, now());
    } else {
      logger.info({ windowIndex: state.windowIndex, windows: state.windows.length, enumerated: state.enumerated, enumerationDone: state.enumerationDone }, 'backfill: resuming from checkpoint');
    }

    // Step 1: enumerate ids window by window, saving the window and cursor after every page.
    const exclude = await excludeTagFilter(client, deps.apps);
    let stopped = false;
    while (!state.enumerationDone && !stopped) {
      const window = state.windows[state.windowIndex];
      if (!window) {
        state.enumerationDone = true;
        setState(db, STATE_KEY, state, now());
        break;
      }
      const [from, to] = window;
      // created_at filters are exclusive, and windows overlap by one second so nothing falls between them.
      const query: SearchQuery = {
        operator: 'AND',
        value: [{ field: 'created_at', operator: '>', value: from - 1 }, { field: 'created_at', operator: '<', value: to + 1 }, ...exclude],
      };
      for await (const page of client.iterateSearchPages(query, { sort: { field: 'created_at', order: 'ascending' }, perPage: 150, startingAfter: state.cursor })) {
        db.transaction(() => {
          for (const c of page.conversations) enqueue(db, String(c.id), Number(c.updated_at ?? 0), now());
        })();
        state.enumerated += page.conversations.length;
        state.cursor = page.pages?.next?.starting_after ?? null;
        setState(db, STATE_KEY, state, now());
        if (opts.shouldStop?.()) {
          stopped = true;
          break;
        }
      }
      if (stopped) break;
      state.windowIndex += 1;
      state.cursor = null;
      setState(db, STATE_KEY, state, now());
      logger.info({ window: state.windowIndex, of: state.windows.length, enumerated: state.enumerated }, 'backfill: window enumerated');
    }

    // Step 2: work through the queue. Earlier failures get another chance on each run.
    db.prepare("UPDATE fetch_queue SET status = 'pending' WHERE status = 'failed' AND attempts < 3").run();
    const enumerateSeconds = (Date.now() - t0) / 1000;
    const t1 = Date.now();
    const queue = stopped ? null : await processQueue(deps, { shouldStop: opts.shouldStop });
    const queueSeconds = (Date.now() - t1) / 1000;
    const interrupted = stopped || queue?.stopped === true;

    // Step 3: derived tables, only when the queue has been fully worked.
    const t2 = Date.now();
    const derived = interrupted ? null : rebuildDerived(deps, undefined, { boilerplate: true });
    const failedRows = db.prepare("SELECT conversation_id AS id, attempts, last_error AS error FROM fetch_queue WHERE status = 'failed' ORDER BY conversation_id").all();
    const counts = db.prepare("SELECT status, COUNT(*) AS n FROM fetch_queue GROUP BY status").all();
    const report = {
      since: state.since,
      until: state.until,
      // Unique conversations queued. Search hits can exceed this because windows overlap by a second.
      enumerated: (db.prepare('SELECT COUNT(*) AS n FROM fetch_queue').get() as { n: number }).n,
      searchHits: state.enumerated,
      queue: counts,
      ...(queue ? serializableStats(queue) : {}),
      derived,
      failedConversations: failedRows,
      apiCalls: client.calls,
      seconds: { enumerate: Math.round(enumerateSeconds), queue: Math.round(queueSeconds), derived: Math.round((Date.now() - t2) / 1000), total: Math.round((Date.now() - t0) / 1000) },
      interrupted,
    };
    if (!interrupted) {
      // The nightly sync continues from when this backfill began enumerating.
      if (!getState(db, 'incremental')) setState(db, 'incremental', { updatedAt: state.startedAt }, now());
      clearState(db, STATE_KEY);
    }
    finishRun(db, runId, interrupted ? 'partial' : failedRows.length ? 'partial' : 'ok', report, null, now());
    return report;
  } catch (err) {
    const message = err instanceof Error ? `${err.name}: ${err.message}`.slice(0, 500) : 'unknown error';
    finishRun(db, runId, 'failed', { apiCalls: client.calls }, message, now());
    throw err;
  }
}
