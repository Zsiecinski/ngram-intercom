// Screenshot of the review page at phone width, on demo data. Run: npx tsx test/ui/phone-review.ts
import { mkdirSync } from 'node:fs';
import { chromium } from 'playwright';
import { wordListsByLanguage } from '../../src/ingest/ngrams.js';
import { buildApp } from '../../src/server/app.js';
import { moversRoutes } from '../../src/server/movers-routes.js';
import { reviewRoutes } from '../../src/server/review-routes.js';
import { DEMO_NOW, seedDemo } from '../demo-seed.js';

const db = seedDemo();
const titles = ['Size chart not showing on product page', 'Tickets missing custom field values at checkout', 'Cancelling subscription', 'Unclear: short replies about the widget', 'Exporting size charts to CSV or Excel', 'Pre-order button text on sold out variants'];
const apps = ['kiwi', 'evey', 'kiwi', 'kiwi', 'kiwi', 'preorder'];
const ids = (db.prepare("SELECT id FROM conversations WHERE deleted = 0 AND kind = 'merchant_request' AND merchant_msg_count > 0 LIMIT 60").all() as Array<{ id: string }>).map((r) => r.id);
titles.forEach((title, i) => {
  db.prepare("INSERT INTO topics (id, app_key, centroid, radius, size, cohesion, first_week, last_week, title, label, title_source, phrases_json, created_at, updated_at) VALUES (?, ?, x'00', 0.3, ?, 0.54, '2025-12-01', '2026-10-19', ?, ?, 'phrases', ?, 0, 0)").run(i + 1, apps[i], 300 - i * 40, title, i % 2 ? 'how_to' : 'issue', JSON.stringify([{ phrase: 'size chart', share: 0.62 }, { phrase: 'not showing', share: 0.41 }, { phrase: 'product page', share: 0.33 }, { phrase: 'theme', share: 0.2 }, { phrase: 'mobile', share: 0.12 }]));
  for (const id of ids.slice(i * 10, i * 10 + 10)) db.prepare('UPDATE conversations SET topic_id = ?, topic_sim = 0.6 WHERE id = ?').run(i + 1, id);
});
mkdirSync('test-results', { recursive: true });
const lists = wordListsByLanguage('config');
const app = buildApp({ db, intercomAppId: 'demoapp', minDenominator: 20, lists, webDir: 'web/dist', now: () => DEMO_NOW }, [moversRoutes, reviewRoutes]);
const address = await app.listen({ host: '127.0.0.1', port: 0 });
const browser = await chromium.launch();
const page = await (await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 })).newPage();
await page.goto(`${address}/review`);
await page.waitForSelector('[data-review="topics"] .topic');
const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
console.log('horizontal overflow px:', overflow);
await page.screenshot({ path: 'test-results/review-phone.png' });
await page.locator('.topic').nth(1).scrollIntoViewIfNeeded();
await page.screenshot({ path: 'test-results/review-phone-2.png' });
await page.screenshot({ path: 'test-results/review-phone-full.png', fullPage: true });
await browser.close();
await app.close();
