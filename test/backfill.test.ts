import { describe, expect, it } from 'vitest';
import type { Db } from '../src/db/schema.js';
import type { ConversationDetail } from '../src/intercom/types.js';
import { buildWindows, runBackfill } from '../src/sync/backfill.js';
import { fetchFullConversation } from '../src/sync/fetch.js';
import { FakeIntercom, fakeDeps } from './fake-intercom.js';
import { admin, conv, part, user } from './fixtures.js';

const DAY = 86400;
const NOW = 1_795_000_000;

function corpus(n: number): ConversationDetail[] {
  const out: ConversationDetail[] = [];
  for (let i = 0; i < n; i++) {
    const at = NOW - 300 * DAY + i * Math.floor((290 * DAY) / n);
    out.push(
      conv({
        id: `conv-${i}`,
        at,
        contactId: `contact-${i % 7}`,
        externalId: i % 7 === 0 ? null : `shop-${i % 7}.myshopify.com`,
        sourceBody: `message ${String.fromCharCode(97 + (i % 26))}${String.fromCharCode(97 + Math.floor(i / 26))}q about ${i % 2 ? 'the size chart popup' : 'a refund for being charged twice'}`,
        parts: [part('comment', admin(), 'ADMIN ONLY TEXT', at + 60), part('comment', user(), `follow up ${i}`, at + 120)],
      }),
    );
  }
  out.push(conv({ id: 'gdpr-1', at: NOW - 50 * DAY, tags: ['gdpr_evey'], brand: 'Staytuned', sourceBody: 'GDPR customers redaction request received' }));
  // The fake assigns tag ids by position: make the GDPR tag id match the /tags listing.
  out[out.length - 1]!.tags = { tags: [{ id: '77', name: 'gdpr_evey' }] };
  return out;
}

function snapshot(db: Db) {
  return {
    conversations: (db.prepare('SELECT COUNT(*) n FROM conversations').get() as { n: number }).n,
    messages: (db.prepare('SELECT COUNT(*) n FROM messages').get() as { n: number }).n,
    distinctMessages: (db.prepare('SELECT COUNT(DISTINCT id) n FROM messages').get() as { n: number }).n,
    fts: (db.prepare("SELECT COUNT(*) n FROM messages_fts WHERE messages_fts MATCH 'follow'").get() as { n: number }).n,
    queue: db.prepare('SELECT status, COUNT(*) n FROM fetch_queue GROUP BY status ORDER BY status').all(),
    totals: db.prepare("SELECT SUM(conversations) n FROM weekly_totals WHERE app_key = '*' AND segment = '*' AND lang = '*'").get(),
    texts: (db.prepare('SELECT id, text FROM messages ORDER BY id').all() as Array<{ id: string; text: string }>).map((m) => `${m.id}:${m.text}`).join('|'),
  };
}

