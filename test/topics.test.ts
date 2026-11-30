import { describe, expect, it } from 'vitest';
import { type Db, openDb } from '../src/db/schema.js';
import { syncAppsToDb } from '../src/ingest/apps.js';
import { processConversation, upsertConversation } from '../src/ingest/pipeline.js';
import { center, chooseK, fitClusters, kmeans, meanVector, normalize } from '../src/topics/cluster.js';
import { type Embedder, fromInt8, requestText, toInt8 } from '../src/topics/embed.js';
import { fallbackTitle, type NameFn, nameTopics, namingPayload } from '../src/topics/name.js';
import { assignAndDiscover, computeTopicPhrases, embedPending, fitTopics, topicCoverage } from '../src/topics/store.js';
import { appsConfig, conv, ctx, lists } from './fixtures.js';

const NOW = 1_795_000_000;
const DAY = 86400;

/**
 * A stand-in for the real model: words map to "meaning" dimensions through a small synonym table,
 * across English and German, plus a little per-text noise. It tests the topic machinery (fitting,
 * stable ids, assignment, discovery), not the quality of a real embedding model.
 */
const CONCEPTS: Record<string, string[]> = {
  billing: ['charged', 'twice', 'double', 'billing', 'billed', 'refund', 'payment', 'doppelt', 'abgebucht', 'erstatten', 'zahlung', 'invoice'],
  sizechart: ['size', 'chart', 'popup', 'showing', 'sizing', 'measurements', 'grossentabelle'],
  tickets: ['ticket', 'tickets', 'variant', 'variants', 'custom', 'field', 'fields', 'attendee', 'varianten'],
  preorder: ['preorder', 'badge', 'button', 'restock', 'inventory'],
  theme: ['theme', 'dawn', 'layout', 'css', 'broken', 'alignment'],
};
const DIMS = 16;
const fakeEmbedder: Embedder = {
  model: 'fake-concepts',
  dims: DIMS,
  async embed(texts: string[]) {
    return texts.map((text) => {
      const v = new Float32Array(DIMS);
      const words = text.toLowerCase().match(/[a-z]+/g) ?? [];
      Object.values(CONCEPTS).forEach((syn, c) => {
        for (const w of words) if (syn.includes(w)) v[c] = v[c]! + 1;
      });
      // every text shares a common direction, like real sentence embeddings do
      v[DIMS - 1] = 2;
      let h = 0;
      for (const ch of text) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
      v[5 + (h % 8)] = v[5 + (h % 8)]! + 0.15;
      return normalize(v);
    });
  },
};

const SENTENCES: Record<string, string[]> = {
  billing: ['I was charged twice this month, please refund one payment', 'There is a double billing on my invoice, I need a refund', 'Mir wurde der Betrag doppelt abgebucht, bitte eine Zahlung erstatten', 'Why was I billed twice? Refund the second payment'],
  sizechart: ['The size chart popup is not showing on my product page', 'My sizing chart measurements are not showing', 'Size chart popup stopped showing after the update'],
  tickets: ['How do I add a custom field to a ticket variant', 'Ticket variants and custom fields for each attendee', 'Wie kann ich Ticket Varianten und custom field anlegen'],
};

function seed(): Db {
  const db = openDb(':memory:');
  syncAppsToDb(db, appsConfig);
  let id = 0;
  const add = (topic: string, i: number, brand: string, weeksAgo: number) => {
    id += 1;
    const body = `${SENTENCES[topic]![i % SENTENCES[topic]!.length]} (case ${String.fromCharCode(97 + (id % 26))}${String.fromCharCode(97 + ((id * 7) % 26))})`;
    upsertConversation(db, processConversation(conv({ id: `t${id}`, at: NOW - weeksAgo * 7 * DAY, sourceBody: body, brand, url: null, contactId: `c${id}`, externalId: `shop${id}.myshopify.com` }), null, ctx()));
  };
  for (let i = 0; i < 30; i++) add('billing', i, 'Kiwi Size Chart & Recommender', 2 + (i % 10));
  for (let i = 0; i < 30; i++) add('sizechart', i, 'Kiwi Size Chart & Recommender', 2 + (i % 10));
  for (let i = 0; i < 30; i++) add('tickets', i, 'Evey Events & Tickets', 2 + (i % 10));
  return db;
}

const topicOf = (db: Db, like: string) =>
  (db.prepare('SELECT DISTINCT c.topic_id AS t FROM conversations c JOIN messages m ON m.conversation_id = c.id WHERE m.text LIKE ? ORDER BY t').all(like) as Array<{ t: number | null }>).map((r) => r.t);

