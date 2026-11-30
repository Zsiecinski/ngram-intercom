import { describe, expect, it } from 'vitest';
import { openDb } from '../src/db/schema.js';
import { syncAppsToDb } from '../src/ingest/apps.js';
import { processConversation, upsertConversation, weekOf } from '../src/ingest/pipeline.js';
import { type SeriesOptions, listBuckets, listMatches, runSeries, smooth, toCsv } from '../src/query/engine.js';
import { type ParseContext, parseQuery, QueryError, splitTopLevel } from '../src/query/parser.js';
import { buildApp } from '../src/server/app.js';
import { admin, appsConfig, conv, ctx, fin, lists, part } from './fixtures.js';

const pc: ParseContext = {
  apps: new Set(['kiwi', 'evey', 'preorder', 'unknown']),
  groups: new Map([['billing', ['charged twice', 'double charge', 'billed twice']], ['empty', []]]),
};
const p = (q: string) => parseQuery(q, pc);

describe('query parser', () => {
  it('splits series on commas and merges phrases with +', () => {
    const q = p('charged twice + double charge + billed twice, refund');
    expect(q.series).toHaveLength(2);
    expect(q.series[0]).toMatchObject({ kind: 'terms', label: 'charged twice + double charge + billed twice' });
    expect((q.series[0] as { expr: { fts: string } }).expr.fts).toBe('"charged twice" OR "double charge" OR "billed twice"');
    expect((q.series[1] as { expr: { fts: string } }).expr.fts).toBe('"refund"');
  });
  it('expands saved term groups', () => {
    const q = p('#billing + invoice');
    expect((q.series[0] as { expr: { fts: string; terms: string[] } }).expr.fts).toBe('"charged twice" OR "double charge" OR "billed twice" OR "invoice"');
    expect(() => p('#nope')).toThrow(/Unknown term group "#nope".*#billing/);
    expect(() => p('#empty')).toThrow(/empty/);
  });
  it('supports prefix, quotes and NEAR', () => {
    expect((p('refund*').series[0] as { expr: { fts: string } }).expr.fts).toBe('"refund" *');
    expect((p('"size chart"*').series[0] as { expr: { fts: string } }).expr.fts).toBe('"size chart" *');
    expect((p('NEAR(refund "charged twice", 8)').series[0] as { expr: { fts: string } }).expr.fts).toBe('NEAR("refund" "charged twice", 8)');
    expect((p('NEAR(a b) + c, d').series).length).toBe(2);
    expect(() => p('NEAR(refund)')).toThrow(/at least two/);
    expect(() => p('NEAR(a b, x)')).toThrow(/distance/);
  });
  it('parses ratios and per-series app restriction', () => {
    const q = p('refund / cancel, size chart:kiwi, "error: timeout"');
    expect(q.series[0]).toMatchObject({ kind: 'ratio' });
    expect((q.series[1] as { expr: { app: string; fts: string } }).expr).toMatchObject({ app: 'kiwi', fts: '"size chart"' });
    expect((q.series[2] as { expr: { app: null; fts: string } }).expr).toMatchObject({ app: null, fts: '"error timeout"' });
    expect((p('and/or').series[0] as { kind: string }).kind).toBe('terms');
    expect(() => p('a / b / c')).toThrow(/only one/);
    expect(() => p('size chart:nope')).toThrow(/Unknown app "nope".*kiwi/);
  });
  it('makes user input safe for FTS5', () => {
    const fts = (q: string) => (p(q).series[0] as { expr: { fts: string } }).expr.fts;
    expect(() => p('can\'t "); DROP TABLE x; --')).toThrow(/Unbalanced quotes/);
    expect(fts("can't; DROP TABLE x; --")).toBe('"can t drop table x"');
    expect(fts("don't AND OR NOT")).toBe('"don t and or not"');
    expect(fts('col:umn^2 {x}')).toBe('"col umn 2 x"');
    expect(fts('ÉVÉNEMENT')).toBe('"événement"');
  });
  it('rejects invalid syntax with a helpful message', () => {
    expect(() => p('')).toThrow(QueryError);
    expect(() => p('a,,b')).toThrow(/Empty series in series 2/);
    expect(() => p('a + + b')).toThrow(/Empty term next to a "\+"/);
    expect(() => p('"unclosed')).toThrow(/Unbalanced quotes/);
    expect(() => p('NEAR(a b')).toThrow(/Unbalanced parentheses/);
    expect(() => p('a) b')).toThrow(/Unbalanced parentheses/);
    expect(() => p('(a b)')).toThrow(/only allowed in NEAR/);
    expect(() => p('***')).toThrow(/at least one letter or digit/);
    expect(() => p(Array.from({ length: 13 }, (_, i) => `t${i}`).join(','))).toThrow(/Too many series/);
  });
  it('normalizes equivalent queries to the same cache key', () => {
    expect(p('Charged   Twice,  refund').normalized).toBe(p('"charged twice" , REFUND').normalized);
    expect(splitTopLevel('a,"b,c",NEAR(d e, 3)', (s, i) => (s[i] === ',' ? 1 : 0))).toEqual(['a', '"b,c"', 'NEAR(d e, 3)']);
  });
});

// ---- synthetic database with known answers ----------------------------------

const W1 = Date.UTC(2026, 9, 5, 12) / 1000; // Monday 2026-10-05
const W2 = W1 + 7 * 86400;
const W3 = W2 + 7 * 86400;

function seed() {
  const db = openDb(':memory:');
  syncAppsToDb(db, appsConfig);
  let n = 0;
  const add = (at: number, body: string, o: Parameters<typeof conv>[0] = {}) => {
    n += 1;
    upsertConversation(db, processConversation(conv({ id: `q${n}`, at, sourceBody: body, contactId: `ct${n}`, externalId: `shop${n}.myshopify.com`, ...o }), null, ctx()));
  };
  const evey = { brand: 'Evey Events & Tickets', url: null };
  const escalated = { aiParticipated: true, aiAgent: { resolution_state: 'escalated', source_type: 'workflow' }, parts: [part('comment', fin(), 'x')] };
  const resolved = { aiParticipated: true, aiAgent: { resolution_state: 'confirmed_resolution', source_type: 'workflow' }, parts: [part('comment', fin(), 'x')] };
  // Week 1: 10 conversations. 3 mention a billing phrase (one mentions two phrasings), 2 mention refund.
  add(W1, 'I was charged twice', { ...escalated, rating: { rating: 1 } });
  add(W1, 'there is a double charge and I was billed twice as well', { externalId: 'shop1.myshopify.com', ...resolved, rating: { rating: 3 } });
  add(W1, 'billed twice, please refund', evey);
  add(W1, 'refund my order', evey);
  for (let i = 0; i < 6; i++) add(W1, `question ${i} about the size chart popup`, i < 2 ? { ...resolved, rating: { rating: 5 } } : {});
  // Week 2: 5 conversations. 1 billing.
  add(W2, 'charged twice again', { parts: [part('comment', admin(), 'sorry')] });
  for (let i = 0; i < 4; i++) add(W2, 'how do I import sizes', evey);
  // Week 3: 4 conversations, none match.
  for (let i = 0; i < 4; i++) add(W3, 'the widget charges my battery', {});
  // Never counted: excluded, no merchant text, deleted.
  add(W1, 'GDPR charged twice', { tags: ['gdpr_evey'], brand: 'Staytuned' });
  add(W1, 'outbound charged twice', { sourceAuthor: admin() });
  return db;
}

const opts = (o: Partial<SeriesOptions> = {}): SeriesOptions => ({
  from: '2026-10-05', to: '2026-10-25', bucket: 'week', countBy: 'conversations', apps: [], segments: [], languages: [], stem: false, metric: 'share', smooth: 0, splitByApp: false, ...o,
});
const run = (db: ReturnType<typeof seed>, q: string, o: Partial<SeriesOptions> = {}) => runSeries(db, p(q), opts(o), ['kiwi', 'evey', 'preorder']);

describe('aggregation on a synthetic database', () => {
  const db = seed();
  it('lists and zero fills buckets', () => {
    expect(listBuckets('2026-10-07', '2026-10-25', 'week')).toEqual(['2026-10-05', '2026-10-12', '2026-10-19']);
    expect(listBuckets('2026-10-30', '2026-11-02', 'day')).toEqual(['2026-10-30', '2026-10-31', '2026-11-01', '2026-11-02']);
    expect(listBuckets('2026-11-15', '2027-02-01', 'month')).toEqual(['2026-11', '2026-12', '2027-01', '2027-02']);
    expect(weekOf(W1)).toBe('2026-10-05');
  });
  it('share = distinct matching conversations over all conversations in the bucket', () => {
    const r = run(db, 'charged twice + double charge + billed twice, refund');
    expect(r.buckets).toEqual(['2026-10-05', '2026-10-12', '2026-10-19']);
    // grouped terms count a conversation once even when it matches several phrasings
    expect(r.series[0]!.points.map((x) => [x.n, x.N])).toEqual([[3, 10], [1, 5], [0, 4]]);
    expect(r.series[0]!.points.map((x) => x.value)).toEqual([0.3, 0.2, 0]);
    expect(r.series[1]!.points.map((x) => [x.n, x.N])).toEqual([[2, 10], [0, 5], [0, 4]]);
    expect(r.series[0]!.total).toEqual({ n: 4, N: 19 });
  });
  it('raw counts, and counting by distinct shops for numerator and denominator', () => {
    expect(run(db, '#billing', { metric: 'count' }).series[0]!.points.map((x) => x.value)).toEqual([3, 1, 0]);
    const shops = run(db, '#billing', { countBy: 'shops' }).series[0]!;
    // week 1: conversations q1 and q2 share one shop, so 3 conversations are 2 shops, out of 9 shops
    expect(shops.points.map((x) => [x.n, x.N])).toEqual([[2, 9], [1, 5], [0, 4]]);
    expect(shops.points[0]!.value).toBeCloseTo(2 / 9);
  });
  it('ratio of two series', () => {
    const r = run(db, 'billed twice / refund').series[0]!;
    expect(r.kind).toBe('ratio');
    expect(r.points.map((x) => [x.n, x.N, x.value])).toEqual([[2, 2, 1], [0, 0, null], [0, 0, null]]);
  });
  it('filters and splits by app, segment and series app', () => {
    expect(run(db, '#billing', { apps: ['evey'] }).series[0]!.points.map((x) => [x.n, x.N])).toEqual([[1, 2], [0, 4], [0, 0]]);
    expect(run(db, '#billing:evey').series[0]!.points.map((x) => [x.n, x.N])).toEqual([[1, 2], [0, 4], [0, 0]]);
    const split = run(db, '#billing', { splitByApp: true });
    expect(split.series.map((s) => s.label)).toEqual(['#billing [kiwi]', '#billing [evey]']);
    expect(split.series[0]!.points.map((x) => [x.n, x.N])).toEqual([[2, 8], [1, 1], [0, 4]]);
    expect(run(db, '#billing', { segments: ['fin_escalated'] }).series[0]!.points.map((x) => [x.n, x.N])).toEqual([[1, 1], [0, 0], [0, 0]]);
    expect(run(db, '#billing', { segments: ['human_only'] }).series[0]!.points[1]).toMatchObject({ n: 1, N: 1 });
  });
  it('day and month buckets', () => {
    const month = run(db, 'refund', { bucket: 'month', from: '2026-09-15', to: '2026-10-31' });
    expect(month.buckets).toEqual(['2026-09', '2026-10']);
    expect(month.series[0]!.points.map((x) => [x.n, x.N])).toEqual([[0, 0], [2, 19]]);
    const day = run(db, 'refund', { bucket: 'day', from: '2026-10-04', to: '2026-10-06' });
    expect(day.series[0]!.points.map((x) => [x.n, x.N])).toEqual([[0, 0], [2, 10], [0, 0]]);
  });
  it('word forms toggle uses the stemmed index', () => {
    expect(run(db, 'charge').series[0]!.total.n).toBe(1); // exact: only "double charge"
    expect(run(db, 'charge', { stem: true }).series[0]!.total.n).toBe(7); // charged, charge, charges
    expect(run(db, 'charg*').series[0]!.total.n).toBe(7);
  });
  it('smoothing pools the window for shares and averages counts', () => {
    expect(smooth([{ n: 3, N: 10 }, { n: 1, N: 5 }, { n: 0, N: 4 }], 1, 'pooled')).toEqual([4 / 15, 4 / 19, 1 / 9]);
    expect(smooth([{ n: 3, N: 10 }, { n: 1, N: 5 }, { n: 0, N: 4 }], 1, 'mean')).toEqual([2, 4 / 3, 0.5]);
    const r = run(db, '#billing', { smooth: 1 }).series[0]!;
    expect(r.points[1]!.value).toBeCloseTo(4 / 19);
    expect(r.points[1]!.raw).toBe(0.2);
  });
  it('outcome stats with the baseline for the same period', () => {
    const s = run(db, '#billing').series[0]!.stats;
    expect(s.conversations).toBe(4);
    expect(s.finEscalation).toMatchObject({ escalated: 1, finConversations: 2, rate: 0.5 });
    expect(s.finEscalation.baselineRate).toBeCloseTo(1 / 4); // 4 Fin conversations overall, 1 escalated
    expect(s.csat).toMatchObject({ rated: 2, average: 2, baselineRated: 4 });
    expect(s.csat.baselineAverage).toBeCloseTo((1 + 3 + 5 + 5) / 4);
  });
  it('matches list exactly the conversations counted for a point', () => {
    const q = p('#billing');
    const expr = (q.series[0] as { expr: Parameters<typeof listMatches>[1] }).expr;
    const m = listMatches(db, expr, opts(), null, '2026-10-05', 1, 25);
    expect(m.total).toBe(3);
    expect(m.shops).toBe(2);
    expect(m.rows.map((r) => r.id).sort()).toEqual(['q1', 'q2', 'q3']);
    expect(m.rows.every((r) => r.snippet.some((s) => s.hit))).toBe(true);
    expect(m.rows.find((r) => r.id === 'q1')!.snippet.filter((s) => s.hit).map((s) => s.text.toLowerCase())).toEqual(['charged twice']);
    expect(listMatches(db, expr, opts(), null, '2026-10-19', 1, 25).total).toBe(0);
    expect(listMatches(db, expr, opts(), 'evey', '2026-10-05', 1, 25).rows.map((r) => r.id)).toEqual(['q3']);
    const paged = listMatches(db, expr, opts(), null, null, 2, 3);
    expect(paged.total).toBe(4);
    expect(paged.rows).toHaveLength(1);
  });
  it('bulk email is left out of numerator and denominator unless asked for', () => {
    const local = seed();
    const newsletter = ['BLACK FRIDAY: 40% off sitewide, shop now before the sale ends. Free shipping, no code needed.', 'You are receiving this email because you signed up. Unsubscribe or manage your preferences.', 'A refund is never needed with us. [URL:a.example.com] [URL:a.example.com] [URL:a.example.com] [URL:a.example.com]'].join('\n');
    for (let i = 0; i < 3; i++) upsertConversation(local, processConversation(conv({ id: `bulk${i}`, at: W1, sourceType: 'email', sourceBody: newsletter, contactId: `brand${i}`, externalId: null, url: null }), null, ctx()));
    expect(local.prepare("SELECT COUNT(*) n FROM conversations WHERE kind = 'bulk_email'").get()).toEqual({ n: 3 });
    const off = runSeries(local, p('refund'), opts(), []).series[0]!.points[0]!;
    expect([off.n, off.N]).toEqual([2, 10]);
    const on = runSeries(local, p('refund'), opts({ includeOther: true }), []).series[0]!.points[0]!;
    expect([on.n, on.N]).toEqual([5, 13]);
    const expr = (p('refund').series[0] as { expr: Parameters<typeof listMatches>[1] }).expr;
    expect(listMatches(local, expr, opts(), null, '2026-10-05', 1, 25).total).toBe(2);
    expect(listMatches(local, expr, opts({ includeOther: true }), null, '2026-10-05', 1, 25).total).toBe(5);
  });
  it('agrees with a direct SQL check', () => {
    const direct = db
      .prepare(
        `SELECT c.week w, COUNT(DISTINCT c.id) n FROM conversations c JOIN messages m ON m.conversation_id = c.id
         WHERE c.deleted = 0 AND c.excluded IS NULL AND c.merchant_msg_count > 0
           AND (m.text LIKE '%charged twice%' OR m.text LIKE '%double charge%' OR m.text LIKE '%billed twice%')
         GROUP BY c.week ORDER BY c.week`,
      )
      .all();
    expect(direct).toEqual([{ w: '2026-10-05', n: 3 }, { w: '2026-10-12', n: 1 }]);
  });
  it('exports CSV with formula injection guarded', () => {
    const csv = toCsv(run(db, '#billing, refund'));
    expect(csv.split('\n')[0]).toBe('bucket,series,numerator,denominator,value,raw_value');
    expect(csv).toContain('2026-10-05,#billing,3,10,0.3,0.3');
    expect(toCsv({ buckets: ['b'], bucket: 'week', metric: 'share', countBy: 'conversations', series: [{ key: 'k', label: '=cmd', kind: 'terms', app: null, terms: [], points: [{ n: 1, N: 1, value: 1, raw: 1 }], total: { n: 1, N: 1 }, stats: run(db, 'refund').series[0]!.stats }] })).toContain("'=cmd");
  });
});

describe('HTTP API', () => {
  const db = seed();
  const app = buildApp({ db, intercomAppId: 'appid1', minDenominator: 20, lists, now: () => Date.UTC(2026, 9, 28) / 1000 });
  const get = async (url: string) => {
    const res = await app.inject({ method: 'GET', url });
    return { status: res.statusCode, body: res.headers['content-type']?.toString().includes('json') ? res.json() : res.body, headers: res.headers };
  };
  const send = (method: 'POST' | 'PUT' | 'DELETE', url: string, payload?: unknown, headers: Record<string, string> = {}) =>
    app.inject({ method, url, payload: payload === undefined ? undefined : JSON.stringify(payload), headers: { ...(payload === undefined ? {} : { 'content-type': 'application/json' }), ...headers } });

  it('serves series with numerator and denominator, cached by normalized query', async () => {
    const url = '/api/series?q=' + encodeURIComponent('charged twice + double charge + billed twice, refund') + '&from=2026-10-05&to=2026-10-25';
    const first = await get(url);
    expect(first.status).toBe(200);
    expect(first.headers['x-cache']).toBe('miss');
    expect(first.body.series[0].points.map((x: { n: number; N: number }) => [x.n, x.N])).toEqual([[3, 10], [1, 5], [0, 4]]);
    expect(first.body.minDenominator).toBe(20);
    const second = await get('/api/series?q=' + encodeURIComponent('"Charged Twice"+double charge +billed twice ,refund') + '&from=2026-10-05&to=2026-10-25');
    expect(second.headers['x-cache']).toBe('hit');
    // the cache is cleared when a sync run finishes
    db.prepare("INSERT INTO sync_runs (kind, started_at, finished_at, status) VALUES ('incremental', 1, 2, 'ok')").run();
    expect((await get(url)).headers['x-cache']).toBe('miss');
  });
  it('returns helpful 400s for bad queries and parameters', async () => {
    expect((await get('/api/series?q=')).status).toBe(400);
    expect((await get('/api/series?q=a,,b')).body.error).toMatch(/Empty series/);
    expect((await get('/api/series?q=a&bucket=year')).body.error).toMatch(/bucket must be one of/);
    expect((await get('/api/series?q=a&apps=nope')).body.error).toMatch(/Unknown app/);
    expect((await get('/api/series?q=a&from=2026-13-40')).status).toBe(400);
    expect((await get('/api/series?q=a&smooth=99')).status).toBe(400);
  });
  it('lists matches with snippets and Intercom links', async () => {
    const r = await get('/api/matches?q=' + encodeURIComponent('#billing, refund') + '&series=0&bucketKey=2026-10-05&from=2026-10-05&to=2026-10-25');
    expect(r.status).toBe(400); // group does not exist yet in this database
    await send('PUT', '/api/term-groups/billing', { terms: ['charged twice', 'double charge', 'billed twice'] });
    const ok = await get('/api/matches?q=' + encodeURIComponent('#billing, refund') + '&series=0&bucketKey=2026-10-05&from=2026-10-05&to=2026-10-25');
    expect(ok.body.total).toBe(3);
    expect(ok.body.rows[0].intercomUrl).toMatch(/^https:\/\/app\.intercom\.com\/a\/apps\/appid1\/conversations\/q\d$/);
    expect(ok.body.rows[0].snippet.some((s: { hit: boolean }) => s.hit)).toBe(true);
    const refund = await get('/api/matches?q=' + encodeURIComponent('#billing, refund') + '&series=1&bucketKey=2026-10-05&from=2026-10-05&to=2026-10-25');
    expect(refund.body.total).toBe(2);
  });
  it('term groups: create, validate, use, delete', async () => {
    expect((await send('PUT', '/api/term-groups/Bad Name!', { terms: ['a'] })).statusCode).toBe(400);
    expect((await send('PUT', '/api/term-groups/x', { terms: ['a, b'] })).statusCode).toBe(400);
    expect((await send('PUT', '/api/term-groups/x', { terms: [] })).statusCode).toBe(400);
    expect((await send('PUT', '/api/term-groups/refunds', { terms: ['refund', 'refund'] })).json().terms).toEqual(['refund']);
    expect((await get('/api/term-groups')).body.groups.map((g: { name: string }) => g.name)).toEqual(['billing', 'refunds']);
    expect((await get('/api/series?q=%23refunds&from=2026-10-05&to=2026-10-25')).body.series[0].total.n).toBe(2);
    expect((await send('DELETE', '/api/term-groups/refunds')).statusCode).toBe(204);
    expect((await get('/api/series?q=%23refunds')).status).toBe(400);
  });
  it('events: create, update, list, delete', async () => {
    const created = await send('POST', '/api/events', { date: '2026-10-12', label: 'Billing release', kind: 'release', app: 'kiwi', url: 'https://example.com/changelog' });
    expect(created.statusCode).toBe(201);
    const id = created.json().id;
    expect((await send('PUT', `/api/events/${id}`, { date: '2026-10-13', label: 'Billing release v2' })).json()).toMatchObject({ date: '2026-10-13', kind: 'other', app: null });
    expect((await get('/api/events')).body.events).toHaveLength(1);
    expect((await send('POST', '/api/events', { date: 'soon', label: 'x' })).statusCode).toBe(400);
    expect((await send('POST', '/api/events', { date: '2026-10-12', label: 'x', url: 'javascript:alert(1)' })).statusCode).toBe(400);
    expect((await send('DELETE', `/api/events/${id}`)).statusCode).toBe(204);
    expect((await send('DELETE', `/api/events/${id}`)).statusCode).toBe(404);
  });
  it('blocks cross-site writes and non-JSON writes', async () => {
    expect((await send('POST', '/api/events', { date: '2026-10-12', label: 'x' }, { origin: 'https://evil.example', host: 'ngram.example' })).statusCode).toBe(403);
    expect((await send('POST', '/api/events', { date: '2026-10-12', label: 'x' }, { origin: 'https://ngram.example', host: 'ngram.example' })).statusCode).toBe(201);
    expect((await app.inject({ method: 'POST', url: '/api/events', payload: 'date=2026-10-12&label=x', headers: { 'content-type': 'application/x-www-form-urlencoded' } })).statusCode).toBe(415);
  });
  it('status, apps, CSV and robots', async () => {
    const status = await get('/api/status');
    expect(status.body.counts).toMatchObject({ conversations: 19, messages: 19 });
    expect(status.body.failures.count).toBe(0);
    const apps = await get('/api/apps');
    expect(apps.body.apps.find((a: { key: string }) => a.key === 'kiwi').conversations).toBe(13);
    expect(apps.body.lastCompleteWeek).toBe('2026-10-19');
    const csv = await get('/api/series?q=refund&from=2026-10-05&to=2026-10-25&format=csv');
    expect(csv.headers['content-type']).toMatch(/text\/csv/);
    expect(csv.body).toContain('2026-10-05,refund,2,10,0.2,0.2');
    expect((await get('/robots.txt')).body).toContain('Disallow: /');
    expect((await get('/api/nope')).status).toBe(404);
  });
});