describe('backfill', () => {
  it('builds 30 day windows that cover the whole range', () => {
    const w = buildWindows(0, 100 * DAY);
    expect(w).toHaveLength(4);
    expect(w[0]).toEqual([0, 30 * DAY]);
    expect(w[3]).toEqual([90 * DAY, 100 * DAY]);
  });

  it('enumerates by month, skips GDPR mail at search time, ingests merchant text only', async () => {
    const fake = new FakeIntercom({ conversations: corpus(40), contacts: { 'contact-1': { name: 'Dana Whitfield', custom_attributes: { shopify_domain: 'real-shop.myshopify.com', 'Shopify Plan': 'Basic', Application: 'Kiwi Size Chart & Recommender' } } }, pageSize: 7 });
    const deps = fakeDeps(fake, NOW);
    const report = await runBackfill(deps);
    expect(report.enumerated).toBe(40);
    expect(report.interrupted).toBe(false);
    expect(report.failedConversations).toEqual([]);
    const s = snapshot(deps.db);
    expect(s.conversations).toBe(40);
    expect(s.messages).toBe(80);
    expect(s.queue).toEqual([{ status: 'done', n: 40 }]);
    expect(s.totals).toEqual({ n: 40 });
    expect(fake.count('GET /conversations/gdpr-1')).toBe(0); // never even fetched
    expect(s.texts).not.toContain('ADMIN ONLY TEXT');
    // one contact fetch per distinct contact, shop and plan come from the contact
    expect(fake.count('GET /contacts/')).toBe(7);
    expect(deps.db.prepare("SELECT COUNT(*) n FROM conversations WHERE shop_id = 'real-shop.myshopify.com' AND plan = 'Basic'").get()).toEqual({ n: 6 });
    expect(deps.db.prepare("SELECT COUNT(*) n FROM conversations WHERE shop_id IS NULL AND shop_key LIKE 'c:%'").get()).toEqual({ n: 6 });
    expect(deps.db.prepare("SELECT COUNT(*) n FROM sync_state WHERE key = 'backfill'").get()).toEqual({ n: 0 }); // checkpoint cleared
    expect(deps.db.prepare("SELECT COUNT(*) n FROM sync_state WHERE key = 'incremental'").get()).toEqual({ n: 1 }); // nightly sync seeded
    expect(deps.db.prepare("SELECT status FROM sync_runs WHERE kind = 'backfill'").get()).toEqual({ status: 'ok' });
    expect((deps.db.prepare("SELECT COUNT(*) n FROM ngram_weekly").get() as { n: number }).n).toBeGreaterThanOrEqual(0);
  });

  it('resumes after being stopped mid-queue and mid-enumeration, with no duplicates', async () => {
    const data = corpus(60);
    const clean = fakeDeps(new FakeIntercom({ conversations: data, pageSize: 5 }), NOW);
    await runBackfill(clean);
    const expected = snapshot(clean.db);

    // Interrupted run: stop during enumeration, then during the queue, then let it finish.
    const fake = new FakeIntercom({ conversations: data, pageSize: 5 });
    const deps = fakeDeps(fake, NOW);
    let searches = 0;
    fake.onRequest = (path) => {
      if (path === '/conversations/search') searches += 1;
    };
    const first = await runBackfill(deps, { shouldStop: () => searches >= 4 });
    expect(first.interrupted).toBe(true);
    expect((deps.db.prepare('SELECT COUNT(*) n FROM fetch_queue').get() as { n: number }).n).toBeLessThan(60);
    expect(deps.db.prepare("SELECT COUNT(*) n FROM sync_state WHERE key = 'backfill'").get()).toEqual({ n: 1 });

    let fetched = 0;
    fake.onRequest = (path) => {
      if (/^\/conversations\/conv-/.test(path)) fetched += 1;
    };
    const second = await runBackfill(deps, { shouldStop: () => fetched >= 25 });
    expect(second.interrupted).toBe(true);
    const mid = snapshot(deps.db);
    expect(mid.conversations).toBeGreaterThan(0);
    expect(mid.conversations).toBeLessThan(60);

    fake.onRequest = undefined;
    const fetchesBefore = fake.count('GET /conversations/conv-');
    const third = await runBackfill(deps);
    expect(third.interrupted).toBe(false);
    const final = snapshot(deps.db);
    expect(final).toEqual(expected);
    expect(final.messages).toBe(final.distinctMessages);
    // work already done was not repeated
    expect(fake.count('GET /conversations/conv-') - fetchesBefore).toBe(60 - mid.conversations);
    expect(deps.db.prepare("SELECT status, COUNT(*) n FROM sync_runs GROUP BY status ORDER BY status").all()).toEqual([{ status: 'ok', n: 1 }, { status: 'partial', n: 2 }]);
  });

  it('running a finished backfill again changes nothing', async () => {
    const fake = new FakeIntercom({ conversations: corpus(20) });
    const deps = fakeDeps(fake, NOW);
    await runBackfill(deps);
    const before = snapshot(deps.db);
    const fetches = fake.count('GET /conversations/conv-');
    const again = await runBackfill(deps);
    expect(snapshot(deps.db)).toEqual(before);
    expect(fake.count('GET /conversations/conv-')).toBe(fetches);
    expect(again.processed).toBe(0);
  });

  it('records conversations that keep failing and reports them', async () => {
    const fake = new FakeIntercom({ conversations: corpus(10), broken: new Set(['conv-3', 'conv-8']) });
    const deps = fakeDeps(fake, NOW);
    const report = await runBackfill(deps);
    expect((report.failedConversations as Array<{ id: string }>).map((f) => f.id)).toEqual(['conv-3', 'conv-8']);
    expect((report.failedConversations as Array<{ error: string }>)[0]!.error).toMatch(/500/);
    expect(snapshot(deps.db).conversations).toBe(8);
    expect(deps.db.prepare("SELECT status FROM sync_runs").get()).toEqual({ status: 'partial' });
    // a later run retries them
    fake.opts.broken = new Set();
    const retry = await runBackfill(deps);
    expect(retry.failedConversations).toEqual([]);
    expect(snapshot(deps.db).conversations).toBe(10);
  });
});

describe('conversation part paging', () => {
  const big = (n: number) => conv({ id: 'big', sourceBody: 'start', parts: Array.from({ length: n }, (_, i) => part('comment', user(), `merchant line ${i}`, 1_790_000_000 + i)) });

  it('pages through all parts when there are more than 500', async () => {
    const fake = new FakeIntercom({ conversations: [big(1234)] });
    const deps = fakeDeps(fake, NOW);
    const result = await fetchFullConversation(deps.client, 'big');
    const parts = result.conv.conversation_parts!.conversation_parts!;
    expect(parts).toHaveLength(1234);
    expect(new Set(parts.map((p) => p.id)).size).toBe(1234);
    expect(parts[0]!.body).toBe('merchant line 0');
    expect(result.partsTruncated).toBe(false);
    expect(fake.count('GET /conversations/big')).toBe(4); // default + 3 pages of 500
  });

  it('does not page small conversations', async () => {
    const fake = new FakeIntercom({ conversations: [big(12)] });
    const result = await fetchFullConversation(fakeDeps(fake, NOW).client, 'big');
    expect(result.pagesFetched).toBe(1);
    expect(fake.count('GET /conversations/big')).toBe(1);
    expect(fake.log[0]).toContain('display_as=plaintext');
  });

  it('keeps the default response and flags truncation when paging is rejected with 400 or 422', async () => {
    for (const status of [400, 422]) {
      const fake = new FakeIntercom({ conversations: [big(700)], pagingStatus: status });
      const result = await fetchFullConversation(fakeDeps(fake, NOW).client, 'big');
      expect(result.partsTruncated).toBe(true);
      expect(result.conv.conversation_parts!.conversation_parts!).toHaveLength(500);
    }
  });
});
