/// <reference lib="dom" />
// UI smoke test: real browser, real server, synthetic data. Run with `npm run test:ui`
// after `npm run build`. Screenshots land in test-results/ (gitignored).
import { mkdirSync } from 'node:fs';
import { chromium, type Page } from 'playwright';
import { runMovers } from '../../src/movers/run.js';
import { DEFAULT_PARAMS } from '../../src/movers/score.js';
import { buildApp } from '../../src/server/app.js';
import { moversRoutes } from '../../src/server/movers-routes.js';
import { runInsights } from '../../src/insights/build.js';
import { DEFAULT_INSIGHT_PARAMS, shiftWeek } from '../../src/insights/detect.js';
import { insightsRoutes } from '../../src/server/insights-routes.js';
import { meaningRoutes } from '../../src/server/meaning-routes.js';
import { DEMO_NOW, DEMO_WEEK, seedDemo, seedDemoTopics } from '../demo-seed.js';
import { lists } from '../fixtures.js';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`Assertion failed: ${message}`);
  console.log(`  ok  ${message}`);
}

async function main(): Promise<void> {
  mkdirSync('test-results', { recursive: true });
  const db = seedDemo();
  runMovers(db, lists, DEFAULT_PARAMS, { week: DEMO_WEEK, apps: ['kiwi', 'evey', 'preorder'], now: DEMO_NOW });
  seedDemoTopics(db);
  for (const week of [shiftWeek(DEMO_WEEK, -1), DEMO_WEEK]) runInsights({ db, week, params: DEFAULT_INSIGHT_PARAMS, model: 'none', now: DEMO_NOW });
  db.prepare("INSERT INTO sync_runs (kind, started_at, finished_at, status, stats_json) VALUES ('incremental', ?, ?, 'ok', '{}')").run(DEMO_NOW - 600, DEMO_NOW - 500);
  const app = buildApp({ db, intercomAppId: 'demoapp', minDenominator: 20, lists, webDir: 'web/dist', now: () => DEMO_NOW }, [moversRoutes, insightsRoutes(DEFAULT_INSIGHT_PARAMS), meaningRoutes('test-results')]);
  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  const browser = await chromium.launch();
  const errors: string[] = [];
  try {
    const context = await browser.newContext({ viewport: { width: 1360, height: 900 } });
    const page: Page = await context.newPage();
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));

    // ---- home ----
    await page.goto(address);
    await page.waitForSelector('[data-testid="insight"]');
    assert((await page.locator('[data-testid="brief"] li').count()) >= 3, 'the weekly brief has at least 3 points');
    const firstTitle = await page.locator('[data-testid="insights"] [data-testid="insight"] h3').first().innerText();
    assert(firstTitle === 'Checkout errors at payment', `the planted issue leads the insights (${firstTitle})`);
    const titles = await page.locator('[data-testid="insight"] h3').allInnerTexts();
    assert(!titles.includes('Inventory sync failing'), 'a burst from one shop is not shown as an insight');
    assert((await page.locator('[data-testid="hidden-insights"] summary').innerText()).match(/\((\d+)\)/)?.[1] !== '0', 'hidden insights are listed with a count');
    assert((await page.locator('[data-testid="insight"] .action').first().innerText()).startsWith('Suggested:'), 'each insight has a suggested action');
    assert(await page.locator('[data-testid="insight"] .conf').count(), 'each insight has a confidence level');
    await page.screenshot({ path: 'test-results/home.png', fullPage: true });

    // ---- feedback persists ----
    await page.locator('[data-testid="insight"]').first().locator('[data-testid="not-useful"]').click();
    await page.waitForFunction(() => document.querySelector('[data-testid="insight"] [data-testid="not-useful"]')?.className.includes('primary'));
    await page.reload();
    await page.waitForSelector('[data-testid="insight"]');
    assert((await page.locator('[data-testid="insight"]').first().locator('[data-testid="not-useful"]').getAttribute('class'))?.includes('primary'), 'feedback persists after reload');

    // ---- conversations behind an insight ----
    await page.locator('[data-testid="insight"]').first().locator('[data-testid="insight-conversations"]').click();
    await page.waitForSelector('[data-testid="drawer"] [data-testid="intercom-link"]');
    assert(/conversations from \d+ shops/.test(await page.locator('[data-testid="drawer"] [data-testid="matches-total"]').innerText()), 'an insight lists its conversations');
    await page.locator('[data-testid="drawer"] header button').click();

    // ---- an insight opens the chart with its theme line ----
    await page.locator('[data-testid="insight"]').first().locator('[data-testid="insight-chart"]').click();
    await page.waitForSelector('[data-testid="chart"] canvas');
    assert(new URL(page.url()).searchParams.get('themes') !== null, 'the chart opens with the theme as a line');
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="stats"] .stat').length === 1);
    await page.goBack();
    await page.waitForSelector('[data-testid="insight"]');

    // ---- the raw phrase table, collapsed by default ----
    assert((await page.locator('[data-section="rising"]').count()) === 0, 'the raw phrase table is collapsed by default');
    await page.locator('[data-testid="phrase-table"] summary').click();
    await page.waitForSelector('[data-section="rising"] tbody tr');
    for (const key of ['watchlist', 'rising', 'new', 'falling']) {
      assert(await page.locator(`[data-section="${key}"]`).count(), `home shows the ${key} section`);
    }
    assert((await page.locator('[data-section="rising"] tbody tr').first().getAttribute('data-gram')) === 'checkout error', 'the planted issue is the first Rising row');
    assert(await page.locator('[data-section="new"] tr[data-gram="apple pay button"]').count(), 'the planted new phrase is in New');
    assert((await page.locator('footer.status').innerText()).includes('conversations'), 'sync status footer is shown');

    // ---- pin and mute persist after reload ----
    await page.locator('tr[data-gram="checkout error"] [data-testid="row-pin"]').click();
    await page.waitForSelector('[data-section="watchlist"] tr[data-gram="checkout error"]');
    const muted = await page.locator('[data-section="falling"] tbody tr').first().getAttribute('data-gram');
    assert(muted, 'there is a Falling row to mute');
    await page.locator(`[data-section="falling"] tr[data-gram="${muted}"] [data-testid="row-mute"]`).click();
    await page.waitForFunction((g) => !document.querySelector(`[data-section="falling"] tr[data-gram="${g}"]`), muted);
    await page.reload();
    await page.locator('[data-testid="phrase-table"] summary').click();
    await page.waitForSelector('[data-section="rising"] tbody tr');
    assert(await page.locator('[data-section="watchlist"] tr[data-gram="checkout error"]').count(), 'pin persists after reload');
    assert((await page.locator(`[data-section="falling"] tr[data-gram="${muted}"]`).count()) === 0, 'mute persists after reload');
    await page.locator('[data-testid="hidden-link"]').click();
    await page.waitForSelector(`.hidden-list tr[data-gram="${muted}"]`);
    assert((await page.locator(`.hidden-list tr[data-gram="${muted}"]`).innerText()).includes('muted'), 'the muted phrase is listed under hidden with its reason');

    // ---- a row opens the chart view prefilled ----
    await page.locator('[data-section="rising"] tr[data-gram="checkout error"] a.phrase').click();
    await page.waitForSelector('[data-testid="chart"] canvas');
    assert(new URL(page.url()).pathname === '/chart', 'a feed row opens the chart view');
    assert((await page.locator('[data-testid="query"]').inputValue()) === '"checkout error"', 'the chart view is prefilled with the phrase');

    // ---- term group, then a query with two series and a grouped term ----
    await page.locator('[data-testid="groups-tool"] summary').click();
    await page.locator('[data-testid="group-name"]').fill('pay');
    await page.locator('[data-testid="group-terms"]').fill('apple pay button\ncheckout error');
    await page.locator('[data-testid="group-save"]').click();
    await page.waitForFunction(() => document.querySelector('[data-testid="groups-tool"] summary')?.textContent?.includes('(1)'));
    await page.locator('[data-testid="query"]').fill('#pay + shipping delay, size chart');
    await page.locator('[data-testid="query"]').press('Enter');
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="stats"] .stat').length === 2);
    await page.waitForSelector('[data-testid="chart"] canvas');
    assert((await page.locator('[data-testid="stats"] .stat').count()) === 2, 'two series are charted');
    const painted = await page.evaluate(() => {
      const canvas = document.querySelector('[data-testid="chart"] canvas') as HTMLCanvasElement;
      const data = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height).data;
      let n = 0;
      for (let i = 3; i < data.length; i += 4) if (data[i]! > 0) n += 1;
      return n;
    });
    assert(painted > 2000, `the chart canvas is drawn (${painted} painted pixels)`);

    // ---- an event marker ----
    await page.locator('[data-testid="events-tool"] summary').click();
    await page.locator('[data-testid="event-date"]').fill('2026-09-15');
    await page.locator('[data-testid="event-label"]').fill('Checkout release');
    await page.locator('[data-testid="event-add"]').click();
    await page.waitForFunction(() => document.querySelector('[data-testid="events-tool"] summary')?.textContent?.includes('(1)'));
    await page.waitForSelector('[data-testid="chart"] canvas');

    // ---- click a point: matches panel with Intercom links ----
    const target = await page.evaluate((week) => {
      const chart = (window as unknown as { __chart: { getOption(): { xAxis: Array<{ data: string[] }>; series: Array<{ data: Array<{ value: number | null }> }> }; convertToPixel(f: unknown, v: unknown): number[] } }).__chart;
      const option = chart.getOption();
      const index = option.xAxis[0]!.data.indexOf(week); // the planted week
      const value = option.series[0]!.data[index]!.value;
      const [x, y] = chart.convertToPixel({ seriesIndex: 0 }, [index, value]);
      const rect = document.querySelector('[data-testid="chart"]')!.getBoundingClientRect();
      return { x: rect.left + x!, y: rect.top + y!, bucket: option.xAxis[0]!.data[index]! };
    }, DEMO_WEEK);
    await page.mouse.click(target.x, target.y);
    await page.waitForSelector('[data-testid="panel"] [data-testid="intercom-link"]');
    const total = await page.locator('[data-testid="matches-total"]').innerText();
    assert(target.bucket === DEMO_WEEK && /^46 conversations/.test(total), `clicking a point lists its conversations (${total})`);
    const href = await page.locator('[data-testid="intercom-link"]').first().getAttribute('href');
    assert(/^https:\/\/app\.intercom\.com\/a\/apps\/demoapp\/conversations\/m\d+$/.test(href ?? ''), 'matches have Intercom links');
    assert(await page.locator('[data-testid="panel"] mark').count(), 'snippets highlight the match');
    assert(new URL(page.url()).searchParams.get('sel') === `0|${DEMO_WEEK}`, 'the selected point is in the URL');
    await page.screenshot({ path: 'test-results/chart.png' });

    // ---- the URL reproduces the view in a fresh browser session ----
    const shared = page.url();
    const fresh = await (await browser.newContext({ viewport: { width: 1360, height: 900 } })).newPage();
    await fresh.goto(shared);
    await fresh.waitForSelector('[data-testid="panel"] [data-testid="intercom-link"]');
    assert((await fresh.locator('[data-testid="query"]').inputValue()) === '#pay + shipping delay, size chart', 'a shared URL restores the query');
    assert((await fresh.locator('[data-testid="matches-total"]').innerText()) === total, 'a shared URL restores the matches panel');

    // ---- toggles ----
    await page.locator('[data-testid="metric"] [data-value="count"]').click();
    await page.waitForFunction(() => new URL(location.href).searchParams.get('metric') === 'count');
    await page.locator('[data-testid="countby"] [data-value="shops"]').click();
    await page.waitForFunction(() => new URL(location.href).searchParams.get('countBy') === 'shops');
    await page.locator('[data-testid="split"]').check();
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="stats"] .stat').length > 2);
    assert(true, 'count, count by shops and split by app all render');

    assert(errors.length === 0, `no browser errors${errors.length ? `: ${errors.join(' | ')}` : ''}`);

    // ---- a bad query shows a helpful error (the browser logs the expected 400) ----
    await page.locator('[data-testid="query"]').fill('refund,,');
    await page.locator('[data-testid="query"]').press('Enter');
    await page.waitForSelector('[data-testid="error"]');
    assert((await page.locator('[data-testid="error"]').innerText()).includes('Empty series'), 'invalid syntax shows a helpful message');

    console.log('\nUI smoke test passed');
  } finally {
    await browser.close();
    await app.close();
    db.close();
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.stack : err);
  process.exit(1);
});
