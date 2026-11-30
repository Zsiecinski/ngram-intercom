import { describe, expect, it } from 'vitest';
import type { Db } from '../src/db/schema.js';
import { weekOf } from '../src/ingest/pipeline.js';
import type { ConversationDetail } from '../src/intercom/types.js';
import { runBackfill } from '../src/sync/backfill.js';
import { enforceRetention, remap, runIncremental } from '../src/sync/incremental.js';
import { getState } from '../src/sync/runner.js';
import { FakeIntercom, fakeDeps } from './fake-intercom.js';
import { conv, part, user } from './fixtures.js';

const DAY = 86400;
const NOW = 1_795_000_000;

function corpus(): ConversationDetail[] {
  return Array.from({ length: 12 }, (_, i) =>
    conv({
      id: `c${i}`,
      at: NOW - (40 - i) * DAY,
      contactId: `contact-${i}`,
      externalId: `shop-${i}.myshopify.com`,
      sourceBody: i < 6 ? 'I was charged twice this month' : 'the popup is slow on mobile',
    }),
  );
}

const count = (db: Db, sql: string, ...args: unknown[]) => (db.prepare(sql).get(...args) as { n: number }).n;
const fts = (db: Db, q: string) => count(db, 'SELECT COUNT(*) n FROM messages_fts WHERE messages_fts MATCH ?', q);

async function seeded() {
  const fake = new FakeIntercom({ conversations: corpus() });
  let now = NOW;
  const deps = { ...fakeDeps(fake, NOW), now: () => now };
  await runBackfill(deps);
  return { fake, deps, tick: (s: number) => (now += s) };
}

