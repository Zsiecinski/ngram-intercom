import type { Db } from '../db/schema.js';
import { CORPUS } from '../ingest/aggregate.js';
import type { WordLists } from '../ingest/ngrams.js';
import type { Logger } from '../logger.js';
import { lastCompleteWeek } from '../query/engine.js';
import { type ClassifierConfig, type ClassifyFn, type ClassifyResult, classifyGrams } from './classify.js';
import { runMovers } from './run.js';
import type { MoversParams } from './score.js';

export const CLASSIFIER_CONSENT_KEY = 'classifier_confirmed';

export interface MoversJobDeps {
  db: Db;
  lists: WordLists;
  params: MoversParams;
  logger: Logger;
  now: () => number;
  /** Present only when an API key is configured. */
  classifier?: { config: ClassifierConfig; classify: ClassifyFn };
}

export function classifierConfirmed(db: Db): boolean {
  const row = db.prepare('SELECT value FROM sync_state WHERE key = ?').get(CLASSIFIER_CONSENT_KEY) as { value: string } | undefined;
  return row ? JSON.parse(row.value) === true : false;
}

export function setClassifierConfirmed(db: Db, confirmed: boolean, now: number): void {
  db.prepare('INSERT INTO sync_state (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at').run(CLASSIFIER_CONSENT_KEY, JSON.stringify(confirmed), now);
}

/** App tabs worth computing: every configured app that has conversations. */
export function activeApps(db: Db): string[] {
  const have = new Set((db.prepare(`SELECT DISTINCT app_key FROM conversations WHERE ${CORPUS}`).all() as Array<{ app_key: string }>).map((r) => r.app_key));
  return (db.prepare('SELECT key FROM apps ORDER BY sort').all() as Array<{ key: string }>).map((r) => r.key).filter((k) => have.has(k));
}

/**
 * The nightly feed job: score, label new candidates (only when a key is set and Zach has
 * confirmed), then score again so phrases labelled as filler leave the feed.
 */
export async function runMoversJob(deps: MoversJobDeps, opts: { week?: string; classify?: boolean } = {}): Promise<Record<string, unknown>> {
  const { db, lists, params, logger } = deps;
  const now = deps.now();
  db.prepare("UPDATE sync_runs SET status = 'failed', error = 'interrupted', finished_at = ? WHERE kind = 'movers' AND status = 'running'").run(now);
  const runId = Number(db.prepare("INSERT INTO sync_runs (kind, started_at, status) VALUES ('movers', ?, 'running')").run(now).lastInsertRowid);
  const t0 = Date.now();
  try {
    const week = opts.week ?? lastCompleteWeek(now);
    const apps = activeApps(db);
    let result = runMovers(db, lists, params, { week, apps, now });
    let classifier: ClassifyResult | { skipped: string };
    if (opts.classify === false) classifier = { skipped: 'turned off for this run' };
    else if (!deps.classifier) {
      classifier = { skipped: 'ANTHROPIC_API_KEY is not set' };
      logger.info({}, 'movers: classifier skipped, no API key');
    } else if (!classifierConfirmed(db)) {
      classifier = { skipped: 'not confirmed yet (run: npm run movers -- --confirm-classifier)' };
      logger.info({}, 'movers: classifier skipped, waiting for confirmation');
    } else {
      classifier = await classifyGrams(db, result.candidates, deps.classifier.config, deps.classifier.classify, now, logger);
      if (classifier.filler > 0) result = runMovers(db, lists, params, { week, apps, now });
    }
    const report = { week, apps, rows: result.rows, candidates: result.candidates.length, classifier, seconds: Math.round((Date.now() - t0) / 1000) };
    db.prepare("UPDATE sync_runs SET finished_at = ?, status = 'ok', stats_json = ? WHERE id = ?").run(deps.now(), JSON.stringify(report), runId);
    return report;
  } catch (err) {
    const message = err instanceof Error ? `${err.name}: ${err.message}`.slice(0, 500) : 'unknown error';
    db.prepare("UPDATE sync_runs SET finished_at = ?, status = 'failed', error = ? WHERE id = ?").run(deps.now(), message, runId);
    throw err;
  }
}
