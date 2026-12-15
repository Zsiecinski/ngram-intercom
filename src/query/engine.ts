import { type Db, restoreMarkers } from '../db/schema.js';
import { CORPUS, CORPUS_ANY } from '../ingest/aggregate.js';
import { dayOf, weekOf } from '../ingest/pipeline.js';
import type { ParsedQuery, Series, TermExpr } from './parser.js';

export type Bucket = 'day' | 'week' | 'month';
export type CountBy = 'conversations' | 'shops';
export type Metric = 'share' | 'count';

export interface Filters {
  /** YYYY-MM-DD, inclusive. */
  from: string;
  to: string;
  bucket: Bucket;
  countBy: CountBy;
  apps: string[];
  segments: string[];
  languages: string[];
  /** Use the stemmed index (word forms). */
  stem: boolean;
  /** Also count bulk email and notifications. Off by default. */
  includeOther?: boolean;
}

export interface SeriesOptions extends Filters {
  metric: Metric;
  /** Centered moving average: k buckets on each side. 0 turns it off. */
  smooth: number;
  splitByApp: boolean;
}

export interface Point {
  /** Numerator: matching conversations (or shops). For a ratio, matches of the first term. */
  n: number;
  /** Denominator: all conversations (or shops) in the bucket. For a ratio, matches of the second term. */
  N: number;
  /** The plotted value after smoothing: share, count or ratio. Null when undefined (0 of 0). */
  value: number | null;
  /** The same value before smoothing. */
  raw: number | null;
}

export interface OutcomeStats {
  conversations: number;
  finEscalation: { rate: number | null; escalated: number; finConversations: number; baselineRate: number | null };
  csat: { average: number | null; rated: number; baselineAverage: number | null; baselineRated: number };
}

export interface SeriesResult {
  key: string;
  label: string;
  kind: 'terms' | 'ratio';
  app: string | null;
  terms: string[];
  points: Point[];
  total: { n: number; N: number };
  stats: OutcomeStats;
}

export interface SeriesResponse {
  buckets: string[];
  bucket: Bucket;
  metric: Metric;
  countBy: CountBy;
  series: SeriesResult[];
}

// ---- buckets --------------------------------------------------------------

const BUCKET_SQL: Record<Bucket, string> = { day: 'c.day', week: 'c.week', month: 'substr(c.day, 1, 7)' };