describe('incremental sync', () => {
  it('a run with nothing new is a no-op, and so is the run after it', async () => {
    const { fake, deps, tick } = await seeded();
    const before = deps.db.prepare('SELECT id, updated_at, synced_at FROM conversations ORDER BY id').all();
    const ngramsBefore = count(deps.db, 'SELECT COUNT(*) n FROM ngram_weekly');
    tick(3600);
    const first = await runIncremental(deps);
    const fetches = fake.count('GET /conversations/c');
    tick(3600);
    const second = await runIncremental(deps);
    for (const r of [first, second]) {
      expect(r.queued).toBe(0);
      expect(r.processed).toBe(0);
      expect(r.changedWeeks).toEqual([]);
      expect(r.derived).toBeNull();
      expect(r.failedConversations).toEqual([]);
    }
    expect(fake.count('GET /conversations/c')).toBe(fetches); // no conversation was refetched
    expect(deps.db.prepare('SELECT id, updated_at, synced_at FROM conversations ORDER BY id').all()).toEqual(before);
    expect(count(deps.db, 'SELECT COUNT(*) n FROM ngram_weekly')).toBe(ngramsBefore);
    expect(deps.db.prepare("SELECT status FROM sync_runs WHERE kind = 'incremental' ORDER BY id").all()).toEqual([{ status: 'ok' }, { status: 'ok' }]);
  });

  it('picks up a conversation updated after the previous run and replaces its messages', async () => {
    const { fake, deps, tick } = await seeded();
    tick(3600);
    await runIncremental(deps);
    expect(fts(deps.db, 'wholesale')).toBe(0);

    const c3 = fake.conversations.get('c3')!;
    const at = NOW + 2 * 3600;
    c3.conversation_parts!.conversation_parts!.push(part('comment', user(), 'also the wholesale price list is missing', at));
    c3.source!.body = 'edited: charged twice and a broken invoice';
    c3.updated_at = at;
    tick(3 * 3600);
    const report = await runIncremental(deps);
    expect(report.queued).toBe(1);
    expect(report.changed).toBe(1);
    expect(report.changedWeeks).toEqual([weekOf(c3.created_at)]);
    expect(fts(deps.db, 'wholesale')).toBe(1);
    expect(fts(deps.db, 'invoice')).toBe(1);
    expect(count(deps.db, "SELECT COUNT(*) n FROM messages WHERE conversation_id = 'c3'")).toBe(2);
    expect(count(deps.db, 'SELECT COUNT(*) n FROM conversations')).toBe(12);
    expect(getState<{ updatedAt: number }>(deps.db, 'incremental')!.updatedAt).toBe(at);
  });

  it('honors redacted parts on refetch', async () => {
    const { fake, deps, tick } = await seeded();
    const c2 = fake.conversations.get('c2')!;
    c2.conversation_parts!.conversation_parts!.push(part('comment', user(), 'my secret banking detail', NOW + 100));
    c2.updated_at = NOW + 100;
    tick(600);
    await runIncremental(deps);
    expect(fts(deps.db, 'banking')).toBe(1);
    c2.conversation_parts!.conversation_parts!.at(-1)!.redacted = true;
    c2.updated_at = NOW + 900;
    tick(600);
    await runIncremental(deps);
    expect(fts(deps.db, 'banking')).toBe(0);
    expect(count(deps.db, "SELECT COUNT(*) n FROM messages WHERE text LIKE '%banking%'")).toBe(0);
  });

  it('purges conversations Intercom reports as deleted, and ones that return 404', async () => {
    const { fake, deps, tick } = await seeded();
    const totalBefore = deps.db.prepare("SELECT SUM(conversations) n FROM weekly_totals WHERE app_key = '*' AND segment = '*' AND lang = '*'").get();
    expect(totalBefore).toEqual({ n: 12 });
    fake.opts.deleted = ['c5', 'never-synced'];
    // c7 is updated but then vanishes before we can fetch it
    fake.conversations.get('c7')!.updated_at = NOW + 50;
    const original = fake.fetch;
    (fake as { fetch: typeof fetch }).fetch = original; // unchanged, the 404 comes from removing the detail below
    const c7 = fake.conversations.get('c7')!;
    fake.opts.broken = new Set();
    const search = fake.conversations;
    // keep c7 visible to search but make the detail call 404 by swapping the map during fetch
    fake.onRequest = (path) => {
      if (path === '/conversations/c7') search.delete('c7');
    };
    tick(600);
    const report = await runIncremental(deps);
    void c7;
    expect(report.deleted).toEqual({ checked: 2, purged: 1 });
    expect(report.notFound).toBe(1);
    expect(count(deps.db, "SELECT COUNT(*) n FROM conversations WHERE deleted = 1")).toBe(2);
    expect(count(deps.db, "SELECT COUNT(*) n FROM messages WHERE conversation_id IN ('c5', 'c7')")).toBe(0);
    expect(deps.db.prepare("SELECT SUM(conversations) n FROM weekly_totals WHERE app_key = '*' AND segment = '*' AND lang = '*'").get()).toEqual({ n: 10 });
  });

  it('enforces retention on rows and aggregates', async () => {
    const { deps } = await seeded();
    expect(count(deps.db, 'SELECT COUNT(*) n FROM conversations')).toBe(12);
    // pretend 13 months and 5 days have passed since the first six conversations
    const later = NOW - 34.5 * DAY + 13 * Math.round(30.44 * DAY);
    const result = enforceRetention(deps.db, 13, later);
    expect(result.removed).toBe(6);
    expect(count(deps.db, 'SELECT COUNT(*) n FROM conversations')).toBe(6);
    expect(count(deps.db, 'SELECT COUNT(*) n FROM messages')).toBe(6);
    expect(fts(deps.db, 'charged')).toBe(0);
    expect(fts(deps.db, 'popup')).toBe(6);
  });

  it('does not queue conversations older than the retention window', async () => {
    const { fake, deps, tick } = await seeded();
    const ancient = conv({ id: 'ancient', at: NOW - 500 * DAY, sourceBody: 'very old thread' });
    ancient.updated_at = NOW + 10;
    fake.conversations.set('ancient', ancient);
    tick(600);
    const report = await runIncremental(deps);
    expect(report.searched).toBeGreaterThan(0);
    expect(report.queued).toBe(0);
    expect(count(deps.db, "SELECT COUNT(*) n FROM conversations WHERE id = 'ancient'")).toBe(0);
  });

  it('remap reapplies edited app rules without calling Intercom', async () => {
    const { fake, deps } = await seeded();
    const calls = fake.log.length;
    expect(remap(deps)).toMatchObject({ conversations: 12, changed: 0 });
    const edited = { ...deps.apps, rules: [{ field: 'custom_attributes.Brand', match: 'regex' as const, pattern: 'kiwi', app: 'evey' }] };
    const result = remap({ ...deps, apps: edited });
    expect(result.changed).toBe(12);
    expect(count(deps.db, "SELECT COUNT(*) n FROM conversations WHERE app_key = 'evey'")).toBe(12);
    expect(deps.db.prepare("SELECT SUM(conversations) n FROM weekly_totals WHERE app_key = 'evey' AND segment = '*' AND lang = '*'").get()).toEqual({ n: 12 });
    expect(count(deps.db, "SELECT COUNT(*) n FROM weekly_totals WHERE app_key = 'kiwi'")).toBe(0);
    expect(fake.log.length).toBe(calls);
  });
});
