import { beforeAll, describe, expect, it } from 'vitest';
import { type Db, openDb } from '../src/db/schema.js';
import { rebuildNgramWeekly, rebuildWeeklyTotals } from '../src/ingest/aggregate.js';
import { syncAppsToDb } from '../src/ingest/apps.js';
import { processConversation, upsertConversation } from '../src/ingest/pipeline.js';
import { silentLogger } from '../src/logger.js';
import { type ClassifyFn, classifyGrams, sendable } from '../src/movers/classify.js';
import { runMoversJob, setClassifierConfirmed } from '../src/movers/job.js';
import { computeMovers, runMovers, trailingWeeks } from '../src/movers/run.js';
import { collapseOverlaps, DEFAULT_PARAMS, evenness, median, quantile, scoreGram } from '../src/movers/score.js';
import { runSeries } from '../src/query/engine.js';
import { parseQuery } from '../src/query/parser.js';
import { buildApp } from '../src/server/app.js';
import { moversRoutes } from '../src/server/movers-routes.js';
import { appsConfig, conv, ctx, lists } from './fixtures.js';

const WEEK = '2026-10-19'; // a Monday: the "current" week under test
const NOW = Date.UTC(2026, 9, 28) / 1000; // Wednesday of the following week
const P = DEFAULT_PARAMS;

describe('scoring maths', () => {
  it('median, quantile and evenness', () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 2, 3])).toBe(2.5);
    expect(quantile([0, 10], 0.9)).toBe(9);
    expect(evenness([0.02, 0.02, 0.02])).toBe(0);
    expect(evenness([0.01, 0.05, 0.001])).toBeGreaterThan(0.5);
  });
  it('a steady phrase that jumps scores high, and smoothing tames tiny counts', () => {
    const totals = new Array<number>(12).fill(200);
    const jump = scoreGram({ cur: 25, curTotal: 200, history: new Array<number>(12).fill(3), historyTotals: totals }, P);
    expect(jump.lift).toBeGreaterThan(4);
    expect(jump.z).toBeGreaterThan(10);
    expect(jump.risingScore).toBeGreaterThan(0);
    // 3 conversations after none is not an infinite ratio
    const tiny = scoreGram({ cur: 3, curTotal: 200, history: new Array<number>(12).fill(0), historyTotals: totals }, P);
    expect(tiny.lift).toBeLessThan(2.5);
    expect(tiny.lift).toBeGreaterThan(1);
  });
  it('a routinely volatile phrase must clear a higher bar', () => {
    const totals = new Array<number>(12).fill(200);
    const volatile = [0, 12, 0, 11, 0, 13, 0, 12, 0, 10, 0, 12];
    const steady = new Array<number>(12).fill(6);
    const v = scoreGram({ cur: 13, curTotal: 200, history: volatile, historyTotals: totals }, P);
    const s = scoreGram({ cur: 13, curTotal: 200, history: steady, historyTotals: totals }, P);
    expect(v.z).toBeLessThan(P.zMin);
    expect(s.z).toBeGreaterThan(P.zMin);
    expect(s.z).toBeGreaterThan(v.z * 2);
  });
  it('a drop from a solid baseline scores as falling', () => {
    const f = scoreGram({ cur: 1, curTotal: 200, history: new Array<number>(12).fill(15), historyTotals: new Array<number>(12).fill(200) }, P);
    expect(f.lift).toBeLessThan(P.fallLiftMax);
    expect(f.zDown).toBeLessThan(-P.zMin);
    expect(f.fallingScore).toBeGreaterThan(0);
    expect(f.risingScore).toBe(0);
  });
  it('overlap collapse keeps the more informative gram', () => {
    const stop = new Set(['the', 'my']);
    const items = [
      { gram: 'checkout', cur: 25, score: 9 },
      { gram: 'checkout error', cur: 24, score: 10 },
      { gram: 'the checkout error', cur: 20, score: 8 },
      { gram: 'error', cur: 60, score: 5 },
      { gram: 'refund', cur: 10, score: 4 },
    ];
    const { kept, dropped } = collapseOverlaps(items, stop, 0.8);
    expect(kept.map((k) => k.gram).sort()).toEqual(['checkout error', 'error', 'refund']);
    expect(dropped.find((d) => d.item.gram === 'checkout')!.into).toBe('checkout error');
    expect(dropped.find((d) => d.item.gram === 'the checkout error')!.into).toBe('checkout error');
  });
});

