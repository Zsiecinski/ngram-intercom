import type { Db } from '../db/schema.js';
import { ALL } from '../ingest/aggregate.js';
import { hasContentToken, type WordLists } from '../ingest/ngrams.js';
import { runSeries, type SeriesOptions } from '../query/engine.js';
import { gramToQuery, parseQuery } from '../query/parser.js';
import { collapseOverlaps, evenness, type MoversParams, scoreGram } from './score.js';

export type ListName = 'rising' | 'new' | 'falling';
export type HiddenReason = 'background' | 'content rule' | 'volatility' | 'single shop' | 'filler label' | 'muted' | 'overlap';

export interface RowData {
  /** Conversations with the phrase this week, and all conversations in scope: the chart's numbers. */
  n: number;
  N: number;
  share: number | null;
  /** Pooled share over the trailing weeks. */
  baseShare: number | null;
  /** Share this week minus the baseline, in share points. */
  change: number | null;
  shops: number;
  /** Weekly share for the trailing weeks plus this week, oldest first. */
  spark: Array<number | null>;
  /** Weekly conversation counts for the same weeks. */
  counts: number[];
  finEscalation: { rate: number | null; escalated: number; finConversations: number; baselineRate: number | null };
  csat: { average: number | null; rated: number; baselineAverage: number | null };
}

export interface MoverRow {
  gram: string;
  n: number;
  list: ListName | 'hidden';
  rank: number;
  score: number;
  z: number;
  lift: number;
  curCount: number;
  curShops: number;
  reason: string | null;
  target: ListName | null;
  data: RowData | null;
}