function addDays(day: string, days: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function bucketOf(day: string, bucket: Bucket): string {
  if (bucket === 'day') return day;
  if (bucket === 'month') return day.slice(0, 7);
  return weekOf(Math.floor(Date.parse(`${day}T00:00:00Z`) / 1000));
}

/** Every bucket key between from and to, so missing buckets can be zero filled. */
export function listBuckets(from: string, to: string, bucket: Bucket): string[] {
  const out: string[] = [];
  if (from > to) return out;
  if (bucket === 'month') {
    let [y, m] = [Number(from.slice(0, 4)), Number(from.slice(5, 7))];
    const end = to.slice(0, 7);
    for (let guard = 0; guard < 600; guard++) {
      const key = `${y}-${String(m).padStart(2, '0')}`;
      if (key > end) break;
      out.push(key);
      m += 1;
      if (m > 12) {
        m = 1;
        y += 1;
      }
    }
    return out;
  }
  const step = bucket === 'week' ? 7 : 1;
  let cur = bucketOf(from, bucket);
  const end = bucketOf(to, bucket);
  for (let guard = 0; guard < 5000 && cur <= end; guard++) {
    out.push(cur);
    cur = addDays(cur, step);
  }
  return out;
}

export function today(nowSeconds = Math.floor(Date.now() / 1000)): string {
  return dayOf(nowSeconds);
}

/** Monday of the last week that has fully ended. */
export function lastCompleteWeek(nowSeconds = Math.floor(Date.now() / 1000)): string {
  return addDays(weekOf(nowSeconds), -7);
}

// ---- SQL building ---------------------------------------------------------

interface Where {
  sql: string;
  params: unknown[];
}

function inList(column: string, values: string[]): Where {
  return { sql: ` AND ${column} IN (${values.map(() => '?').join(', ')})`, params: values };
}

/** The conversation filter shared by numerators, denominators, stats and match lists. */
function baseWhere(f: Filters, app: string | null): Where {
  const key = BUCKET_SQL[f.bucket];
  let sql = `${(f.includeOther ? CORPUS_ANY : CORPUS).replace(/\b(deleted|excluded|merchant_msg_count|week|kind)\b/g, 'c.$1')} AND ${key} >= ? AND ${key} <= ?`;
  const params: unknown[] = [bucketOf(f.from, f.bucket), bucketOf(f.to, f.bucket)];
  const add = (w: Where) => {
    sql += w.sql;
    params.push(...w.params);
  };
  if (app) add({ sql: ' AND c.app_key = ?', params: [app] });
  else if (f.apps.length) add(inList('c.app_key', f.apps));
  if (f.segments.length) add(inList('c.segment', f.segments));
  if (f.languages.length) add(inList('c.language', f.languages));
  return { sql, params };
}

/**
 * One subquery per entry of expr.all, so with "&" a conversation counts when every side matches
 * somewhere in it, even in different messages.
 */
function matchWhere(expr: TermExpr, stem: boolean): Where {
  const table = stem ? 'messages_fts_stem' : 'messages_fts';
  return {
    sql: expr.all.map(() => ` AND c.id IN (SELECT m.conversation_id FROM ${table} f JOIN messages m ON m.rid = f.rowid WHERE ${table} MATCH ?)`).join(''),
    params: [...expr.all],
  };
}

const unit = (countBy: CountBy) => (countBy === 'shops' ? 'COUNT(DISTINCT c.shop_key)' : 'COUNT(*)');

type Counts = Map<string, number>;

function countByBucket(db: Db, f: Filters, app: string | null, expr: TermExpr | null): Counts {
  const base = baseWhere(f, app);
  const match = expr ? matchWhere(expr, f.stem) : { sql: '', params: [] };
  const rows = db
    .prepare(`SELECT ${BUCKET_SQL[f.bucket]} AS b, ${unit(f.countBy)} AS n FROM conversations c WHERE ${base.sql}${match.sql} GROUP BY b`)
    .all(...base.params, ...match.params) as Array<{ b: string; n: number }>;
  return new Map(rows.map((r) => [r.b, r.n]));
}

/** Apps with at least one match, found in one query, so a split chart skips the rest. */
function appsWithMatches(db: Db, f: Filters, expr: TermExpr): Set<string> {
  const base = baseWhere(f, null);
  const match = matchWhere(expr, f.stem);
  const rows = db.prepare(`SELECT c.app_key AS a FROM conversations c WHERE ${base.sql}${match.sql} GROUP BY c.app_key`).all(...base.params, ...match.params) as Array<{ a: string }>;
  return new Set(rows.map((r) => r.a));
}

function countTotal(db: Db, f: Filters, app: string | null, expr: TermExpr | null): number {
  const base = baseWhere(f, app);
  const match = expr ? matchWhere(expr, f.stem) : { sql: '', params: [] };
  return (db.prepare(`SELECT ${unit(f.countBy)} AS n FROM conversations c WHERE ${base.sql}${match.sql}`).get(...base.params, ...match.params) as { n: number }).n;
}

interface OutcomeRow {
  conversations: number;
  fin: number;
  escalated: number;
  rated: number;
  rating_sum: number | null;
}

function outcomes(db: Db, f: Filters, app: string | null, expr: TermExpr | null): OutcomeRow {
  const base = baseWhere(f, app);
  const match = expr ? matchWhere(expr, f.stem) : { sql: '', params: [] };
  return db
    .prepare(
      `SELECT COUNT(*) AS conversations,
              SUM(c.ai_agent_participated) AS fin,
              SUM(CASE WHEN c.segment = 'fin_escalated' THEN 1 ELSE 0 END) AS escalated,
              SUM(CASE WHEN c.rating IS NOT NULL THEN 1 ELSE 0 END) AS rated,
              SUM(c.rating) AS rating_sum
       FROM conversations c WHERE ${base.sql}${match.sql}`,
    )
    .get(...base.params, ...match.params) as OutcomeRow;
}

function outcomeStats(db: Db, f: Filters, app: string | null, expr: TermExpr, baselineCache: Map<string, OutcomeRow>): OutcomeStats {
  const mine = outcomes(db, f, app, expr);
  const cacheKey = app ?? '';
  let baseline = baselineCache.get(cacheKey);
  if (!baseline) baselineCache.set(cacheKey, (baseline = outcomes(db, f, app, null)));
  const rate = (r: OutcomeRow) => (r.fin ? (r.escalated ?? 0) / r.fin : null);
  const avg = (r: OutcomeRow) => (r.rated ? (r.rating_sum ?? 0) / r.rated : null);
  return {
    conversations: mine.conversations,
    finEscalation: { rate: rate(mine), escalated: mine.escalated ?? 0, finConversations: mine.fin ?? 0, baselineRate: rate(baseline) },
    csat: { average: avg(mine), rated: mine.rated ?? 0, baselineAverage: avg(baseline), baselineRated: baseline.rated ?? 0 },
  };
}

// ---- smoothing ------------------------------------------------------------

/**
 * Centered moving average with k buckets on each side. For shares and ratios the window is pooled
 * (sum of numerators over sum of denominators), so a thin bucket cannot dominate its neighbours.
 * For counts it is the plain mean.
 */
export function smooth(points: Array<{ n: number; N: number }>, k: number, mode: 'pooled' | 'mean'): Array<number | null> {
  return points.map((_, i) => {
    const lo = Math.max(0, i - k);
    const hi = Math.min(points.length - 1, i + k);
    let n = 0;
    let N = 0;
    for (let j = lo; j <= hi; j++) {
      n += points[j]!.n;
      N += points[j]!.N;
    }
    if (mode === 'mean') return n / (hi - lo + 1);
    return N > 0 ? n / N : null;
  });
}

// ---- series ---------------------------------------------------------------

function buildSeries(db: Db, s: Series, app: string | null, opts: SeriesOptions, buckets: string[], denominators: Map<string, Counts>, baselines: Map<string, OutcomeRow>): SeriesResult {
  const first = s.kind === 'ratio' ? s.num : s.expr;
  const seriesApp = app ?? first.app;
  const numerators = countByBucket(db, opts, seriesApp, first);
  let denom: Counts;
  if (s.kind === 'ratio') {
    denom = countByBucket(db, opts, app ?? s.den.app, s.den);
  } else {
    const key = seriesApp ?? '';
    let cached = denominators.get(key);
    if (!cached) denominators.set(key, (cached = countByBucket(db, opts, seriesApp, null)));
    denom = cached;
  }
  const pairs = buckets.map((b) => ({ n: numerators.get(b) ?? 0, N: denom.get(b) ?? 0 }));
  const isCount = opts.metric === 'count' && s.kind !== 'ratio';
  const rawValues = pairs.map((p) => (isCount ? p.n : p.N > 0 ? p.n / p.N : null));
  const values = opts.smooth > 0 ? smooth(pairs, opts.smooth, isCount ? 'mean' : 'pooled') : rawValues;
  // Conversations add up across buckets, so the totals need no extra queries. Distinct shops do not.
  const sum = (c: Counts) => [...c.values()].reduce((a, b) => a + b, 0);
  const total = opts.countBy === 'conversations'
    ? { n: sum(numerators), N: sum(denom) }
    : {
        n: countTotal(db, opts, seriesApp, first),
        N: s.kind === 'ratio' ? countTotal(db, opts, app ?? s.den.app, s.den) : countTotal(db, opts, seriesApp, null),
      };
  const appLabel = app ? ` [${app}]` : '';
  return {
    key: `${s.label}${appLabel}`,
    label: `${s.label}${appLabel}`,
    kind: s.kind,
    app: seriesApp,
    terms: s.kind === 'ratio' ? [...s.num.terms, '/', ...s.den.terms] : s.expr.terms,
    points: pairs.map((p, i) => ({ n: p.n, N: p.N, value: values[i] ?? null, raw: rawValues[i] ?? null })),
    total,
    stats: outcomeStats(db, opts, seriesApp, first, baselines),
  };
}

export function runSeries(db: Db, query: ParsedQuery, opts: SeriesOptions, appKeys: string[] = []): SeriesResponse {
  const buckets = listBuckets(opts.from, opts.to, opts.bucket);
  const denominators = new Map<string, Counts>();
  const baselines = new Map<string, OutcomeRow>();
  const series: SeriesResult[] = [];
  for (const s of query.series) {
    const own = s.kind === 'ratio' ? s.num.app : s.expr.app;
    if (opts.splitByApp && !own) {
      const hit = opts.apps.length ? null : appsWithMatches(db, opts, s.kind === 'ratio' ? s.num : s.expr);
      const apps = opts.apps.length ? opts.apps : appKeys.filter((k) => hit!.has(k));
      for (const app of apps) {
        const result = buildSeries(db, s, app, opts, buckets, denominators, baselines);
        if (result.total.n > 0 || opts.apps.length) series.push(result);
      }
    } else {
      series.push(buildSeries(db, s, null, opts, buckets, denominators, baselines));
    }
  }
  return { buckets, bucket: opts.bucket, metric: opts.metric, countBy: opts.countBy, series };
}

// ---- matches --------------------------------------------------------------

export interface SnippetPart {
  text: string;
  hit: boolean;
}

export interface MatchRow {
  id: string;
  date: string;
  app: string;
  segment: string;
  shop: string | null;
  rating: number | null;
  snippet: SnippetPart[];
}

const HIT_OPEN = String.fromCharCode(1);
const HIT_CLOSE = String.fromCharCode(2);

function snippetParts(raw: string): SnippetPart[] {
  const parts: SnippetPart[] = [];
  for (const chunk of restoreMarkers(raw).split(HIT_OPEN)) {
    const [hit, rest] = chunk.includes(HIT_CLOSE) ? chunk.split(HIT_CLOSE) : [null, chunk];
    if (hit) parts.push({ text: hit, hit: true });
    if (rest) parts.push({ text: rest.replace(/\s+/g, ' '), hit: false });
  }
  return parts;
}

/**
 * The conversations counted for one point: same filter and same match as the series, restricted
 * to one bucket. Newest first.
 */
export function listMatches(
  db: Db,
  expr: TermExpr,
  f: Filters,
  app: string | null,
  bucketKey: string | null,
  page: number,
  perPage: number,
): { total: number; shops: number; rows: MatchRow[] } {
  const base = baseWhere(f, app ?? expr.app);
  const match = matchWhere(expr, f.stem);
  const inBucket: Where = bucketKey ? { sql: ` AND ${BUCKET_SQL[f.bucket]} = ?`, params: [bucketKey] } : { sql: '', params: [] };
  const where = `${base.sql}${inBucket.sql}${match.sql}`;
  const params = [...base.params, ...inBucket.params, ...match.params];
  const totals = db.prepare(`SELECT COUNT(*) AS total, COUNT(DISTINCT c.shop_key) AS shops FROM conversations c WHERE ${where}`).get(...params) as { total: number; shops: number };
  const rows = db
    .prepare(
      `SELECT c.id, c.day AS date, c.app_key AS app, c.segment, c.shop_id AS shop, c.rating
       FROM conversations c WHERE ${where} ORDER BY c.first_merchant_at DESC, c.id LIMIT ? OFFSET ?`,
    )
    .all(...params, perPage, Math.max(0, page - 1) * perPage) as Array<Omit<MatchRow, 'snippet'>>;
  const table = f.stem ? 'messages_fts_stem' : 'messages_fts';
  const snip = db.prepare(
    `SELECT snippet(${table}, 0, '${HIT_OPEN}', '${HIT_CLOSE}', '…', 28) AS s
     FROM ${table} f JOIN messages m ON m.rid = f.rowid
     WHERE ${table} MATCH ? AND m.conversation_id = ? ORDER BY m.seq LIMIT 1`,
  );
  return {
    total: totals.total,
    shops: totals.shops,
    rows: rows.map((r) => ({ ...r, snippet: snippetParts(((snip.get(expr.fts, r.id) as { s: string } | undefined)?.s ?? '')) })),
  };
}

// ---- CSV ------------------------------------------------------------------

function csvCell(value: unknown): string {
  const text = value === null || value === undefined ? '' : String(value);
  // Leading =, +, - or @ could be run as a formula by a spreadsheet.
  const safe = /^[=+\-@]/.test(text) ? `'${text}` : text;
  return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

export function toCsv(res: SeriesResponse): string {
  const lines = [['bucket', 'series', 'numerator', 'denominator', 'value', 'raw_value'].join(',')];
  for (const s of res.series) {
    s.points.forEach((p, i) => lines.push([res.buckets[i], s.label, p.n, p.N, p.value ?? '', p.raw ?? ''].map(csvCell).join(',')));
  }
  return `${lines.join('\n')}\n`;
}