describe('clustering maths', () => {
  it('centering removes the shared direction and k-means separates groups', () => {
    const a = Array.from({ length: 20 }, (_, i) => normalize(Float32Array.from([1, 0.05 * (i % 3), 0, 3])));
    const b = Array.from({ length: 20 }, (_, i) => normalize(Float32Array.from([0, 1, 0.05 * (i % 3), 3])));
    const all = [...a, ...b];
    const mean = meanVector(all);
    const centered = all.map((v) => center(v, mean));
    const km = kmeans(centered, 2);
    expect(new Set(km.assign.slice(0, 20)).size).toBe(1);
    expect(new Set(km.assign.slice(20)).size).toBe(1);
    expect(km.assign[0]).not.toBe(km.assign[20]);
    // asking for too many clusters still ends in two topics, because near-identical centres merge
    const clusters = fitClusters(centered, { k: 8, minSize: 3 });
    expect(clusters).toHaveLength(2);
    expect(clusters.map((c) => c.members.length)).toEqual([20, 20]);
    expect(chooseK(10000)).toBe(130);
    expect(chooseK(20)).toBe(2);
  });
  it('int8 storage keeps direction', () => {
    const v = normalize(Float32Array.from([0.3, -0.7, 0.2, 0.61]));
    const back = fromInt8(toInt8(v));
    let d = 0;
    for (let i = 0; i < v.length; i++) d += v[i]! * back[i]!;
    expect(d).toBeGreaterThan(0.999);
  });
  it('the request text is the opening message, extended only when it is short', () => {
    expect(requestText(['short', 'more detail here', 'third', 'fourth'])).toBe('short\nmore detail here\nthird');
    const long = 'x'.repeat(500);
    expect(requestText([long, 'ignored follow up'])).toBe(long);
    expect(requestText(['y'.repeat(3000)]).length).toBe(1200);
  });
});