function addDays(day: string, days: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function trailingWeeks(week: string, count: number): string[] {
  return Array.from({ length: count }, (_, i) => addDays(week, -7 * (count - i)));
}

/** The numbers shown on a feed row, computed by the same engine as the chart so they always agree. */
export function displayData(db: Db, gram: string, app: string, week: string, p: MoversParams): RowData {
  const scope = app === ALL ? [] : [app];
  const base: SeriesOptions = {
    from: addDays(week, -7 * p.historyWeeks), to: addDays(week, 6), bucket: 'week', countBy: 'conversations',
    apps: scope, segments: [], languages: [], stem: false, metric: 'share', smooth: 0, splitByApp: false,
  };
  const query = parseQuery(gramToQuery(gram), { apps: new Set(), groups: new Map() });
  const trend = runSeries(db, query, base).series[0]!;
  const now = runSeries(db, query, { ...base, from: week }).series[0]!;
  const shops = runSeries(db, query, { ...base, from: week, countBy: 'shops' }).series[0]!;
  const last = trend.points[trend.points.length - 1]!;
  const prior = trend.points.slice(0, -1);
  const priorN = prior.reduce((a, x) => a + x.n, 0);
  const priorTotal = prior.reduce((a, x) => a + x.N, 0);
  const share = last.N > 0 ? last.n / last.N : null;
  const baseShare = priorTotal > 0 ? priorN / priorTotal : null;
  return {
    n: last.n,
    N: last.N,
    share,
    baseShare,
    change: share !== null && baseShare !== null ? share - baseShare : null,
    shops: shops.points[shops.points.length - 1]!.n,
    spark: trend.points.map((x) => x.raw),
    counts: trend.points.map((x) => x.n),
    finEscalation: now.stats.finEscalation,
    csat: { average: now.stats.csat.average, rated: now.stats.csat.rated, baselineAverage: now.stats.csat.baselineAverage },
  };
}

interface PhraseState {
  status: string;
  label: string | null;
  allow: number;
}

export function phraseStates(db: Db): Map<string, PhraseState> {
  const map = new Map<string, PhraseState>();
  for (const r of db.prepare('SELECT gram, app_key, status, label, allow FROM phrase_state').all() as Array<{ gram: string; app_key: string; status: string; label: string | null; allow: number }>) {
    map.set(`${r.app_key}|${r.gram}`, r);
  }
  return map;
}

/** State for a gram in an app tab: the app specific row wins over the all-apps row. */
export function stateFor(states: Map<string, PhraseState>, gram: string, app: string): PhraseState {
  const own = states.get(`${app}|${gram}`);
  const all = states.get(`${ALL}|${gram}`);
  return {
    status: own && own.status !== 'none' ? own.status : (all?.status ?? own?.status ?? 'none'),
    label: all?.label ?? own?.label ?? null,
    allow: Math.max(own?.allow ?? 0, all?.allow ?? 0),
  };
}

interface Portfolio {
  /** gram -> conversations over the trailing weeks, all apps. */
  sums: Map<string, number>;
  volume: number;
  /** For apps with enough volume: gram -> share per app. */
  appShares: Map<string, number[]>;
  bigApps: number;
}

function loadPortfolio(db: Db, weeks: string[], p: MoversParams): Portfolio {
  const marks = weeks.map(() => '?').join(', ');
  const sums = new Map<string, number>();
  for (const r of db.prepare(`SELECT gram, SUM(conv_count) AS c FROM ngram_weekly WHERE app_key = ? AND week IN (${marks}) GROUP BY gram`).all(ALL, ...weeks) as Array<{ gram: string; c: number }>) {
    sums.set(r.gram, r.c);
  }
  const totals = db.prepare(`SELECT app_key, SUM(conversations) AS n FROM weekly_totals WHERE segment = ? AND week IN (${marks}) GROUP BY app_key`).all(ALL, ...weeks) as Array<{ app_key: string; n: number }>;
  const volume = totals.find((t) => t.app_key === ALL)?.n ?? 0;
  const big = totals.filter((t) => t.app_key !== ALL && t.app_key !== 'unknown' && t.n >= p.evenMinAppVolume);
  const perApp = new Map<string, Map<string, number>>();
  if (big.length >= p.evenMinApps) {
    const appMarks = big.map(() => '?').join(', ');
    for (const r of db.prepare(`SELECT app_key, gram, SUM(conv_count) AS c FROM ngram_weekly WHERE app_key IN (${appMarks}) AND week IN (${marks}) GROUP BY app_key, gram`).all(...big.map((b) => b.app_key), ...weeks) as Array<{ app_key: string; gram: string; c: number }>) {
      let m = perApp.get(r.gram);
      if (!m) perApp.set(r.gram, (m = new Map()));
      m.set(r.app_key, r.c);
    }
  }
  const appShares = new Map<string, number[]>();
  for (const [gram, m] of perApp) appShares.set(gram, big.map((b) => (m.get(b.app_key) ?? 0) / b.n));
  return { sums, volume, appShares, bigApps: big.length };
}

function isBackground(gram: string, portfolio: Portfolio, p: MoversParams): boolean {
  if (portfolio.volume <= 0) return false;
  const share = (portfolio.sums.get(gram) ?? 0) / portfolio.volume;
  if (share > p.backgroundMaxShare) return true;
  if (portfolio.bigApps >= p.evenMinApps && share >= p.evenMinShare) {
    const shares = portfolio.appShares.get(gram);
    if (shares && shares.every((s) => s > 0) && evenness(shares) < p.evenCv) return true;
  }
  return false;
}

interface Candidate {
  data?: RowData;
  gram: string;
  n: number;
  cur: number;
  shops: number;
  score: number;
  z: number;
  lift: number;
  target: ListName;
}

export interface ComputeResult {
  week: string;
  app: string;
  lists: Record<ListName, MoverRow[]>;
  hidden: MoverRow[];
  candidates: string[];
}

/** Scores every gram for one app tab and one week. Reads only; `storeMovers` writes. */
export function computeMovers(db: Db, week: string, app: string, lists: WordLists, p: MoversParams, portfolio?: Portfolio): ComputeResult {
  const weeks = trailingWeeks(week, p.historyWeeks);
  const marks = weeks.map(() => '?').join(', ');
  const folio = portfolio ?? loadPortfolio(db, weeks, p);
  const states = phraseStates(db);

  const totalRows = db.prepare(`SELECT week, conversations AS n FROM weekly_totals WHERE app_key = ? AND segment = ? AND week IN (${marks}, ?)`).all(app, ALL, ...weeks, week) as Array<{ week: string; n: number }>;
  const totals = new Map(totalRows.map((r) => [r.week, r.n]));
  const curTotal = totals.get(week) ?? 0;
  const historyTotals = weeks.map((w) => totals.get(w) ?? 0);

  const history = new Map<string, number[]>();
  const index = new Map(weeks.map((w, i) => [w, i]));
  for (const r of db.prepare(`SELECT gram, week, conv_count AS c FROM ngram_weekly WHERE app_key = ? AND week IN (${marks})`).all(app, ...weeks) as Array<{ gram: string; week: string; c: number }>) {
    let h = history.get(r.gram);
    if (!h) history.set(r.gram, (h = new Array<number>(weeks.length).fill(0)));
    h[index.get(r.week)!] = r.c;
  }
  const current = new Map<string, { n: number; cur: number; shops: number }>();
  for (const r of db.prepare('SELECT gram, n, conv_count AS cur, shop_count AS shops FROM ngram_weekly WHERE app_key = ? AND week = ?').all(app, week) as Array<{ gram: string; n: number; cur: number; shops: number }>) {
    current.set(r.gram, r);
  }

  const accepted: Candidate[] = [];
  const hidden: MoverRow[] = [];
  const hide = (c: Candidate, reason: HiddenReason) => {
    hidden.push({ gram: c.gram, n: c.n, list: 'hidden', rank: 0, score: c.score, z: c.z, lift: c.lift, curCount: c.cur, curShops: c.shops, reason, target: c.target, data: null });
  };
  const zeros = new Array<number>(weeks.length).fill(0);

  /** Applies the noise filters in a fixed order. Returns true when the candidate survives. */
  const passes = (c: Candidate, volatile: boolean): boolean => {
    const state = stateFor(states, c.gram, app);
    if (state.status === 'muted') {
      hide(c, 'muted');
      return false;
    }
    if (state.status === 'pinned' || state.allow) return true;
    if (!hasContentToken(c.gram, lists)) return hide(c, 'content rule'), false;
    if (isBackground(c.gram, folio, p)) return hide(c, 'background'), false;
    if (c.shops < p.minShops || c.shops < p.minShopRatio * c.cur) return hide(c, 'single shop'), false;
    if (volatile) return hide(c, 'volatility'), false;
    if (state.label === 'filler') return hide(c, 'filler label'), false;
    return true;
  };

  const unseen: Candidate[] = [];
  // Rising and New start from grams present this week.
  for (const [gram, cur] of current) {
    if (cur.cur < p.minConvs) continue;
    const h = history.get(gram);
    const s = scoreGram({ cur: cur.cur, curTotal, history: h ?? zeros, historyTotals }, p);
    if (!h) {
      // Never reached the storage floor (3 a week) in the prior weeks. It is either new or was
      // only ever a trickle: the full text index decides below.
      const c: Candidate = { gram, n: cur.n, cur: cur.cur, shops: cur.shops, score: cur.shops * Math.log(1 + cur.cur), z: s.z, lift: s.lift, target: 'new' };
      if (passes(c, false)) unseen.push(c);
      continue;
    }
    if (s.lift < p.liftMin) continue;
    const c: Candidate = { gram, n: cur.n, cur: cur.cur, shops: cur.shops, score: s.risingScore, z: s.z, lift: s.lift, target: 'rising' };
    if (passes(c, s.z < p.zMin || s.pValue > p.pMax)) accepted.push(c);
  }

  // Exact history for grams with no stored history, largest first, bounded to keep the job quick.
  unseen.sort((a, b) => b.cur - a.cur || b.shops - a.shops);
  for (const c of unseen.slice(0, p.listSize * 4)) {
    const data = displayData(db, c.gram, app, week, p);
    c.data = data;
    const prior = data.counts.slice(0, -1);
    if (prior.reduce((a, b) => a + b, 0) <= p.newMaxPrior) {
      accepted.push(c);
      continue;
    }
    const s = scoreGram({ cur: c.cur, curTotal, history: prior, historyTotals }, p);
    if (s.lift < p.liftMin) continue;
    const rising: Candidate = { ...c, score: s.risingScore, z: s.z, lift: s.lift, target: 'rising' };
    if ((s.z < p.zMin || s.pValue > p.pMax) && stateFor(states, c.gram, app).allow === 0) hide(rising, 'volatility');
    else accepted.push(rising);
  }

  // Falling starts from grams with real history, whether or not they still appear this week.
  for (const [gram, h] of history) {
    const cur = current.get(gram);
    const s = scoreGram({ cur: cur?.cur ?? 0, curTotal, history: h, historyTotals }, p);
    if (s.historySum < p.fallMinHistory || s.historyWeeksPresent < p.fallMinWeeks) continue;
    if (s.lift > p.fallLiftMax || curTotal === 0) continue;
    const state = stateFor(states, gram, app);
    const c: Candidate = { gram, n: gram.split(' ').length, cur: cur?.cur ?? 0, shops: cur?.shops ?? 0, score: s.fallingScore, z: s.zDown, lift: s.lift, target: 'falling' };
    if (state.status === 'muted') {
      hide(c, 'muted');
      continue;
    }
    if (!state.allow && state.status !== 'pinned') {
      if (!hasContentToken(gram, lists)) continue; // not worth listing as hidden: it never ranked
      if (isBackground(gram, folio, p)) continue;
      if (s.zDown > -p.zMin) continue;
      if (state.label === 'filler') continue;
    }
    accepted.push(c);
  }

  const out: Record<ListName, MoverRow[]> = { rising: [], new: [], falling: [] };
  for (const list of ['rising', 'new', 'falling'] as const) {
    const pool = accepted.filter((c) => c.target === list).sort((a, b) => b.score - a.score || b.cur - a.cur);
    const collapsed = collapseOverlaps(pool, lists.stopwords, p.overlapRatio);
    for (const d of collapsed.dropped) {
      hidden.push({ gram: d.item.gram, n: d.item.n, list: 'hidden', rank: 0, score: d.item.score, z: d.item.z, lift: d.item.lift, curCount: d.item.cur, curShops: d.item.shops, reason: `overlap: ${d.into}`, target: list, data: null });
    }
    out[list] = collapsed.kept.slice(0, p.listSize).map((c, i) => ({
      gram: c.gram, n: c.n, list, rank: i + 1, score: c.score, z: c.z, lift: c.lift, curCount: c.cur, curShops: c.shops, reason: null, target: list, data: c.data ?? null,
    }));
  }
  hidden.sort((a, b) => b.curCount - a.curCount || b.score - a.score);
  const candidates = [...accepted].sort((a, b) => b.score - a.score).map((c) => c.gram);
  return { week, app, lists: out, hidden: hidden.slice(0, p.hiddenSize), candidates };
}

export function storeMovers(db: Db, result: ComputeResult, p: MoversParams, now: number): void {
  const insert = db.prepare(
    `INSERT OR IGNORE INTO movers (week, app_key, list, rank, gram, n, score, z, lift, cur_count, cur_shops, reason, target, data_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const rows = [...result.lists.rising, ...result.lists.new, ...result.lists.falling];
  for (const row of rows) if (!row.data) row.data = displayData(db, row.gram, result.app, result.week, p);
  db.transaction(() => {
    db.prepare('DELETE FROM movers WHERE week = ? AND app_key = ?').run(result.week, result.app);
    for (const row of [...rows, ...result.hidden]) {
      insert.run(result.week, result.app, row.list, row.rank, row.gram, row.n, row.score, row.z, row.lift, row.curCount, row.curShops, row.reason, row.target, row.data ? JSON.stringify(row.data) : null);
    }
    // Keep the reason on the phrase itself so it can be reviewed and restored later.
    const mark = db.prepare(
      `INSERT INTO phrase_state (gram, app_key, status, hidden_reason, updated_at) VALUES (?, ?, 'none', ?, ?)
       ON CONFLICT (gram, app_key) DO UPDATE SET hidden_reason = excluded.hidden_reason, updated_at = excluded.updated_at
       WHERE phrase_state.allow = 0`,
    );
    for (const row of result.hidden) mark.run(row.gram, result.app, row.reason, now);
  })();
}

export interface RunOptions {
  week: string;
  apps: string[];
  now: number;
}

/** Computes and stores the feed for the All tab and every app tab. Returns the grams worth labelling. */
export function runMovers(db: Db, lists: WordLists, p: MoversParams, opts: RunOptions): { week: string; rows: Record<string, { rising: number; new: number; falling: number; hidden: number }>; candidates: string[] } {
  const portfolio = loadPortfolio(db, trailingWeeks(opts.week, p.historyWeeks), p);
  const rows: Record<string, { rising: number; new: number; falling: number; hidden: number }> = {};
  const seen = new Set<string>();
  const candidates: string[] = [];
  for (const app of [ALL, ...opts.apps]) {
    const result = computeMovers(db, opts.week, app, lists, p, portfolio);
    storeMovers(db, result, p, opts.now);
    rows[app] = { rising: result.lists.rising.length, new: result.lists.new.length, falling: result.lists.falling.length, hidden: result.hidden.length };
    for (const gram of result.candidates) {
      if (!seen.has(gram)) {
        seen.add(gram);
        candidates.push(gram);
      }
    }
  }
  return { week: opts.week, rows, candidates: candidates.slice(0, p.classifyTop) };
}
