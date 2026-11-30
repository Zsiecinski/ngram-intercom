import type { FastifyRequest } from 'fastify';
import { ALL } from '../ingest/aggregate.js';
import { resolveLists } from '../ingest/ngrams.js';
import { activeApps } from '../movers/job.js';
import { computeMovers, displayData, feedLanguages, type ListName, phraseStates, type RowData, stateFor, storeMovers } from '../movers/run.js';
import { loadParams } from '../movers/score.js';
import { lastCompleteWeek } from '../query/engine.js';
import { gramToQuery } from '../query/parser.js';
import { HttpError, type RouteModule } from './app.js';

const LISTS: ListName[] = ['rising', 'new', 'falling'];
const WEEK_RE = /^\d{4}-\d{2}-\d{2}$/;
const LANG_RE = /^[a-z]{2,3}$/;

interface StoredRow {
  list: string;
  rank: number;
  gram: string;
  n: number;
  score: number;
  z: number;
  lift: number;
  cur_count: number;
  cur_shops: number;
  reason: string | null;
  target: string | null;
  data_json: string | null;
}

/** Feed endpoints: the stored lists, the hidden list, and pin / mute / restore. */
export const moversRoutes: RouteModule = (app, ctx) => {
  const { db } = ctx;
  const params = () => loadParams('config/movers.json', ctx.deps.backgroundMaxShare ? { backgroundMaxShare: ctx.deps.backgroundMaxShare } : {});

  function scope(q: Record<string, string | undefined>): { app: string; week: string; lang: string } {
    const appKey = q.app && q.app !== 'all' && q.app !== '' ? q.app : ALL;
    if (appKey !== ALL && !ctx.appKeys().includes(appKey)) throw new HttpError(400, `Unknown app "${appKey}"`);
    const latest = lastCompleteWeek(ctx.now());
    const week = q.week && q.week !== '' ? q.week : latest;
    if (!WEEK_RE.test(week) || new Date(`${week}T00:00:00Z`).getUTCDay() !== 1) throw new HttpError(400, 'week must be a Monday like 2026-11-23');
    if (week > latest) throw new HttpError(400, `week must not be after the last complete week (${latest})`);
    // The feed is English by default. Every other language has its own feed.
    const lang = q.lang && q.lang !== '' ? q.lang : 'en';
    if (!LANG_RE.test(lang)) throw new HttpError(400, 'lang must be a language code like en or de');
    return { app: appKey, week, lang };
  }

  /** Computes and stores a week that the nightly job has not covered (older weeks from the picker). */
  function ensure(appKey: string, week: string, lang: string): void {
    const key = `movers:${week}:${appKey}:${lang}`;
    if (db.prepare('SELECT 1 FROM movers WHERE week = ? AND app_key = ? AND lang = ? LIMIT 1').get(week, appKey, lang)) return;
    if (db.prepare('SELECT 1 FROM sync_state WHERE key = ?').get(key)) return;
    storeMovers(db, computeMovers(db, week, appKey, lang, resolveLists(ctx.deps.lists, lang), params()), params(), ctx.now());
    db.prepare('INSERT INTO sync_state (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET updated_at = excluded.updated_at').run(key, 'true', ctx.now());
  }

  function present(row: { gram: string; data: RowData | null; score: number; z: number; lift: number; rank: number; reason?: string | null; target?: string | null }, appKey: string, states: ReturnType<typeof phraseStates>) {
    const state = stateFor(states, row.gram, appKey);
    return {
      gram: row.gram,
      query: gramToQuery(row.gram),
      rank: row.rank,
      label: state.label,
      status: state.status,
      score: Number(row.score.toFixed(3)),
      z: Number(row.z.toFixed(2)),
      lift: Number(row.lift.toFixed(2)),
      reason: row.reason ?? null,
      target: row.target ?? null,
      ...(row.data ?? {}),
    };
  }

  app.get('/api/movers', async (req: FastifyRequest<{ Querystring: Record<string, string | undefined> }>) => {
    const q = req.query;
    const { app: appKey, week, lang } = scope(q);
    ensure(appKey, week, lang);
    const states = phraseStates(db);
    const wanted = q.list && q.list !== '' ? q.list : null;
    if (wanted && ![...LISTS, 'watchlist'].includes(wanted)) throw new HttpError(400, 'list must be rising, new, falling or watchlist');
    const label = q.label && q.label !== '' ? q.label : null;
    const p = params();

    const stored = db.prepare("SELECT * FROM movers WHERE week = ? AND app_key = ? AND lang = ? AND list != 'hidden' ORDER BY list, rank").all(week, appKey, lang) as StoredRow[];
    const lists: Record<string, ReturnType<typeof present>[]> = { watchlist: [], rising: [], new: [], falling: [] };
    for (const r of stored) {
      const row = present({ gram: r.gram, data: r.data_json ? (JSON.parse(r.data_json) as RowData) : null, score: r.score, z: r.z, lift: r.lift, rank: r.rank }, appKey, states);
      if (row.status === 'muted') continue; // muting takes effect at once, before the next nightly run
      if (row.status !== 'pinned' && row.label === 'filler') continue;
      lists[r.list]!.push(row);
    }
    // Watchlist: every pinned phrase for this tab, whatever its score.
    const pinned = (db.prepare("SELECT gram, app_key FROM phrase_state WHERE status = 'pinned' AND app_key IN (?, ?) ORDER BY updated_at DESC").all(ALL, appKey) as Array<{ gram: string }>).map((r) => r.gram);
    for (const gram of [...new Set(pinned)]) {
      const data = ctx.cached(`watch|${week}|${appKey}|${lang}|${gram}`, () => displayData(db, gram, appKey, lang, week, p)).value;
      lists.watchlist!.push(present({ gram, data, score: 0, z: 0, lift: 0, rank: lists.watchlist!.length + 1 }, appKey, states));
    }
    const labels = [...new Set(Object.values(lists).flat().map((r) => r.label).filter((l): l is string => !!l))].sort();
    for (const key of Object.keys(lists)) {
      if (label) lists[key] = lists[key]!.filter((r) => r.label === label);
      if (wanted && key !== wanted) delete lists[key];
    }
    const total = db.prepare('SELECT conversations AS n FROM weekly_totals WHERE week = ? AND app_key = ? AND segment = ? AND lang = ?').get(week, appKey, ALL, lang) as { n: number } | undefined;
    const allLangs = db.prepare('SELECT conversations AS n FROM weekly_totals WHERE week = ? AND app_key = ? AND segment = ? AND lang = ?').get(week, appKey, ALL, ALL) as { n: number } | undefined;
    const history = db
      .prepare(`SELECT COALESCE(SUM(conversations), 0) AS n FROM weekly_totals WHERE app_key = ? AND segment = ? AND lang = ? AND week < ? AND week >= date(?, '-${p.historyWeeks * 7} days')`)
      .get(appKey, ALL, lang, week, week) as { n: number };
    return {
      week,
      weekEnd: new Date(Date.parse(`${week}T00:00:00Z`) + 6 * 86400_000).toISOString().slice(0, 10),
      app: appKey === ALL ? 'all' : appKey,
      lang,
      langs: feedLanguages(db, week, p),
      conversations: total?.n ?? 0,
      conversationsAllLanguages: allLangs?.n ?? 0,
      /** False when this language has too little history in this app for a change to mean anything. */
      enoughHistory: history.n >= p.langMinHistory,
      history: history.n,
      lastCompleteWeek: lastCompleteWeek(ctx.now()),
      apps: activeApps(db),
      labels,
      hiddenCount: (db.prepare("SELECT COUNT(*) AS n FROM movers WHERE week = ? AND app_key = ? AND lang = ? AND list = 'hidden'").get(week, appKey, lang) as { n: number }).n,
      lists,
    };
  });

  app.get('/api/movers/hidden', async (req: FastifyRequest<{ Querystring: Record<string, string | undefined> }>) => {
    const { app: appKey, week, lang } = scope(req.query);
    ensure(appKey, week, lang);
    const states = phraseStates(db);
    const rows = (db.prepare("SELECT * FROM movers WHERE week = ? AND app_key = ? AND lang = ? AND list = 'hidden' ORDER BY cur_count DESC, score DESC").all(week, appKey, lang) as StoredRow[]).map((r) => ({
      ...present({ gram: r.gram, data: null, score: r.score, z: r.z, lift: r.lift, rank: 0, reason: r.reason, target: r.target }, appKey, states),
      n: r.cur_count,
      shops: r.cur_shops,
    }));
    // Phrases muted by hand or labelled as filler are listed too, so they can be restored.
    const listed = new Set(rows.map((r) => r.gram));
    const extra = (db.prepare("SELECT gram, status, label FROM phrase_state WHERE app_key IN (?, ?) AND (status = 'muted' OR label = 'filler') AND allow = 0").all(ALL, appKey) as Array<{ gram: string; status: string; label: string | null }>)
      .filter((r) => !listed.has(r.gram))
      .map((r) => ({ gram: r.gram, query: gramToQuery(r.gram), rank: 0, label: r.label, status: r.status, score: 0, z: 0, lift: 0, reason: r.status === 'muted' ? 'muted' : 'filler label', target: null, n: null, shops: null }));
    return { week, app: appKey === ALL ? 'all' : appKey, lang, hidden: [...rows, ...extra] };
  });

  function phraseBody(req: FastifyRequest<{ Params: { gram: string }; Body: unknown }>): { gram: string; app: string; week: string | null } {
    const gram = decodeURIComponent(req.params.gram).trim().toLowerCase().replace(/\s+/g, ' ');
    if (!gram || gram.length > 120 || !/^[\p{L}\p{N} ]+$/u.test(gram)) throw new HttpError(400, 'A phrase is 1 to 120 letters, digits and spaces');
    const body = (req.body ?? {}) as { app?: string; week?: string };
    const appKey = body.app && body.app !== 'all' ? body.app : ALL;
    if (appKey !== ALL && !ctx.appKeys().includes(appKey)) throw new HttpError(400, `Unknown app "${appKey}"`);
    if (body.week && !WEEK_RE.test(body.week)) throw new HttpError(400, 'week must look like 2026-11-23');
    return { gram, app: appKey, week: body.week ?? null };
  }

  const setStatus = db.prepare(
    `INSERT INTO phrase_state (gram, app_key, status, allow, hidden_reason, updated_at) VALUES (@gram, @app, @status, @allow, @reason, @now)
     ON CONFLICT (gram, app_key) DO UPDATE SET status = excluded.status, allow = excluded.allow, hidden_reason = excluded.hidden_reason, updated_at = excluded.updated_at`,
  );

  app.post('/api/phrases/:gram/pin', async (req: FastifyRequest<{ Params: { gram: string }; Body: unknown }>) => {
    const { gram, app: appKey } = phraseBody(req);
    setStatus.run({ gram, app: appKey, status: 'pinned', allow: 1, reason: null, now: ctx.now() });
    ctx.clearCache();
    return { gram, app: appKey === ALL ? 'all' : appKey, status: 'pinned' };
  });

  app.post('/api/phrases/:gram/mute', async (req: FastifyRequest<{ Params: { gram: string }; Body: unknown }>) => {
    const { gram, app: appKey } = phraseBody(req);
    setStatus.run({ gram, app: appKey, status: 'muted', allow: 0, reason: 'muted', now: ctx.now() });
    ctx.clearCache();
    return { gram, app: appKey === ALL ? 'all' : appKey, status: 'muted' };
  });

  /** Undo for pin, mute and automatic hiding. A restored phrase skips the noise filters from now on. */
  app.post('/api/phrases/:gram/restore', async (req: FastifyRequest<{ Params: { gram: string }; Body: unknown }>) => {
    const { gram, app: appKey, week } = phraseBody(req);
    const previous = stateFor(phraseStates(db), gram, appKey);
    const wasPinned = previous.status === 'pinned';
    db.transaction(() => {
      // Clear the state on this tab and on the all-apps row, so one click really restores it.
      for (const key of new Set([appKey, ALL])) {
        setStatus.run({ gram, app: key, status: 'none', allow: wasPinned ? 0 : 1, reason: null, now: ctx.now() });
      }
      if (previous.label === 'filler') db.prepare("UPDATE phrase_state SET label = NULL, label_source = 'restored' WHERE gram = ?").run(gram);
      // Move stored hidden rows back into the list they were kept out of, with their numbers.
      const hiddenRows = db.prepare("SELECT week, app_key, lang, target FROM movers WHERE gram = ? AND list = 'hidden' AND target IS NOT NULL AND (? IS NULL OR week = ?)").all(gram, week, week) as Array<{ week: string; app_key: string; lang: string; target: string }>;
      const p = params();
      for (const h of hiddenRows) {
        if (appKey !== ALL && h.app_key !== appKey) continue;
        const data = displayData(db, gram, h.app_key, h.lang, h.week, p);
        const rank = (db.prepare('SELECT COALESCE(MAX(rank), 0) + 1 AS r FROM movers WHERE week = ? AND app_key = ? AND lang = ? AND list = ?').get(h.week, h.app_key, h.lang, h.target) as { r: number }).r;
        db.prepare('UPDATE movers SET list = ?, rank = ?, reason = NULL, data_json = ? WHERE week = ? AND app_key = ? AND lang = ? AND gram = ?').run(h.target, rank, JSON.stringify(data), h.week, h.app_key, h.lang, gram);
      }
    })();
    ctx.clearCache();
    return { gram, app: appKey === ALL ? 'all' : appKey, status: 'none' };
  });
};