describe('topics', () => {
  it('paraphrases in English and German land in one topic, unrelated requests stay apart', async () => {
    const db = seed();
    const embedded = await embedPending(db, fakeEmbedder);
    expect(embedded).toMatchObject({ embedded: 90, total: 90 });
    const fit = fitTopics(db, fakeEmbedder.model, NOW);
    expect(fit.apps.kiwi).toMatchObject({ conversations: 60, topics: 2, assigned: 60 });
    expect(fit.apps.evey).toMatchObject({ conversations: 30, topics: 1 });

    const billing = topicOf(db, '%charged twice%');
    expect(billing).toHaveLength(1);
    expect(topicOf(db, '%double billing%')).toEqual(billing);
    expect(topicOf(db, '%doppelt abgebucht%')).toEqual(billing); // German, same meaning
    const size = topicOf(db, '%size chart popup%');
    expect(size).toHaveLength(1);
    expect(size).not.toEqual(billing);
    expect(topicOf(db, '%custom field%')).not.toEqual(billing);
    expect(topicCoverage(db)).toMatchObject({ conversations: 90, withTopic: 90, topics: 3 });
  });

  it('topics keep their id: new requests join, and a genuinely new subject becomes a new topic', async () => {
    const db = seed();
    await embedPending(db, fakeEmbedder);
    fitTopics(db, fakeEmbedder.model, NOW);
    const billing = topicOf(db, '%charged twice%')[0]!;
    const before = db.prepare('SELECT id, size FROM topics ORDER BY id').all() as Array<{ id: number; size: number }>;

    const add = (id: string, body: string, brand = 'Kiwi Size Chart & Recommender') =>
      upsertConversation(db, processConversation(conv({ id, at: NOW - 3 * DAY, sourceBody: body, brand, url: null, contactId: `n${id}`, externalId: `new${id}.myshopify.com` }), null, ctx()));
    add('n1', 'Refund please, my invoice shows I was billed twice');
    for (let i = 0; i < 30; i++) add(`th${i}`, `The dawn theme layout is broken after install, css alignment is off (${String.fromCharCode(97 + (i % 26))}${String.fromCharCode(97 + ((i * 5) % 26))})`);
    expect((await embedPending(db, fakeEmbedder)).embedded).toBe(31);
    const result = assignAndDiscover(db, fakeEmbedder.model, NOW);
    expect(result.assigned).toBe(1);
    expect(result.newTopics).toBe(1);

    expect((db.prepare("SELECT topic_id AS t FROM conversations WHERE id = 'n1'").get() as { t: number }).t).toBe(billing);
    const after = db.prepare('SELECT id, size FROM topics ORDER BY id').all() as Array<{ id: number; size: number }>;
    expect(after.slice(0, before.length).map((t) => t.id)).toEqual(before.map((t) => t.id)); // ids unchanged
    expect(after.find((t) => t.id === billing)!.size).toBe(before.find((t) => t.id === billing)!.size + 1);
    expect(after).toHaveLength(before.length + 1);
    const theme = topicOf(db, '%dawn theme%');
    expect(theme).toHaveLength(1);
    expect(before.map((t) => t.id)).not.toContain(theme[0]);
    // running it again changes nothing
    expect(assignAndDiscover(db, fakeEmbedder.model, NOW)).toMatchObject({ assigned: 0, newTopics: 0 });
    // a second embed pass finds nothing to do
    expect((await embedPending(db, fakeEmbedder)).embedded).toBe(0);
  });

  it('a one-off request that fits nowhere gets no topic', async () => {
    const db = seed();
    upsertConversation(db, processConversation(conv({ id: 'odd', at: NOW - DAY, sourceBody: 'preorder badge button restock inventory preorder badge', brand: 'Kiwi Size Chart & Recommender', url: null }), null, ctx()));
    await embedPending(db, fakeEmbedder);
    fitTopics(db, fakeEmbedder.model, NOW);
    assignAndDiscover(db, fakeEmbedder.model, NOW);
    expect((db.prepare("SELECT topic_id AS t FROM conversations WHERE id = 'odd'").get() as { t: number | null }).t).toBeNull();
  });

  it('naming sends only phrases, the app name, language codes and counts, and falls back without an API', async () => {
    const db = seed();
    await embedPending(db, fakeEmbedder);
    fitTopics(db, fakeEmbedder.model, NOW);
    computeTopicPhrases(db, lists);
    const appNames = new Map([['kiwi', 'Kiwi Size Chart & Recommender'], ['evey', 'Evey Events & Tickets']]);

    // No API: every topic still gets a readable phrase-based title.
    const offline = await nameTopics(db, appNames, { model: 'm', skipped: 'no key' }, NOW);
    expect(offline).toMatchObject({ fallback: 3, named: 0, sentTopics: 0, skipped: 'no key' });
    expect(db.prepare("SELECT COUNT(*) n FROM topics WHERE title IS NOT NULL AND title_source = 'phrases'").get()).toEqual({ n: 3 });

    const payloads: string[] = [];
    const fake: NameFn = async (topics) => {
      payloads.push(namingPayload(topics));
      return topics.map((x) => (x.phrases.some((p) => /refund|charged|billed/.test(p.phrase)) ? { title: 'Merchants charged twice and asking for refunds', label: 'billing' as const } : null));
    };
    const online = await nameTopics(db, appNames, { name: fake, model: 'test-model' }, NOW);
    expect(online.sentTopics).toBe(3);
    expect(online.named).toBe(1);
    const billing = db.prepare('SELECT title, label, title_source FROM topics WHERE id = ?').get(topicOf(db, '%charged twice%')[0]!);
    expect(billing).toEqual({ title: 'Merchants charged twice and asking for refunds', label: 'billing', title_source: 'claude:test-model' });
    expect(db.prepare("SELECT COUNT(*) n FROM topics WHERE title_source = 'phrases'").get()).toEqual({ n: 2 }); // unanswered ones keep the fallback

    // What went out: phrases with shares, app names, counts. No full sentence, shop, id or marker.
    const sent = payloads.join('\n');
    expect(sent).toMatch(/app: Kiwi Size Chart & Recommender\trequests: 30\tlanguages: en 100%\tphrases: /);
    for (const sentence of Object.values(SENTENCES).flat()) expect(sent).not.toContain(sentence);
    expect(sent).not.toMatch(/myshopify|shop\d|\[EMAIL\]|\[URL|case [a-z]{2}\)/);
    expect(Math.max(...sent.split(/[;\t]/).map((piece) => piece.trim().split(/\s+/).length))).toBeLessThanOrEqual(7);
    // a second run sends nothing for topics that already have an API title
    const again = await nameTopics(db, appNames, { name: fake, model: 'test-model' }, NOW);
    expect(again.sentTopics).toBe(2);
    expect(fallbackTitle([{ phrase: 'size chart' }, { phrase: 'not showing' }, { phrase: 'x' }])).toBe('size chart / not showing');
  });

  it('top phrases describe the topic and prefer multi-word phrases', async () => {
    const db = seed();
    await embedPending(db, fakeEmbedder);
    fitTopics(db, fakeEmbedder.model, NOW);
    expect(computeTopicPhrases(db, lists)).toBe(3);
    const phrases = (id: number) => (JSON.parse((db.prepare('SELECT phrases_json AS p FROM topics WHERE id = ?').get(id) as { p: string }).p) as Array<{ phrase: string; share: number }>).map((x) => x.phrase);
    const size = phrases(topicOf(db, '%size chart popup%')[0]!);
    expect(size.join(' | ')).toMatch(/size chart/);
    expect(size.every((x) => !/^(the|my|is|not|on)\b|\b(the|my|is|not|on)$/.test(x))).toBe(true);
    const billing = phrases(topicOf(db, '%charged twice%')[0]!);
    expect(billing.join(' | ')).toMatch(/refund|charged twice|billed twice/);
    expect(billing.join(' | ')).not.toMatch(/size chart/);
  });
});
