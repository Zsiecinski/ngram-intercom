// Single entry point for the batch commands exposed as npm scripts.
import { type Config, loadConfig } from './config.js';
import { dbPath, openDb } from './db/schema.js';
import { loadAppsConfig } from './ingest/apps.js';
import { wordListsByLanguage } from './ingest/ngrams.js';
import { IntercomClient } from './intercom/client.js';
import { createLogger } from './logger.js';
import type { SyncDeps } from './sync/runner.js';

const planned: Record<string, { phase: number; summary: string }> = {};

function makeClient(config: Config): IntercomClient {
  return new IntercomClient({
    baseUrl: config.intercomBaseUrl,
    token: config.intercomToken,
    rps: config.intercomRps,
    concurrency: config.intercomConcurrency,
    logger: createLogger(config.logLevel),
  });
}

function syncDeps(config: Config): SyncDeps {
  return {
    db: openDb(dbPath(config.dataDir)),
    client: makeClient(config),
    config,
    apps: loadAppsConfig('config/apps.json'),
    lists: wordListsByLanguage('config'),
    logger: createLogger(config.logLevel),
  };
}

/** Parses --key=value and --flag arguments. */
function flags(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const arg of argv) {
    const m = /^--([a-z-]+)(?:=(.*))?$/.exec(arg);
    if (m) out[m[1]!] = m[2] ?? 'true';
  }
  return out;
}

