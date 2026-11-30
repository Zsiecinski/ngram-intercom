// Screenshots of the home page on demo data: All tab and two app tabs, desktop and phone.
// Run after `npm run build`: npx tsx test/ui/shots.ts
import { mkdirSync } from 'node:fs';
import { chromium } from 'playwright';
import { runInsights } from '../../src/insights/build.js';
import { DEFAULT_INSIGHT_PARAMS, shiftWeek } from '../../src/insights/detect.js';
import { enrichInsights } from '../../src/insights/write.js';
import { runMovers } from '../../src/movers/run.js';
import { DEFAULT_PARAMS } from '../../src/movers/score.js';
import { buildApp } from '../../src/server/app.js';
import { insightsRoutes } from '../../src/server/insights-routes.js';
import { moversRoutes } from '../../src/server/movers-routes.js';
import { DEMO_NOW, DEMO_WEEK, seedDemo, seedDemoTopics } from '../demo-seed.js';
import { lists } from '../fixtures.js';

mkdirSync('test-results', { recursive: true });
const db = seedDemo();
runMovers(db, lists, DEFAULT_PARAMS, { week: DEMO_WEEK, apps: ['kiwi', 'evey', 'preorder'], now: DEMO_NOW });
seedDemoTopics(db);
for (const week of [shiftWeek(DEMO_WEEK, -1), DEMO_WEEK]) runInsights({ db, week, params: DEFAULT_INSIGHT_PARAMS, model: 'none', now: DEMO_NOW });
// Stand-in for the model, so the cards show the written text layout.
await enrichInsights(db, DEMO_WEEK, { model: 'demo', write: async () => ({ asking: 'Merchants report that checkout fails at the payment step, mostly on mobile, after the shopper picks a wallet payment. Several say it started without any change on their side.', cause: 'The failures follow an update to the payment step and only affect wallet payments.', article_verdict: 'no_article' as const, article_index: -1, article_note: 'An article would need to explain what to check when a wallet payment fails.', action: 'report_bug' as const, next_step: 'Reproduce a wallet payment on mobile and send engineering the failing step.', fin_gap: '', draft_title: '', draft_body: '' }) }, DEMO_NOW);
const app = buildApp({ db, intercomAppId: 'demoapp', minDenominator: 20, lists, webDir: 'web/dist', now: () => DEMO_NOW }, [moversRoutes, insightsRoutes(DEFAULT_INSIGHT_PARAMS)]);
const address = await app.listen({ host: '127.0.0.1', port: 0 });
const browser = await chromium.launch();
for (const [name, viewport] of [['desktop', { width: 1280, height: 900 }], ['phone', { width: 390, height: 844 }]] as const) {
  const page = await (await browser.newContext({ viewport, deviceScaleFactor: name === 'phone' ? 2 : 1 })).newPage();
  for (const tab of ['all', 'kiwi', 'evey']) {
    await page.goto(`${address}/${tab === 'all' ? '' : `?app=${tab}`}`);
    await page.waitForSelector('[data-testid="brief"] li');
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    console.log(name, tab, 'horizontal overflow px:', overflow, 'cards:', await page.locator('[data-testid="insight"]').count());
    await page.screenshot({ path: `test-results/home-${name}-${tab}.png`, fullPage: name === 'desktop' });
    if (tab === 'evey') {
      await page.goto(`${address}/chart?q=checkout%20error%2C%20size%20chart`);
      await page.waitForSelector('[data-testid="chart"] canvas');
      console.log(name, 'chart overflow px:', await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth));
      await page.screenshot({ path: `test-results/chart-${name}.png`, fullPage: true });
      await page.goto(`${address}/?app=evey`);
      await page.waitForSelector('[data-testid="insight"]');
    }
    if (tab === 'evey') await page.locator('[data-testid="insight"]').last().screenshot({ path: `test-results/card-${name}.png` });
  }
}
await browser.close();
await app.close();