// ---- synthetic dataset --------------------------------------------------------

function seed(): Db {
  const db = openDb(':memory:');
  syncAppsToDb(db, appsConfig);
  let state = 12345;
  const rand = () => ((state = (state * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  let id = 0;
  const weeks = [...trailingWeeks(WEEK, 12), WEEK];
  const brands = ['Kiwi Size Chart & Recommender', 'Evey Events & Tickets', 'PreOrder Now'];
  const add = (week: string, body: string, shop?: string, brandIndex?: number) => {
    id += 1;
    const at = Date.parse(`${week}T00:00:00Z`) / 1000 + Math.floor(rand() * 6 * 86400) + 3600;
    const brand = brands[brandIndex ?? id % 3]!;
    upsertConversation(
      db,
      processConversation(conv({ id: `m${id}`, at, sourceBody: body, brand, url: null, contactId: `ct${id}`, externalId: shop ?? `shop${id}.myshopify.com` }), null, ctx()),
    );
  };
  const noise = () => `topic${Math.floor(rand() * 900)} detail${Math.floor(rand() * 900)} widget${Math.floor(rand() * 900)}`;
  const wrap = (text: string) => (rand() < 0.5 ? `Hello there,\n${text}\nThank you so much` : text);

  weeks.forEach((week, w) => {
    const current = week === WEEK;
    const repeat = (n: number, make: (i: number) => [string, string?, number?]) => {
      for (let i = 0; i < n; i++) {
        const [text, shop, brand] = make(i);
        add(week, wrap(text), shop, brand);
      }
    };
    // Background: a phrase in about 30% of all conversations, every week (a bit more this week).
    repeat(current ? 70 : 60, () => [`the size chart ${noise()}`]);
    // Plain noise to fill the denominator.
    repeat(100, () => [noise()]);
    // Routinely volatile: nothing one week, a dozen the next. This week is a "high" week again.
    repeat(current ? 13 : w % 2 === 1 ? 12 : 0, () => [`shipping delay ${noise()}`, undefined, 2]);
    // The planted real issue: a steady trickle, then a spike across many shops.
    repeat(current ? 25 : 3, (i) => [`checkout error ${noise()}`, undefined, i % 3 === 2 ? 1 : 0]);
    // Single shop burst: steady trickle, then 15 conversations that all come from one shop.
    repeat(current ? 15 : 3, (i) => [`inventory sync failed ${noise()}`, current ? 'loud-shop.myshopify.com' : `inv${w}-${i}.myshopify.com`, 2]);
    // Falling: a solid weekly presence that all but disappears.
    repeat(current ? 1 : 8, () => [`import csv ${noise()}`, undefined, 0]);
    // New: never seen before this week.
    if (current) repeat(8, () => [`apple pay button ${noise()}`, undefined, 1]);
  });
  rebuildWeeklyTotals(db);
  rebuildNgramWeekly(db, lists);
  return db;
}

describe('movers on a synthetic dataset', () => {
  let db: Db;
  beforeAll(() => {
    db = seed();
  });
  const run = () => computeMovers(db, WEEK, '*', lists, P);

  it('the planted real issue ranks first in Rising', () => {
    const r = run();
    expect(r.lists.rising[0]!.gram).toBe('checkout error');
    expect(r.lists.rising[0]!.curCount).toBe(25);
    expect(r.lists.rising[0]!.curShops).toBe(25);
  });
  it('the planted new phrase appears in New, and not in Rising', () => {
    const r = run();
    expect(r.lists.new.map((x) => x.gram)).toContain('apple pay button');
    expect(r.lists.rising.map((x) => x.gram).join('|')).not.toMatch(/apple|pay button/);
    expect(r.lists.new.find((x) => x.gram === 'apple pay button')!.data!.baseShare).toBe(0);
  });
  it('greetings, the common phrase, the volatile phrase and the single shop burst do not rank', () => {
    const r = run();
    const ranked = [...r.lists.rising, ...r.lists.new].map((x) => x.gram).join(' | ');
    expect(ranked).not.toMatch(/hello|thank|size chart|chart|shipping|delay|inventory|sync failed/);
    const reason = (gram: string) => r.hidden.find((h) => h.gram === gram)?.reason;
    expect(reason('inventory sync failed') ?? reason('inventory sync') ?? reason('sync failed')).toBe('single shop');
    expect(reason('shipping delay') ?? reason('shipping') ?? reason('delay')).toBe('volatility');
  });
  it('the phrase that dropped appears in Falling', () => {
    const r = run();
    expect(r.lists.falling.map((x) => x.gram)).toContain('import csv');
    expect(r.lists.falling.map((x) => x.gram).join('|')).not.toMatch(/checkout|apple/);
  });
  it('lists are collapsed: sub-phrases of a kept phrase are not listed separately', () => {
    const r = run();
    const rising = r.lists.rising.map((x) => x.gram);
    expect(rising).not.toContain('checkout');
    expect(r.hidden.find((h) => h.gram === 'checkout')?.reason).toBe('overlap: checkout error');
  });
  it('feed numbers match the chart for the same phrase, week and app', () => {
    const stored = runMovers(db, lists, P, { week: WEEK, apps: ['kiwi', 'evey', 'preorder'], now: NOW });
    expect(stored.rows['*']!.rising).toBeGreaterThan(0);
    for (const app of ['*', 'kiwi']) {
      const row = db.prepare("SELECT data_json FROM movers WHERE week = ? AND app_key = ? AND gram = 'checkout error'").get(WEEK, app) as { data_json: string };
      const data = JSON.parse(row.data_json) as { n: number; N: number; shops: number; spark: number[] };
      const chart = runSeries(db, parseQuery('"checkout error"', { apps: new Set(), groups: new Map() }), {
        from: WEEK, to: '2026-10-25', bucket: 'week', countBy: 'conversations', apps: app === '*' ? [] : [app], segments: [], languages: [], stem: false, metric: 'share', smooth: 0, splitByApp: false,
      }).series[0]!.points[0]!;
      expect([data.n, data.N]).toEqual([chart.n, chart.N]);
      expect(data.spark).toHaveLength(13);
      expect(data.spark[12]).toBeCloseTo(chart.n / chart.N);
    }
    const all = JSON.parse((db.prepare("SELECT data_json FROM movers WHERE week = ? AND app_key = '*' AND gram = 'checkout error'").get(WEEK) as { data_json: string }).data_json) as { n: number; shops: number };
    expect(all.n).toBe(25);
    expect(all.shops).toBe(25);
  });
});

describe('feed API: pin, mute, restore, labels', () => {
  let db: Db;
  let app: ReturnType<typeof buildApp>;
  const get = async (url: string) => (await app.inject({ method: 'GET', url })).json();
  const post = (url: string, body: unknown = {}) => app.inject({ method: 'POST', url, payload: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
  const grams = (list: Array<{ gram: string }>) => list.map((r) => r.gram);

  beforeAll(() => {
    db = seed();
    runMovers(db, lists, P, { week: WEEK, apps: ['kiwi', 'evey', 'preorder'], now: NOW });
    app = buildApp({ db, intercomAppId: 'appid1', minDenominator: 20, lists, now: () => NOW }, [moversRoutes]);
  });

  it('serves the four sections for the last complete week by default', async () => {
    const feed = await get('/api/movers');
    expect(feed.week).toBe(WEEK);
    expect(Object.keys(feed.lists)).toEqual(['watchlist', 'rising', 'new', 'falling']);
    expect(feed.lists.rising[0]).toMatchObject({ gram: 'checkout error', n: 25, shops: 25, query: '"checkout error"' });
    expect(feed.lists.rising[0].spark).toHaveLength(13);
    expect(feed.lists.rising[0].change).toBeGreaterThan(0);
    expect(grams(feed.lists.new)).toContain('apple pay button');
    expect(feed.hiddenCount).toBeGreaterThan(0);
    const kiwi = await get('/api/movers?app=kiwi&list=rising');
    expect(Object.keys(kiwi.lists)).toEqual(['rising']);
    expect((await app.inject({ method: 'GET', url: '/api/movers?week=2026-10-20' })).statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: '/api/movers?week=2027-01-04' })).statusCode).toBe(400);
  });

  it('muting removes a phrase from the feed and survives a new movers run', async () => {
    expect((await post('/api/phrases/checkout%20error/mute')).statusCode).toBe(200);
    expect(grams((await get('/api/movers')).lists.rising)).not.toContain('checkout error');
    expect(grams((await get('/api/movers?app=kiwi')).lists.rising)).not.toContain('checkout error');
    runMovers(db, lists, P, { week: WEEK, apps: ['kiwi', 'evey', 'preorder'], now: NOW + 86400 }); // "the next sync"
    expect(grams((await get('/api/movers')).lists.rising)).not.toContain('checkout error');
    const hidden = (await get('/api/movers/hidden')).hidden as Array<{ gram: string; reason: string }>;
    expect(hidden.find((h) => h.gram === 'checkout error')!.reason).toBe('muted');
  });

  it('restore brings a muted phrase back', async () => {
    await post('/api/phrases/checkout%20error/restore');
    runMovers(db, lists, P, { week: WEEK, apps: ['kiwi', 'evey', 'preorder'], now: NOW + 2 * 86400 });
    expect((await get('/api/movers')).lists.rising[0].gram).toBe('checkout error');
  });

  it('anything hidden as noise is listed with its reason and can be restored at once', async () => {
    const hidden = (await get('/api/movers/hidden')).hidden as Array<{ gram: string; reason: string; target: string }>;
    const burst = hidden.find((h) => h.reason === 'single shop' && /inventory|sync/.test(h.gram))!;
    expect(burst.target).toBe('rising');
    expect((db.prepare("SELECT hidden_reason FROM phrase_state WHERE gram = ? AND app_key = '*'").get(burst.gram) as { hidden_reason: string }).hidden_reason).toBe('single shop');
    await post(`/api/phrases/${encodeURIComponent(burst.gram)}/restore`, { week: WEEK });
    const feed = await get('/api/movers');
    const row = (feed.lists.rising as Array<{ gram: string; n: number; shops: number }>).find((r) => r.gram === burst.gram)!;
    expect(row).toMatchObject({ n: 15, shops: 1 });
    // and it stays restored after the next run
    runMovers(db, lists, P, { week: WEEK, apps: ['kiwi', 'evey', 'preorder'], now: NOW + 3 * 86400 });
    expect(grams((await get('/api/movers')).lists.rising)).toContain(burst.gram);
  });

  it('pinning keeps a phrase in the Watchlist whatever its score', async () => {
    await post('/api/phrases/size%20chart/pin');
    await post('/api/phrases/never%20mentioned%20phrase/pin', { app: 'kiwi' });
    const all = await get('/api/movers');
    expect(grams(all.lists.watchlist)).toEqual(['size chart']);
    expect(all.lists.watchlist[0]).toMatchObject({ status: 'pinned', n: 70 });
    expect(all.lists.watchlist[0].spark).toHaveLength(13);
    const kiwi = await get('/api/movers?app=kiwi');
    expect(grams(kiwi.lists.watchlist).sort()).toEqual(['never mentioned phrase', 'size chart']);
    expect(kiwi.lists.watchlist.find((r: { gram: string }) => r.gram === 'never mentioned phrase').n).toBe(0);
    runMovers(db, lists, P, { week: WEEK, apps: ['kiwi', 'evey', 'preorder'], now: NOW + 4 * 86400 });
    expect(grams((await get('/api/movers')).lists.watchlist)).toEqual(['size chart']);
    await post('/api/phrases/size%20chart/restore');
    expect((await get('/api/movers')).lists.watchlist).toEqual([]);
  });

  it('rejects bad phrase and app input', async () => {
    expect((await post('/api/phrases/%3Cscript%3E/pin')).statusCode).toBe(400);
    expect((await post('/api/phrases/refund/pin', { app: 'nope' })).statusCode).toBe(400);
  });
});

describe('classifier', () => {
  it('only sends plain short phrases', () => {
    expect(sendable('checkout error')).toBe(true);
    expect(sendable('apple pay button')).toBe(true);
    expect(sendable('order 1234567')).toBe(false);
    expect(sendable('a b c d')).toBe(false);
    expect(sendable('hello [NAME]')).toBe(false);
    expect(sendable('x@y')).toBe(false);
  });

  it('labels each phrase once, caches the label, and filler leaves the feed', async () => {
    const db = seed();
    const sent: string[][] = [];
    const fake: ClassifyFn = async (phrases) => {
      sent.push(phrases);
      return phrases.map((p) => (p === 'checkout error' ? 'issue' : p.includes('apple') ? 'filler' : 'how_to'));
    };
    const config = { model: 'test-model', batchSize: 5, context: 'x' };
    const deps = { db, lists, params: P, logger: silentLogger, now: () => NOW, classifier: { config, classify: fake } };

    // No confirmation yet: nothing is sent.
    const first = await runMoversJob(deps);
    expect(first.classifier).toMatchObject({ skipped: expect.stringMatching(/not confirmed/) });
    expect(sent).toHaveLength(0);
    // No key: also skipped.
    expect((await runMoversJob({ ...deps, classifier: undefined })).classifier).toMatchObject({ skipped: expect.stringMatching(/ANTHROPIC_API_KEY/) });

    setClassifierConfirmed(db, true, NOW);
    const second = await runMoversJob(deps);
    const stats = second.classifier as { sent: number; labelled: number; filler: number; alreadyLabelled: number };
    expect(stats.sent).toBeGreaterThan(0);
    expect(stats.labelled).toBe(stats.sent);
    expect(stats.filler).toBeGreaterThan(0);
    expect(sent.every((batch) => batch.length <= 5 && batch.every((p) => typeof p === 'string' && p.length < 61))).toBe(true);
    expect(db.prepare("SELECT label, label_source FROM phrase_state WHERE gram = 'checkout error' AND app_key = '*'").get()).toEqual({ label: 'issue', label_source: 'claude:test-model' });

    const app = buildApp({ db, intercomAppId: 'a', minDenominator: 20, lists, now: () => NOW }, [moversRoutes]);
    const feed = (await app.inject({ method: 'GET', url: '/api/movers' })).json();
    expect(feed.lists.rising[0]).toMatchObject({ gram: 'checkout error', label: 'issue' });
    expect(feed.lists.new.map((r: { gram: string }) => r.gram).join('|')).not.toMatch(/apple/);
    expect(feed.labels).toContain('issue');
    const onlyIssues = (await app.inject({ method: 'GET', url: '/api/movers?label=issue' })).json();
    expect(onlyIssues.lists.rising.every((r: { label: string }) => r.label === 'issue')).toBe(true);
    const hidden = (await app.inject({ method: 'GET', url: '/api/movers/hidden' })).json().hidden as Array<{ gram: string; reason: string }>;
    expect(hidden.some((h) => /apple/.test(h.gram) && h.reason === 'filler label')).toBe(true);

    // A second run sends nothing new: every candidate already has a cached label.
    const before = sent.length;
    const third = await runMoversJob(deps);
    expect(sent.length).toBe(before);
    expect((third.classifier as { sent: number }).sent).toBe(0);
    expect(await classifyGrams(db, ['checkout error'], config, fake, NOW)).toMatchObject({ sent: 0, alreadyLabelled: 1 });
    expect(db.prepare("SELECT status FROM sync_runs WHERE kind = 'movers' ORDER BY id DESC LIMIT 1").get()).toEqual({ status: 'ok' });
  }, 60_000);
});
