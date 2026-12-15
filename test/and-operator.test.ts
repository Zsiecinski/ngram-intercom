import { describe, expect, it } from 'vitest';
import { openDb } from '../src/db/schema.js';
import { syncAppsToDb } from '../src/ingest/apps.js';
import { processConversation, upsertConversation } from '../src/ingest/pipeline.js';
import { type SeriesOptions, listMatches, runSeries } from '../src/query/engine.js';
import { type ParseContext, type TermExpr, parseQuery } from '../src/query/parser.js';
import { buildApp } from '../src/server/app.js';
import { admin, appsConfig, conv, ctx, fin, lists, part, user } from './fixtures.js';

const pc: ParseContext = {
  apps: new Set(['kiwi', 'evey']),
  groups: new Map([['billing', ['charged twice', 'double charge']]]),
};
const p = (q: string) => parseQuery(q, pc);
const expr = (q: string, i = 0): TermExpr => (p(q).series[i] as { expr: TermExpr }).expr;

describe('"&" in the query parser', () => {
  it('keeps "+" as OR and makes "&" AND', () => {
    expect(expr('multi-ticket + recurring')).toMatchObject({ all: ['"multi ticket" OR "recurring"'], fts: '"multi ticket" OR "recurring"' });
    expect(expr('multi-ticket & recurring')).toMatchObject({
      all: ['"multi ticket"', '"recurring"'],
      fts: '("multi ticket") OR ("recurring")',
      terms: ['multi ticket', '&', 'recurring'],
    });
  });
  it('binds looser than "+" and works with groups, prefixes, NEAR and app suffixes', () => {
    expect(expr('#billing + invoice & refund*').all).toEqual(['"charged twice" OR "double charge" OR "invoice"', '"refund" *']);
    expect(expr('NEAR(event date, 5) & recurring').all).toEqual(['NEAR("event" "date", 5)', '"recurring"']);
    expect(expr('multi ticket & recurring:evey')).toMatchObject({ app: 'evey', all: ['"multi ticket"', '"recurring"'] });
    expect(expr('a & b & c & d').all).toHaveLength(4);
  });
  it('keeps "&" between two letters as part of a phrase, and inside quotes', () => {
    expect(expr('Q&A page').all).toEqual(['"q a page"']);
    expect(expr('"tickets & passes"').all).toEqual(['"tickets passes"']);
    expect(expr('refund& cancel').all).toEqual(['"refund"', '"cancel"']);
  });
  it('splits series on commas and ratios on " / " before "&"', () => {
    const q = p('multi ticket + recurring, multi ticket & recurring');
    expect(q.series).toHaveLength(2);
    expect((q.series[1] as { label: string }).label).toBe('multi ticket & recurring');
    const ratio = p('refund & cancel / refund').series[0]!;
    expect(ratio.kind).toBe('ratio');
    expect((ratio as { num: TermExpr }).num.all).toEqual(['"refund"', '"cancel"']);
  });
  it('rejects empty sides and too many parts', () => {
    expect(() => p('refund &')).toThrow(/Empty term next to a "&"/);
    expect(() => p('& refund')).toThrow(/Empty term next to a "&"/);
    expect(() => p('a & b & c & d & e')).toThrow(/at most 4/);
  });
  it('gives the same cache key whatever the order of the sides', () => {
    expect(p('recurring & Multi-Ticket').normalized).toBe(p('multi ticket & recurring').normalized);
    expect(p('multi ticket & recurring').normalized).not.toBe(p('multi ticket + recurring').normalized);
  });
});

// ---- counting -----------------------------------------------------------------

const W1 = Date.UTC(2026, 9, 5, 12) / 1000; // Monday 2026-10-05

function seed() {
  const db = openDb(':memory:');
  syncAppsToDb(db, appsConfig);
  let n = 0;
  const add = (body: string, parts: ReturnType<typeof part>[] = []) => {
    n += 1;
    upsertConversation(db, processConversation(conv({ id: `a${n}`, at: W1, sourceBody: body, contactId: `ct${n}`, externalId: `shop${n}.myshopify.com`, parts }), null, ctx()));
  };
  add('I set up a multi-ticket event', [part('comment', user(), 'Also it is recurring every week', W1 + 60)]); // a1: both, different messages
  add('Can a multi-ticket event be recurring?'); // a2: both, one message
  add('My multi-ticket checkout is broken'); // a3: only one side
  add('How do I make a recurring event?'); // a4: only the other side
  add('Question about a multi ticket event', [part('comment', admin(), 'Make it recurring in settings', W1 + 60)]); // a5: second side only from an agent
  add('Question about multi-ticket', [part('comment', fin(), 'Recurring events are supported', W1 + 60)]); // a6: second side only from Fin
  add('the size chart is missing'); // a7: neither
  return db;
}

const opts = (o: Partial<SeriesOptions> = {}): SeriesOptions => ({
  from: '2026-10-05', to: '2026-10-11', bucket: 'week', countBy: 'conversations', apps: [], segments: [], languages: [], stem: false, metric: 'count', smooth: 0, splitByApp: false, ...o,
});

describe('"&" on a synthetic database', () => {
  const db = seed();
  const total = (q: string, o: Partial<SeriesOptions> = {}) => runSeries(db, p(q), opts(o), ['kiwi', 'evey']).series.map((s) => s.total.n);

  it('counts conversations where the merchant wrote both sides, in one message or across messages', () => {
    expect(total('multi-ticket + recurring, multi-ticket & recurring, NEAR(multi ticket recurring, 200)')).toEqual([6, 2, 1]);
    expect(total('multi-ticket & recurring', { countBy: 'shops' })).toEqual([2]);
    expect(total('multi-ticket & recurring & size chart')).toEqual([0]);
  });
  it('lists exactly the counted conversations, with a highlighted snippet', () => {
    const m = listMatches(db, expr('multi-ticket & recurring'), opts(), null, '2026-10-05', 1, 25);
    expect(m.total).toBe(2);
    expect(m.rows.map((r) => r.id).sort()).toEqual(['a1', 'a2']);
    expect(m.rows.every((r) => r.snippet.some((s) => s.hit))).toBe(true);
  });
  it('agrees with a direct SQL check over merchant messages', () => {
    const direct = db
      .prepare(
        `SELECT COUNT(*) n FROM conversations c
         WHERE EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = c.id AND m.text LIKE '%multi%ticket%')
           AND EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = c.id AND m.text LIKE '%recurring%')`,
      )
      .get();
    expect(direct).toEqual({ n: 2 });
  });
  it('works through the HTTP API, and term group members cannot contain "&"', async () => {
    const app = buildApp({ db, intercomAppId: 'appid1', minDenominator: 20, lists, now: () => Date.UTC(2026, 9, 28) / 1000 });
    const res = await app.inject({ method: 'GET', url: '/api/series?q=' + encodeURIComponent('multi-ticket & recurring') + '&from=2026-10-05&to=2026-10-11&metric=count' });
    expect(res.statusCode).toBe(200);
    expect(res.json().series[0].total.n).toBe(2);
    expect(res.json().series[0].terms).toEqual(['multi ticket', '&', 'recurring']);
    const bad = await app.inject({ method: 'PUT', url: '/api/term-groups/x', payload: JSON.stringify({ terms: ['refund & cancel'] }), headers: { 'content-type': 'application/json' } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toMatch(/&/);
    const ok = await app.inject({ method: 'PUT', url: '/api/term-groups/qa', payload: JSON.stringify({ terms: ['Q&A'] }), headers: { 'content-type': 'application/json' } });
    expect(ok.statusCode).toBe(200);
  });
});
