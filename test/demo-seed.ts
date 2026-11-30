// A synthetic 13 week dataset with planted patterns, shared by the movers tests and the UI smoke test.
import { type Db, openDb } from '../src/db/schema.js';
import { rebuildNgramWeekly, rebuildWeeklyTotals } from '../src/ingest/aggregate.js';
import { syncAppsToDb } from '../src/ingest/apps.js';
import { processConversation, upsertConversation } from '../src/ingest/pipeline.js';
import { trailingWeeks } from '../src/movers/run.js';
import { appsConfig, conv, ctx, lists } from './fixtures.js';

/** A Monday: the "current" week under test. */
export const DEMO_WEEK = '2026-10-19';
/** Wednesday of the following week. */
export const DEMO_NOW = Date.UTC(2026, 9, 28) / 1000;
const WEEK = DEMO_WEEK;

export function seedDemo(): Db {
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

/** The planted phrases as named topics, one theme each, so the insight feed has something to show. */
export const DEMO_TOPICS: Array<{ phrase: string; title: string; label: string }> = [
  { phrase: 'checkout error', title: 'Checkout errors at payment', label: 'issue' },
  { phrase: 'shipping delay', title: 'Shipping delay questions', label: 'how_to' },
  { phrase: 'inventory sync failed', title: 'Inventory sync failing', label: 'issue' },
  { phrase: 'import csv', title: 'Importing a CSV file', label: 'how_to' },
  { phrase: 'apple pay button', title: 'Apple Pay button missing', label: 'issue' },
  { phrase: 'the size chart', title: 'Size chart questions', label: 'how_to' },
];

export function seedDemoTopics(db: Db): void {
  const apps = (db.prepare('SELECT DISTINCT app_key FROM conversations').all() as Array<{ app_key: string }>).map((r) => r.app_key);
  const vec = Buffer.from(new Float32Array(4).buffer);
  db.transaction(() => {
    for (const app of apps) {
      for (const t of DEMO_TOPICS) {
        const ids = (db.prepare("SELECT DISTINCT c.id FROM conversations c JOIN messages m ON m.conversation_id = c.id WHERE c.app_key = ? AND m.text LIKE ?").all(app, `%${t.phrase}%`) as Array<{ id: string }>).map((r) => r.id);
        if (ids.length < 3) continue;
        const theme = Number(db.prepare("INSERT INTO themes (app_key, centroid, title, label, title_source, created_at, updated_at) VALUES (?, ?, ?, ?, 'claude:test', 0, 0)").run(app, vec, t.title, t.label).lastInsertRowid);
        const topic = Number(db.prepare("INSERT INTO topics (app_key, centroid, radius, size, cohesion, title, label, title_source, noise, theme_id, created_at, updated_at) VALUES (?, ?, 0.3, ?, 0.6, ?, ?, 'claude:test', 'request', ?, 0, 0)").run(app, vec, ids.length, t.title, t.label, theme).lastInsertRowid);
        for (const id of ids) db.prepare('UPDATE conversations SET topic_id = ?, topic_sim = 0.6 WHERE id = ?').run(topic, id);
      }
    }
    db.prepare('UPDATE topics SET first_week = (SELECT MIN(week) FROM conversations c WHERE c.topic_id = topics.id), last_week = (SELECT MAX(week) FROM conversations c WHERE c.topic_id = topics.id)').run();
  })();
}