function dateFlag(value: string | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  const ms = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00:00Z` : value);
  if (!Number.isFinite(ms)) throw new Error(`--${name} must be a date like 2026-11-01`);
  return Math.floor(ms / 1000);
}

/** Lets a running job finish its in-flight work on SIGTERM or SIGINT, then exit cleanly. */
function stopSignal(): () => boolean {
  let stop = false;
  const handler = () => {
    stop = true;
  };
  process.once('SIGTERM', handler);
  process.once('SIGINT', handler);
  return () => stop;
}

/** Live connectivity check. Prints only non-sensitive facts: no names, emails or message text. */
async function check(): Promise<number> {
  const config = loadConfig();
  const client = makeClient(config);
  const me = await client.me();
  const appId = me.app?.id_code ?? null;
  const since = Math.floor(Date.now() / 1000) - 365 * 24 * 3600;
  const page = await client.searchConversations({
    query: { field: 'created_at', operator: '>', value: since },
    pagination: { per_page: 1 },
    sort: { field: 'created_at', order: 'ascending' },
  });
  const report = {
    ok: true,
    app_id_code: appId,
    app_id_matches_env: appId === config.intercomAppId,
    app_region: me.app?.region ?? null,
    conversations_last_365d: page.total_count ?? null,
    calls: client.calls,
  };
  console.log(JSON.stringify(report, null, 2));
  return report.app_id_matches_env ? 0 : 1;
}

/** Scores the feed. Shared by `movers` and the nightly sync. */
async function moversCommand(opts: Record<string, string>): Promise<Record<string, unknown>> {
  const config = loadConfig(process.env, { requireSecrets: false });
  const { classifierConfirmed, runMoversJob, setClassifierConfirmed } = await import('./movers/job.js');
  const { claudeClassify, loadClassifierConfig } = await import('./movers/classify.js');
  const { loadParams } = await import('./movers/score.js');
  const { rebuildNgramWeekly, rebuildWeeklyTotals } = await import('./ingest/aggregate.js');
  const { syncAppsToDb } = await import('./ingest/apps.js');
  const db = openDb(dbPath(config.dataDir));
  try {
    const lists = wordListsByLanguage('config');
    const now = () => Math.floor(Date.now() / 1000);
    syncAppsToDb(db, loadAppsConfig('config/apps.json'));
    if (opts['confirm-classifier']) setClassifierConfirmed(db, opts['confirm-classifier'] !== 'false', now());
    if (opts['rebuild-boilerplate'] === 'true') {
      const { rebuildBoilerplate } = await import('./ingest/aggregate.js');
      const b = rebuildBoilerplate(db, config.boilerplateMinConvs, now(), config.boilerplateLongMinConvs, lists);
      console.error(JSON.stringify({ boilerplateFlagged: b.flagged, messagesChanged: b.messagesChanged }));
      opts.reclean = 'true';
    }
    if (opts.reclean === 'true') {
      const { recleanMessages } = await import('./ingest/aggregate.js');
      console.error(JSON.stringify(recleanMessages(db)));
    }
    if (opts['rebuild-ngrams'] === 'true' || opts.reclean === 'true') {
      rebuildWeeklyTotals(db);
      console.error(JSON.stringify(rebuildNgramWeekly(db, lists)));
    }
    const report = await runMoversJob(
      {
        db, lists, now, logger: createLogger(config.logLevel),
        params: loadParams('config/movers.json', { backgroundMaxShare: config.backgroundMaxShare }),
        classifier: config.anthropicApiKey ? { config: loadClassifierConfig(), classify: claudeClassify } : undefined,
      },
      { week: opts.week, classify: opts['no-classify'] === 'true' ? false : undefined },
    );
    return { ...report, classifierConfirmed: classifierConfirmed(db) };
  } finally {
    db.close();
  }
}

/**
 * Topics step: embeds new requests locally, places them into topics (or fits topics on the first
 * run), refreshes phrases, names topics, flags topics that are not merchant requests, and groups
 * topics into themes. --refit rebuilds topics, --refit-themes rebuilds themes.
 */
async function topicsCommand(opts: Record<string, string>): Promise<Record<string, unknown>> {
  const config = loadConfig(process.env, { requireSecrets: false });
  const { createLocalEmbedder } = await import('./topics/embed.js');
  const { assignAndDiscover, computeTopicPhrases, embedPending, fitTopics, topicCoverage } = await import('./topics/store.js');
  const { claudeNameTopics, nameTopics } = await import('./topics/name.js');
  const { applyTopicKinds, assignThemes, claudeNameThemes, claudeNoise, fitThemes, flagNoise, nameThemes } = await import('./topics/themes.js');
  const { loadClassifierConfig } = await import('./movers/classify.js');
  const { rebuildNgramWeekly, rebuildWeeklyTotals, reclassifyKinds } = await import('./ingest/aggregate.js');
  const { syncAppsToDb } = await import('./ingest/apps.js');
  const db = openDb(dbPath(config.dataDir));
  try {
    const apps = loadAppsConfig('config/apps.json');
    syncAppsToDb(db, apps);
    // --reflag starts the noise flags over: conversations moved out of the corpus come back first.
    if (opts.reflag === 'true') {
      db.prepare('UPDATE topics SET noise = NULL, noise_source = NULL').run();
      reclassifyKinds(db);
    }
    const logger = createLogger(config.logLevel);
    const lists = wordListsByLanguage('config');
    const now = Math.floor(Date.now() / 1000);
    const t0 = Date.now();
    const embedder = await createLocalEmbedder(config.dataDir);
    const stop = stopSignal();
    const embedded = await embedPending(db, embedder, { lists, shouldStop: stop, onProgress: (done, total) => { if (done % 2000 < 16) logger.info({ done, total }, 'embedding'); } });
    const tEmbed = Date.now();
    const have = (db.prepare('SELECT COUNT(*) AS n FROM topics').get() as { n: number }).n;
    const fit = opts.refit === 'true' || have === 0 ? fitTopics(db, embedder.model, now) : null;
    const placed = assignAndDiscover(db, embedder.model, now);
    const phrases = computeTopicPhrases(db, lists);
    const useApi = !!config.anthropicApiKey && opts['no-name'] !== 'true';
    const model = loadClassifierConfig().model;
    const appNames = new Map(apps.apps.map((x) => [x.key, x.name]));
    const naming = await nameTopics(db, appNames, {
      name: useApi ? claudeNameTopics : undefined,
      skipped: !config.anthropicApiKey ? 'ANTHROPIC_API_KEY is not set' : opts['no-name'] === 'true' ? 'turned off for this run' : null,
      model, rename: opts.rename === 'true', logger,
    }, now);
    const noise = await flagNoise(db, { classify: useApi ? claudeNoise : undefined, model, redo: opts['reflag'] === 'true', logger }, now);
    const moved = applyTopicKinds(db);
    if (opts.reflag === 'true') {
      rebuildWeeklyTotals(db);
      rebuildNgramWeekly(db, lists);
    } else if (moved.changed > 0) {
      rebuildWeeklyTotals(db, moved.weeks);
      rebuildNgramWeekly(db, lists, moved.weeks);
    }
    const haveThemes = (db.prepare('SELECT COUNT(*) AS n FROM themes').get() as { n: number }).n;
    const themeFit = opts['refit-themes'] === 'true' || fit || haveThemes === 0 ? fitThemes(db, now) : null;
    const themePlaced = assignThemes(db, now);
    const themeNaming = await nameThemes(db, appNames, { name: useApi ? claudeNameThemes : undefined, model, rename: opts.rename === 'true' || !!themeFit, logger }, now);
    return {
      insightMode: config.insightMode, model: embedder.model, embedded, fit, placed, phrases, naming, noise, movedOutOfCorpus: moved.changed,
      themes: { fit: themeFit, placed: themePlaced, naming: themeNaming, count: (db.prepare('SELECT COUNT(*) AS n FROM themes').get() as { n: number }).n },
      coverage: topicCoverage(db),
      seconds: { embed: Math.round((tEmbed - t0) / 1000), total: Math.round((Date.now() - t0) / 1000) }, rssMb: Math.round(process.memoryUsage().rss / 1048576),
    };
  } finally {
    db.close();
  }
}

/** Insight step: refresh help articles (needs the Intercom token), then detect, write and store. */
async function insightsCommand(opts: Record<string, string>): Promise<Record<string, unknown>> {
  const config = loadConfig(process.env, { requireSecrets: false });
  const { DEFAULT_MODEL } = await import('./topics/embed.js');
  const { loadInsightParams, shiftWeek } = await import('./insights/detect.js');
  const { runInsights, seedEvents } = await import('./insights/build.js');
  const { lastCompleteWeek } = await import('./query/engine.js');
  const db = openDb(dbPath(config.dataDir));
  try {
    const params = loadInsightParams();
    const now = Math.floor(Date.now() / 1000);
    const t0 = Date.now();
    const out: Record<string, unknown> = { eventsSeeded: seedEvents(db, now) };
    if (opts['no-articles'] !== 'true' && config.intercomToken) {
      const { createLocalEmbedder } = await import('./topics/embed.js');
      const { syncArticles } = await import('./insights/articles.js');
      try {
        out.articles = await syncArticles(db, makeClient(config), await createLocalEmbedder(config.dataDir), params, now);
      } catch (err) {
        // The feed still works without a fresh article list: the check uses what is stored.
        out.articles = { error: err instanceof Error ? err.name + ': ' + err.message.slice(0, 200) : 'unknown error' };
      }
    } else {
      out.articles = { skipped: opts['no-articles'] === 'true' ? 'turned off for this run' : 'INTERCOM_TOKEN is not set' };
    }
    const last = opts.week ?? lastCompleteWeek(now);
    const count = Math.max(1, Number(opts.weeks ?? 1) || 1);
    const weeks = Array.from({ length: count }, (_, i) => shiftWeek(last, -(count - 1 - i)));
    const { ArticleIndex } = await import('./insights/articles.js');
    const articles = new ArticleIndex(db, DEFAULT_MODEL, params);
    out.weeks = weeks.map((week) => runInsights({ db, week, params, model: DEFAULT_MODEL, now, articles }));
    // redacted_text mode: Claude writes the text for the newest week from redacted excerpts and
    // reads the closest help articles. Older weeks only with --write-all.
    if (config.insightMode === 'redacted_text' && config.anthropicApiKey && opts['no-write'] !== 'true') {
      const { claudeBrief, claudeWrite, enrichBriefs, enrichInsights } = await import('./insights/write.js');
      const { loadClassifierConfig } = await import('./movers/classify.js');
      const model = loadClassifierConfig().model;
      const logger = createLogger(config.logLevel);
      const written: Record<string, unknown> = {};
      for (const week of opts['write-all'] === 'true' ? weeks : weeks.slice(-1)) {
        const insights = await enrichInsights(db, week, { write: claudeWrite, model, logger }, now);
        written[week] = { ...insights, briefs: await enrichBriefs(db, week, { write: claudeBrief, model, logger }, now) };
      }
      out.written = written;
    } else {
      out.written = { skipped: config.insightMode !== 'redacted_text' ? 'INSIGHT_MODE is phrases_only' : !config.anthropicApiKey ? 'ANTHROPIC_API_KEY is not set' : 'turned off for this run' };
    }
    out.seconds = Math.round((Date.now() - t0) / 1000);
    out.rssMb = Math.round(process.memoryUsage().rss / 1048576);
    return out;
  } finally {
    db.close();
  }
}

/**
 * The steps after the sync and the phrase feed: topics (embed, place, name, flag, themes), then
 * insights (help articles, detectors, insights, brief). Each step is timed; a failed step is
 * recorded and the next one still runs on what is stored.
 */
async function pipelineCommand(opts: Record<string, string>): Promise<Record<string, unknown>> {
  const config = loadConfig(process.env, { requireSecrets: false });
  const steps: Record<string, unknown> = {};
  const started = Math.floor(Date.now() / 1000);
  let failed = false;
  for (const [step, run] of [['topics', topicsCommand], ['insights', insightsCommand]] as const) {
    const t0 = Date.now();
    try {
      const out = await run(opts);
      steps[step] = { ok: true, seconds: Math.round((Date.now() - t0) / 1000), rssMb: Math.round(process.memoryUsage().rss / 1048576), ...(step === 'insights' ? { weeks: out.weeks, articles: out.articles, written: out.written } : { embedded: out.embedded, placed: out.placed, movedOutOfCorpus: out.movedOutOfCorpus }) };
    } catch (err) {
      failed = true;
      steps[step] = { ok: false, seconds: Math.round((Date.now() - t0) / 1000), error: err instanceof Error ? (err.name + ': ' + err.message).slice(0, 300) : 'unknown error' };
    }
  }
  // Recorded as a run so the web app drops its cache and the status page shows durations.
  const db = openDb(dbPath(config.dataDir));
  try {
    db.prepare('INSERT INTO sync_runs (kind, started_at, finished_at, status, stats_json) VALUES (?, ?, ?, ?, ?)').run('insights', started, Math.floor(Date.now() / 1000), failed ? 'partial' : 'ok', JSON.stringify({ steps, seconds: Math.floor(Date.now() / 1000) - started }));
  } finally {
    db.close();
  }
  // A failed step does not fail the job (the next night retries), so it gets its own alert.
  if (failed) {
    try {
      await notifyCommand({ failure: 'true', unit: 'ngram-sync.service (topics or insights step)' });
    } catch {
      /* the failure is already recorded in sync_runs */
    }
  }
  return { steps };
}

/** Sends the Monday brief (--brief), a failure alert (--failure --unit=name) or a test mail (--test). */
async function notifyCommand(opts: Record<string, string>): Promise<Record<string, unknown>> {
  const config = loadConfig(process.env, { requireSecrets: false });
  const { briefMail, failureMail, mailConfig, sendMail } = await import('./notify.js');
  const { lastCompleteWeek } = await import('./query/engine.js');
  const mail = mailConfig();
  if (!mail) return { sent: false, reason: 'MAIL_TO is not set' };
  const db = openDb(dbPath(config.dataDir));
  try {
    const week = opts.week ?? lastCompleteWeek(Math.floor(Date.now() / 1000));
    const message = opts.failure === 'true' ? failureMail(db, opts.unit ?? 'ngram-sync.service', mail)
      : opts.test === 'true' ? { subject: 'ngram: test message', text: 'Mail from the ngram server works.', html: '<p>Mail from the ngram server works.</p>' }
        : briefMail(db, week, mail);
    if (!message) return { sent: false, reason: `no brief stored for ${week}` };
    if (opts['dry-run'] === 'true') return { sent: false, subject: message.subject, text: message.text };
    return { sent: true, subject: message.subject, response: await sendMail(mail, message) };
  } finally {
    db.close();
  }
}

/** Scores the last N complete weeks, oldest first, and prints the top insights of each as Markdown or CSV. */
async function backtestCommand(opts: Record<string, string>): Promise<string> {
  const config = loadConfig(process.env, { requireSecrets: false });
  const count = Math.max(1, Number(opts.weeks ?? 8) || 8);
  await insightsCommand({ ...opts, weeks: String(count), 'no-articles': 'true', 'write-all': 'true' });
  const { loadInsightParams, shiftWeek } = await import('./insights/detect.js');
  const { lastCompleteWeek } = await import('./query/engine.js');
  const p = loadInsightParams();
  const db = openDb(dbPath(config.dataDir));
  try {
    const last = opts.week ?? lastCompleteWeek(Math.floor(Date.now() / 1000));
    const names = new Map((db.prepare('SELECT key, name FROM apps').all() as Array<{ key: string; name: string }>).map((a) => [a.key, a.name]));
    const top = Number(opts.top ?? 5) || 5;
    const lines: string[] = [];
    const csv: string[] = ['week,rank,key,app,kind,shops,confidence,title,real'];
    for (let i = count - 1; i >= 0; i--) {
      const week = shiftWeek(last, -i);
      const rows = db.prepare("SELECT app_key, key, kind, impact, shops, confidence, action, continuing, title, data_json FROM insights WHERE week = ? AND status = 'shown' AND shops >= ? ORDER BY impact DESC").all(week, p.floorApp) as Array<{ app_key: string; key: string; kind: string; impact: number; shops: number; confidence: string; action: string; continuing: number; title: string; data_json: string }>;
      const total = (db.prepare("SELECT COUNT(*) AS n FROM conversations WHERE deleted = 0 AND excluded IS NULL AND merchant_msg_count > 0 AND kind = 'merchant_request' AND week = ?").get(week) as { n: number }).n;
      lines.push('## Week of ' + week, '', total + ' merchant requests. ' + rows.length + ' insights shown, ' + rows.filter((r) => r.shops >= p.floorAll).length + ' of them with ' + p.floorAll + ' or more shops. Top ' + Math.min(top, rows.length) + ':', '');
      rows.slice(0, top).forEach((r, j) => {
        const d = JSON.parse(r.data_json) as { tag: string; what: string; gap: { text: string }; action: { text: string } };
        lines.push((j + 1) + '. **' + d.tag + ': ' + r.title + '** (' + (names.get(r.app_key) ?? r.app_key) + ', ' + r.shops + ' shops, ' + r.confidence + ' confidence' + (r.continuing ? ', continuing' : '') + ')', '   ' + d.what, ...(d.gap.text ? ['   ' + d.gap.text] : []), '   Suggested: ' + d.action.text, '');
        csv.push([week, j + 1, r.key, r.app_key, r.kind, r.shops, r.confidence, '"' + r.title.replace(/"/g, '""') + '"', ''].join(','));
      });
      if (rows.length === 0) lines.push('Nothing passed the thresholds.', '');
    }
    return opts.format === 'csv' ? csv.join('\n') : lines.join('\n');
  } finally {
    db.close();
  }
}

async function main(argv: string[]): Promise<number> {
  const name = argv[0];
  const opts = flags(argv.slice(1));
  if (name === 'check') return check();

  if (name === 'sync:backfill') {
    const { runBackfill } = await import('./sync/backfill.js');
    const deps = syncDeps(loadConfig());
    const report = await runBackfill(deps, {
      since: dateFlag(opts.since, 'since'),
      until: dateFlag(opts.until, 'until'),
      restart: opts.restart === 'true',
      shouldStop: stopSignal(),
    });
    console.log(JSON.stringify(report, null, 2));
    deps.db.close();
    const failed = (report.failedConversations as unknown[]).length;
    return report.interrupted ? 3 : failed > 0 ? 1 : 0;
  }

  if (name === 'sync:incremental') {
    const { runIncremental } = await import('./sync/incremental.js');
    const deps = syncDeps(loadConfig());
    const report = await runIncremental(deps, { shouldStop: stopSignal() });
    console.log(JSON.stringify(report, null, 2));
    deps.db.close();
    // The nightly timer passes --then-movers: the feed is scored even when a few conversations failed.
    if (opts['then-movers'] === 'true' && !report.interrupted) {
      try {
        console.log(JSON.stringify(await moversCommand(opts), null, 2));
      } catch (err) {
        console.error(`phrase feed failed: ${err instanceof Error ? err.message.slice(0, 200) : 'unknown error'}`);
        try {
          await notifyCommand({ failure: 'true', unit: 'ngram-sync.service (phrase feed step)' });
        } catch {
          /* recorded in sync_runs by the feed job itself */
        }
      }
      console.log(JSON.stringify(await pipelineCommand(opts), null, 2));
    }
    return report.interrupted ? 3 : (report.failedConversations as unknown[]).length > 0 ? 1 : 0;
  }

  if (name === 'remap') {
    const { remap } = await import('./sync/incremental.js');
    const deps = syncDeps(loadConfig(process.env, { requireSecrets: false }));
    console.log(JSON.stringify(remap(deps), null, 2));
    deps.db.close();
    return 0;
  }

  if (name === 'movers') {
    console.log(JSON.stringify(await moversCommand(opts), null, 2));
    return 0;
  }

  if (name === 'backup') {
    const config = loadConfig(process.env, { requireSecrets: false });
    const { runBackup } = await import('./backup.js');
    const db = openDb(dbPath(config.dataDir));
    try {
      const keep = Number(process.env.BACKUP_KEEP_DAYS ?? 14);
      console.log(JSON.stringify(runBackup(db, process.env.BACKUP_DIR ?? '/var/backups/ngram-intercom', Number.isFinite(keep) && keep > 0 ? keep : 14), null, 2));
    } finally {
      db.close();
    }
    return 0;
  }

  if (name === 'sync:refetch') {
    // Fetches stored conversations again (all email by default) so they pass through the current
    // ingest pipeline. Resumable: a stopped run continues with what is still pending.
    const { processQueue, rebuildDerived, serializableStats, startRun, finishRun } = await import('./sync/runner.js');
    const { reclassifyKinds } = await import('./ingest/aggregate.js');
    const deps = syncDeps(loadConfig());
    // --since=YYYY-MM-DD refetches everything from that day on (used to backfill replies and timings).
    if (opts.since !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(opts.since)) throw new Error('--since must be a date like 2026-09-01');
    const where = opts.since ? `day >= '${opts.since}'` : opts.all === 'true' ? '1 = 1' : "(source_type = 'email' OR channel = 'email')";
    if (opts.resume !== 'true') {
      const info = deps.db.prepare(`UPDATE fetch_queue SET status = 'pending', attempts = 0, last_error = NULL WHERE conversation_id IN (SELECT id FROM conversations WHERE deleted = 0 AND ${where})`).run();
      console.error(JSON.stringify({ requeued: info.changes }));
    }
    const runId = startRun(deps.db, 'refetch');
    const stats = await processQueue(deps, { shouldStop: stopSignal() });
    const kinds = stats.stopped ? null : reclassifyKinds(deps.db);
    const derived = stats.stopped ? null : rebuildDerived(deps, undefined, { boilerplate: true });
    const kindsAfter = stats.stopped ? null : reclassifyKinds(deps.db);
    const report = { ...serializableStats(stats), kinds, kindsAfter, derived, apiCalls: deps.client.calls };
    finishRun(deps.db, runId, stats.stopped || stats.failed ? 'partial' : 'ok', report);
    console.log(JSON.stringify(report, null, 2));
    deps.db.close();
    return stats.stopped ? 3 : stats.failed ? 1 : 0;
  }

  if (name === 'embed:bench') {
    // Measures the local embedding model on real requests: speed, memory, and how well
    // similarity separates same-topic from unrelated text. Prints numbers only.
    const config = loadConfig(process.env, { requireSecrets: false });
    const { createLocalEmbedder, requestText, cosine } = await import('./topics/embed.js');
    const db = openDb(dbPath(config.dataDir));
    const n = Number(opts.n ?? 400);
    const t0 = Date.now();
    const embedder = await createLocalEmbedder(config.dataDir, opts.model);
    const loadMs = Date.now() - t0;
    const ids = (db.prepare("SELECT id FROM conversations WHERE deleted = 0 AND excluded IS NULL AND kind = 'merchant_request' AND merchant_msg_count > 0 ORDER BY random() LIMIT ?").all(n) as Array<{ id: string }>).map((r) => r.id);
    const msgs = db.prepare('SELECT text FROM messages WHERE conversation_id = ? ORDER BY seq LIMIT 3');
    const texts = ids.map((id) => requestText((msgs.all(id) as Array<{ text: string }>).map((m) => m.text)));
    const batch = Number(opts.batch ?? 16);
    const vectors: Float32Array[] = [];
    const t1 = Date.now();
    for (let i = 0; i < texts.length; i += batch) vectors.push(...(await embedder.embed(texts.slice(i, i + batch))));
    const seconds = (Date.now() - t1) / 1000;
    // Similarity spread between random pairs, to calibrate thresholds.
    const sims: number[] = [];
    for (let i = 0; i + 1 < vectors.length; i += 2) sims.push(cosine(vectors[i]!, vectors[i + 1]!));
    sims.sort((a, b) => a - b);
    const q = (p: number) => Number(sims[Math.floor(p * (sims.length - 1))]!.toFixed(3));
    const probe = await embedder.embed([
      'I was charged twice this month, please refund the second payment',
      'There is a double charge on my account, I need my money back',
      'Mir wurde der Betrag doppelt abgebucht, bitte erstatten Sie eine Zahlung',
      'The size chart does not show on my product page',
      'How do I add a custom field to the ticket checkout form',
    ]);
    const total = (db.prepare("SELECT COUNT(*) AS n FROM conversations WHERE deleted = 0 AND excluded IS NULL AND kind = 'merchant_request' AND merchant_msg_count > 0").get() as { n: number }).n;
    console.log(JSON.stringify({
      model: embedder.model, dims: vectors[0]?.length ?? 0, loadSeconds: Number((loadMs / 1000).toFixed(1)), embedded: texts.length,
      avgChars: Math.round(texts.reduce((a, t) => a + t.length, 0) / Math.max(1, texts.length)),
      seconds: Number(seconds.toFixed(1)), perSecond: Number((texts.length / seconds).toFixed(1)),
      estimateAllMinutes: Number((total / (texts.length / seconds) / 60).toFixed(1)), conversationsToEmbed: total,
      rssMb: Math.round(process.memoryUsage().rss / 1048576),
      randomPairSimilarity: { p05: q(0.05), p50: q(0.5), p95: q(0.95), max: q(1) },
      probes: {
        englishParaphrase: Number(cosine(probe[0]!, probe[1]!).toFixed(3)),
        englishVsGermanSameMeaning: Number(cosine(probe[0]!, probe[2]!).toFixed(3)),
        unrelatedA: Number(cosine(probe[0]!, probe[3]!).toFixed(3)),
        unrelatedB: Number(cosine(probe[0]!, probe[4]!).toFixed(3)),
        unrelatedC: Number(cosine(probe[3]!, probe[4]!).toFixed(3)),
      },
    }, null, 2));
    db.close();
    return 0;
  }

  if (name === 'topics') {
    console.log(JSON.stringify(await topicsCommand(opts), null, 2));
    return 0;
  }

  if (name === 'watch') {
    // Hourly: a light sync, place new requests into topics, mail any spike.
    const { runIncremental } = await import('./sync/incremental.js');
    const deps = syncDeps(loadConfig());
    const sync = await runIncremental(deps, { shouldStop: stopSignal() });
    deps.db.close();
    const topics = await topicsCommand({ ...opts, 'no-name': 'true' });
    const config = loadConfig(process.env, { requireSecrets: false });
    const { findSpikes, markSent, spikeMail, unsentSpikes } = await import('./watch.js');
    const { mailConfig, sendMail } = await import('./notify.js');
    const db = openDb(dbPath(config.dataDir));
    try {
      const now = Math.floor(Date.now() / 1000);
      const spikes = findSpikes(db, now);
      const mail = mailConfig();
      const fresh = opts['dry-run'] === 'true' || !mail ? [] : unsentSpikes(db, spikes, now);
      if (fresh.length > 0 && mail) {
        await sendMail(mail, spikeMail(fresh, mail));
        markSent(db, fresh, now);
      }
      console.log(JSON.stringify({ changed: (sync as { changed?: number }).changed ?? null, embedded: topics.embedded, spikes: spikes.map((s) => ({ key: s.key, n: s.n, usual: s.usual, shops: s.shops })), mailed: fresh.length }));
    } finally {
      db.close();
    }
    return 0;
  }

  if (name === 'notify') {
    console.log(JSON.stringify(await notifyCommand(opts)));
    return 0;
  }

  if (name === 'pipeline') {
    console.log(JSON.stringify(await pipelineCommand(opts), null, 2));
    return 0;
  }

  if (name === 'backtest') {
    console.log(await backtestCommand(opts));
    return 0;
  }

  if (name === 'insights') {
    console.log(JSON.stringify(await insightsCommand(opts), null, 2));
    return 0;
  }

  if (name === 'reclassify') {
    const config = loadConfig(process.env, { requireSecrets: false });
    const { reclassifyKinds } = await import('./ingest/aggregate.js');
    const db = openDb(dbPath(config.dataDir));
    console.log(JSON.stringify(reclassifyKinds(db)));
    db.close();
    return 0;
  }

  if (name === 'verify') {
    const { verifyAutoReplies, verifyLocal, verifySpotCheck } = await import('./verify.js');
    const live = opts.live === 'true' || opts['auto-replies'] !== undefined;
    const deps = syncDeps(loadConfig(process.env, { requireSecrets: live }));
    const out: Record<string, unknown> = { local: verifyLocal(deps.db) };
    if (opts.live === 'true') out.spotCheck = await verifySpotCheck(deps, Number(opts.sample ?? 20));
    if (opts['auto-replies'] !== undefined) out.autoReplies = await verifyAutoReplies(deps, Number(opts['auto-replies'] === 'true' ? 150 : opts['auto-replies']));
    console.log(JSON.stringify(out, null, 2));
    deps.db.close();
    return 0;
  }

  if (!name || !(name in planned)) {
    console.error('Usage: tsx src/cli.ts <command> [--flags]\n');
    console.error(`  ${'check'.padEnd(18)} live Intercom connectivity check`);
    console.error(`  ${'sync:backfill'.padEnd(18)} backfill with checkpoints (--since=YYYY-MM-DD --until=YYYY-MM-DD --restart)`);
    console.error(`  ${'sync:incremental'.padEnd(18)} nightly incremental sync (--then-movers)`);
    console.error(`  ${'remap'.padEnd(18)} reapply config/apps.json to stored conversations`);
    console.error(`  ${'movers'.padEnd(18)} score the feed (--week=YYYY-MM-DD --no-classify --confirm-classifier --rebuild-ngrams)`);
    console.error(`  ${'backup'.padEnd(18)} VACUUM INTO a dated, verified backup (BACKUP_DIR, BACKUP_KEEP_DAYS)`);
    console.error(`  ${'verify'.padEnd(18)} acceptance checks on real data (--live --sample=20 --auto-replies=150)`);
    console.error(`  ${'topics'.padEnd(18)} embed requests locally, group them into topics and themes, name them (--refit --refit-themes --no-name --rename --reflag)`);
    console.error(`  ${'watch'.padEnd(18)} hourly: light sync, place new requests, email any spike (--dry-run)`);
    console.error(`  ${'notify'.padEnd(18)} email the weekly brief (--brief --week=YYYY-MM-DD), a failure alert (--failure --unit=name) or a test (--test); --dry-run prints it`);
    console.error(`  ${'pipeline'.padEnd(18)} the nightly steps after the sync: topics, then insights, each timed`);
    console.error(`  ${'backtest'.padEnd(18)} score the last N complete weeks and print their top insights (--weeks=8 --top=5 --format=csv)`);
    console.error(`  ${'insights'.padEnd(18)} refresh help articles, detect what changed, write insights and the brief (--week=YYYY-MM-DD --weeks=8 --no-articles)`);
    for (const [key, c] of Object.entries(planned)) console.error(`  ${key.padEnd(18)} ${c.summary}`);
    return 2;
  }
  console.error(`${name}: not implemented yet (arrives in Phase ${planned[name]!.phase})`);
  return 1;
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    // Error messages from this codebase never contain tokens or message bodies.
    console.error(err instanceof Error ? `${err.name}: ${err.message}` : 'unknown error');
    process.exitCode = 1;
  },
);
