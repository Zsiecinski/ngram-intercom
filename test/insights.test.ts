import { describe, expect, it } from 'vitest';
import { openDb } from '../src/db/schema.js';
import { parseArticleUrl } from '../src/insights/articles.js';
import { ACTIONS, buildBrief, buildInsights, cxReasonText, eventsFor, runInsights, seedEvents } from '../src/insights/build.js';
import { binomialUpperTail, type Conv, DEFAULT_INSIGHT_PARAMS, detect, findRepeats, impactOf, shiftWeek, windows } from '../src/insights/detect.js';
import { groupTopics, noiseFromTitle, noiseLine, themePayload } from '../src/topics/themes.js';
import { checkBullets, checkSentences, enrichBriefs, enrichInsights, finish, MAX_EXCERPT_CHARS, MAX_EXCERPTS, type WriteInput, writePayload } from '../src/insights/write.js';
import { buildApp } from '../src/server/app.js';
import { insightsRoutes } from '../src/server/insights-routes.js';
import { askFloor, askRange } from '../src/server/ask-range.js';
import { briefMail, failureMail } from '../src/notify.js';
import { lists } from './fixtures.js';
import { DEMO_NOW, DEMO_WEEK, seedDemo, seedDemoTopics } from './demo-seed.js';

const p = DEFAULT_INSIGHT_PARAMS;
const WEEK = '2026-11-23';

function conv(i: number, week: string, over: Partial<Conv> = {}): Conv {
  return { id: `c${i}`, week, at: Date.parse(`${week}T00:00:00Z`) / 1000 + (i % 7) * 3600, app: 'kiwi', shop: `shop${i}`, contact: `ct${i}`, lang: 'en', segment: 'fin_resolved', rating: null, topic: 1, theme: 1, ...over };
}

/** 13 weeks of background (20 a week in theme 9) plus whatever the test adds. */
function background(): Conv[] {
  const out: Conv[] = [];
  let i = 0;
  for (const week of [...windows(WEEK, p).handlingBase, ...windows(WEEK, p).window]) {
    for (let k = 0; k < 20; k++) out.push(conv(i++, week, { theme: 9, topic: 9, id: `bg${i}`, shop: `bg${i}`, contact: `bg${i}`, segment: k % 2 ? 'fin_resolved' : 'fin_escalated', rating: k < 3 ? 5 : null }));
  }
  return [...new Map(out.map((c) => [c.id, c])).values()];
}

describe('ask range', () => {
  it('defaults to 90 days, takes a number from the page, and lets the question override both', () => {
    expect(askRange('what do merchants say about refunds?', undefined)).toEqual({ days: 90, topic: 'what do merchants say about refunds?', fromQuestion: false });
    expect(askRange('translations', 180)).toMatchObject({ days: 180, topic: 'translations' });
    expect(askRange('in the last 180 days translations', 30)).toEqual({ days: 180, topic: 'translations', fromQuestion: true });
    expect(askRange('refund complaints over the past 6 months', undefined)).toMatchObject({ days: 180, topic: 'refund complaints' });
    expect(askRange('What changed about CSV export in the last two weeks?', undefined)).toMatchObject({ days: 14, topic: 'What changed about CSV export ?' });
    expect(askRange('size chart not showing, last year', undefined)).toMatchObject({ days: 365, topic: 'size chart not showing,' });
    expect(askRange('last month: billing', undefined)).toMatchObject({ days: 30, topic: 'billing' });
  });

  it('sets the match cut-off from the middle of the closest matches, not from one near-copy of the question', () => {
    const usual = [0.46, 0.43, 0.41, 0.41, 0.4, 0.4, 0.4, 0.39, 0.38, 0.38, 0.3, 0.2];
    expect(askFloor(usual)).toBeCloseTo(0.28, 5);
    // Two requests that nearly repeat the question do not move the bar much.
    expect(askFloor([0.78, 0.775, ...usual])).toBeCloseTo(0.29, 5);
    expect(askFloor([])).toBe(0.25);
    expect(askFloor([0.3, 0.2])).toBe(0.25);
  });

  it('keeps the range inside 7 days to 2 years and ignores junk', () => {
    expect(askRange('refunds in the last 2 days', undefined).days).toBe(7);
    expect(askRange('refunds in the last 10 years', undefined).days).toBe(730);
    expect(askRange('refunds', 'abc').days).toBe(90);
    expect(askRange('refunds', -5).days).toBe(90);
    expect(askRange('refunds', 100000).days).toBe(730);
    expect(askRange('last 90 days', undefined)).toMatchObject({ days: 90, topic: 'last 90 days' });
    expect(askRange('the last message I sent was ignored', undefined)).toMatchObject({ days: 90, fromQuestion: false });
  });
});

describe('statistics', () => {
  it('computes exact binomial tails', () => {
    expect(binomialUpperTail(0, 10, 0.3)).toBe(1);
    expect(binomialUpperTail(11, 10, 0.3)).toBe(0);
    expect(binomialUpperTail(1, 1, 0.25)).toBeCloseTo(0.25, 10);
    expect(binomialUpperTail(8, 10, 0.5)).toBeCloseTo(56 / 1024, 10);
  });

  it('counts a later request from the same contact about the same theme as a repeat', () => {
    const a = conv(1, WEEK, { contact: 'x', at: 1000 });
    const b = conv(2, WEEK, { contact: 'x', at: 1000 + 5 * 86400 });
    const c = conv(3, WEEK, { contact: 'x', at: 1000 + 40 * 86400 });
    const other = conv(4, WEEK, { contact: 'x', theme: 2, at: 1000 + 86400 });
    expect([...findRepeats([a, b, c, other], 14)]).toEqual(['c2']);
  });
});

describe('detectors', () => {
  it('flags a theme that rises across many shops and ranks it above a one-shop burst', () => {
    const convs = background();
    for (let i = 0; i < 12; i++) convs.push(conv(1000 + i, WEEK));
    for (let i = 0; i < 12; i++) convs.push(conv(2000 + i, WEEK, { theme: 2, topic: 2, shop: 'loud-shop', contact: `l${i}` }));
    const found = detect(convs, WEEK, p);
    const rising = found.find((c) => c.key === 'theme:1')!;
    const loud = found.find((c) => c.key === 'theme:2')!;
    expect(rising.signals.map((s) => s.kind)).toContain('rising');
    expect(impactOf(rising, p).shops).toBe(12);
    expect(impactOf(loud, p)).toMatchObject({ shops: 1, concentrated: true });
    expect(impactOf(rising, p).impact).toBeGreaterThan(impactOf(loud, p).impact * 3);
  });

  it('flags a theme Intercom scores low far more often than the rest of the app', () => {
    const convs = background();
    const w = windows(WEEK, p);
    let i = 5000;
    // The app as a whole: 6 scored a week, one of them low.
    for (const week of [...w.handlingBase, ...w.window]) for (let k = 0; k < 6; k++) convs.push(conv(i++, week, { theme: 9, topic: 9, cx: k === 0 ? 3 : 5 }));
    // Theme 4: 4 a week over the window, 3 of them low. Theme 5: the same volume at the app's usual rate.
    for (const week of w.window) {
      for (let k = 0; k < 4; k++) convs.push(conv(i++, week, { theme: 4, topic: 4, cx: k < 3 ? 2 : 5, cxReasons: k < 3 ? JSON.stringify(k < 2 ? ['user_effort:high', 'answer_quality_bot:low'] : ['user_effort:high']) : null }));
      for (let k = 0; k < 6; k++) convs.push(conv(i++, week, { theme: 5, topic: 5, cx: k === 0 ? 3 : 4 }));
    }
    const found = detect(convs, WEEK, p);
    const low = found.find((c) => c.key === 'theme:4')!;
    expect(low.signals.map((s) => s.kind)).toContain('low_cx');
    expect(low.numbers.window).toMatchObject({ cxScored: 16, cxLow: 12, cxReasons: [{ reason: 'user_effort:high', n: 12 }, { reason: 'answer_quality_bot:low', n: 8 }] });
    expect(low.numbers.appBase).toMatchObject({ cxScored: 48, cxLow: 8 });
    expect(found.find((c) => c.key === 'theme:5')?.signals.map((s) => s.kind) ?? []).not.toContain('low_cx');
    expect(cxReasonText(low.numbers.window.cxReasons)).toBe(' Reasons Intercom gave most often on the low ones: the merchant had to work hard to get an answer (12), a poor answer from Fin (8).');
    expect(cxReasonText([{ reason: 'user_effort:low', n: 3 }])).toBe('');
  });

  it('does not flag a theme at its usual level', () => {
    const convs = background();
    expect(detect(convs, WEEK, p).filter((c) => c.level === 'theme')).toEqual([]);
  });

  it('flags Fin handing off far more than the app average, over four weeks', () => {
    const convs = background();
    for (const week of windows(WEEK, p).window) for (let i = 0; i < 4; i++) convs.push(conv(Number(week.slice(8)) * 100 + i, week, { theme: 3, topic: 3, segment: 'fin_escalated' }));
    for (const week of windows(WEEK, p).handlingBase) for (let i = 0; i < 4; i++) convs.push(conv(Number(week.replace(/-/g, '')) + i, week, { theme: 3, topic: 3, segment: 'fin_escalated' }));
    const c = detect(convs, WEEK, p).find((x) => x.key === 'theme:3')!;
    expect(c.signals.map((s) => s.kind)).toEqual(['fin_escalation']);
    expect(c.numbers.window).toMatchObject({ fin: 16, escalated: 16 });
  });

  it('flags a language whose share jumps, and a drop in app volume', () => {
    const convs = background().filter((c) => c.week !== WEEK);
    for (let i = 0; i < 8; i++) convs.push(conv(3000 + i, WEEK, { lang: 'de', theme: 9, topic: 9 }));
    const found = detect(convs, WEEK, p);
    expect(found.find((c) => c.key === 'lang:kiwi:de')!.signals[0]).toMatchObject({ kind: 'language_shift' });
    const volume = found.find((c) => c.key === 'app:kiwi:volume')!;
    expect(volume.numbers.week.n).toBe(8);
    expect(volume.signals[0]!.excess).toBeLessThan(0);
  });
});

describe('insights on the demo data', () => {
  const db = seedDemo();
  seedDemoTopics(db);
  const opts = { db, week: DEMO_WEEK, params: p, model: 'none', now: DEMO_NOW };

  it('leads with the planted issue, hides the one-shop burst, and gives every insight an action and confidence', () => {
    const { insights } = buildInsights(opts);
    const shown = insights.filter((i) => i.status === 'shown');
    expect(shown[0]!.title).toBe('Checkout errors at payment');
    expect(shown[0]!.data.what).toMatch(/^\d+ requests from \d+ shops this week\./);
    expect(new Set(shown.map((i) => i.key)).size).toBe(shown.length);
    for (const i of shown) {
      expect(Object.keys(ACTIONS)).toContain(i.action);
      expect(['high', 'medium', 'low']).toContain(i.confidence);
      expect(i.shops).toBeGreaterThanOrEqual(p.floorApp);
    }
    const burst = insights.find((i) => i.title === 'Inventory sync failing')!;
    expect(burst).toMatchObject({ status: 'hidden', reason: 'fewer than 3 shops' });
    expect(shown.some((i) => i.kind === 'new' && i.title === 'Apple Pay button missing')).toBe(true);
    expect(shown.some((i) => i.kind === 'falling' && i.title === 'Importing a CSV file')).toBe(true);
  });

  it('writes a brief of 3 to 6 points whose first number matches the stored conversations', () => {
    const { insights } = buildInsights(opts);
    const brief = buildBrief(db, DEMO_WEEK, 'all', insights, p);
    const total = (db.prepare("SELECT COUNT(*) AS n FROM conversations WHERE week = ? AND kind = 'merchant_request'").get(DEMO_WEEK) as { n: number }).n;
    expect(brief.conversations).toBe(total);
    expect(brief.bullets.length).toBeGreaterThanOrEqual(2);
    expect(brief.bullets.length).toBeLessThanOrEqual(6);
    expect(brief.bullets[0]).toContain(`${total} merchant requests`);
    expect(brief.perApp.map((a) => a.conversations).reduce((a, b) => a + b, 0)).toBe(total);
  });

  it('marks an insight as continuing when it was also shown the week before', () => {
    runInsights({ ...opts, week: shiftWeek(DEMO_WEEK, -1) });
    runInsights(opts);
    const rows = db.prepare("SELECT title, continuing FROM insights WHERE week = ? AND status = 'shown'").all(DEMO_WEEK) as Array<{ title: string; continuing: number }>;
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.find((r) => r.title === 'Checkout errors at payment')!.continuing).toBe(0);
  });
});

describe('calendar, articles, themes', () => {
  it('seeds Black Friday, Cyber Monday and the year end once', () => {
    const db = openDb(':memory:');
    expect(seedEvents(db, Date.UTC(2026, 10, 30) / 1000)).toBeGreaterThan(0);
    expect(seedEvents(db, Date.UTC(2026, 10, 30) / 1000)).toBe(0);
    expect(eventsFor(db, '2026-11-23', null).map((e) => `${e.label} ${e.date} ${e.when}`)).toEqual(['Black Friday 2026-11-27 this week', 'Cyber Monday 2026-11-30 next week']);
    expect(eventsFor(db, '2025-12-29', null).map((e) => e.label)).toEqual(['Year end holidays']);
  });

  it('reads the help center and locale from an article URL', () => {
    expect(parseArticleUrl('https://intercom.help/kiwi-sizing-chart/en/articles/134-do-you')).toEqual({ helpCenter: 'kiwi-sizing-chart', locale: 'en' });
    expect(parseArticleUrl(null)).toEqual({ helpCenter: null, locale: null });
  });

  it('groups close topics without chaining distant ones together', () => {
    const v = (x: number, y: number, z: number) => {
      const n = Math.hypot(x, y, z);
      return new Float32Array([x / n, y / n, z / n]);
    };
    const groups = groupTopics([{ id: 1, centroid: v(1, 0, 0), size: 10 }, { id: 2, centroid: v(0.95, 0.3, 0), size: 10 }, { id: 3, centroid: v(0, 1, 0), size: 10 }, { id: 4, centroid: v(0, 0, 1), size: 10 }], { joinSim: 0.6, maxThemes: 10, assignSim: 0.4 });
    expect(groups.map((g) => g.sort())).toEqual([[1, 2], [3], [4]]);
  });

  it('flags obvious noise from the title alone and sends only titles and phrases', () => {
    expect(noiseFromTitle('Auto-reply acknowledgements of received requests', 'filler')).toBe('automated');
    expect(noiseFromTitle('Guest post and content collaboration pitches', 'filler')).toBe('outreach');
    expect(noiseFromTitle('Requests to connect with a live agent', 'filler')).toBe('wants_human');
    expect(noiseFromTitle('Size chart not showing', 'issue')).toBe('request');
    expect(noiseLine('Business hours', JSON.stringify([{ phrase: 'business hours' }, { phrase: 'order 123456' }, { phrase: '[EMAIL]' }]))).toBe('Business hours | phrases: business hours');
    expect(themePayload([{ app: 'Kiwi', topics: [{ title: 'Size chart not showing', size: 12 }] }])).toBe('0\tapp: Kiwi\ttopics: Size chart not showing (12)');
  });
});

describe('model-written insight text', () => {
  const input: WriteInput = {
    app: 'Kiwi', title: 'Size chart not showing', tag: 'Rising', facts: ['12 requests from 12 shops this week.'],
    excerpts: Array.from({ length: 40 }, (_, i) => ({ lang: 'en', outcome: 'Fin resolved', text: `chart missing ${i} ${'x'.repeat(900)}` })),
    articles: [{ title: 'Why is my chart missing?', url: 'https://help.example/a', body: 'Check the app embed is on.' }],
    resolutions: [{ fin: 'Please check the embed.', agent: 'Open the theme editor, turn on the Kiwi app embed, then save. The chart shows after a refresh.' }],
    remarks: [],
  };

  it('sends at most 30 excerpts of 600 characters, the facts and the article text', () => {
    const payload = writePayload(input);
    const lines = payload.split('\n').filter((l) => /^\[\d+\] /.test(l));
    expect(lines.length).toBe(MAX_EXCERPTS);
    expect(Math.max(...lines.map((l) => l.replace(/^\[\d+\] \([^)]*\) /, '').length))).toBe(MAX_EXCERPT_CHARS);
    expect(payload).toContain('12 requests from 12 shops this week.');
    expect(payload).toContain('Check the app embed is on.');
  });

  it('drops sentences with numbers, quotes or redaction markers and keeps the rest', () => {
    expect(checkSentences('Merchants cannot see the chart on mobile. About 40 of them wrote in. It started after a theme update.', 2)).toEqual({ text: 'Merchants cannot see the chart on mobile. It started after a theme update.', dropped: 1 });
    expect(checkSentences('They wrote to [EMAIL] about it.').text).toBe('');
    expect(checkSentences('One said "it is gone".').text).toBe('');
    expect(checkSentences('Merchants on [URL:acme.myshopify.com] cannot load the chart.').text).toBe('');
    expect(checkSentences("They say 'the widget is blank' after installing.").text).toBe('');
    expect(checkSentences('It happened after twelve installs.').text).toBe('');
    expect(checkSentences("Merchants don't see the chart.").text).toBe("Merchants don't see the chart.");
    expect(checkSentences('The chart vanishes ' + String.fromCharCode(0x2014) + ' only on mobile').text).toBe('The chart vanishes, only on mobile.');
  });

  it('keeps only a real article and a listed action, and falls back when nothing usable is written', () => {
    const raw = { asking: 'Merchants cannot see the chart.', cause: '', article_verdict: 'answers' as const, article_index: 5, article_note: 'It explains the embed.', action: 'write_article' as const, next_step: 'Add a mobile section.', fin_gap: 'Agents gave the exact embed steps.', draft_title: 'Turn on the app embed', draft_body: 'Open the theme editor. Turn on the Kiwi app embed and save. Refresh the product page and the chart shows. If it still does not show, check the product is matched to a chart.' };
    expect(finish(raw, input, 'm')!.article).toMatchObject({ verdict: 'does_not_answer', title: null });
    expect(finish({ ...raw, article_index: 0 }, input, 'm')!.article).toMatchObject({ verdict: 'answers', title: 'Why is my chart missing?' });
    expect(finish({ ...raw, asking: 'There were 12 of them.' }, input, 'm')).toBeNull();
    expect(finish(raw, input, 'm')!.draft).toMatchObject({ title: 'Turn on the app embed' });
    expect(finish({ ...raw, draft_body: `${raw.draft_body} Write to [EMAIL].` }, input, 'm')!.draft).toBeNull();
    expect(finish(raw, { ...input, resolutions: [] }, 'm')!.draft).toBeNull();
    expect(writePayload(input)).toContain('Agent said: Open the theme editor');
    const leaky = writePayload({ ...input, excerpts: [{ lang: 'en', outcome: 'x', text: 'my shop is cool-store.myshopify.com see [URL:cool-store.myshopify.com] order 123456789' }] });
    expect(leaky).toContain('my shop is [SHOP] see [URL] order [NUMBER]');
    expect(leaky).not.toContain('cool-store');
  });

  it('writes once per insight, caches it, and replaces the article line with the verdict', async () => {
    const db = seedDemo();
    seedDemoTopics(db);
    runInsights({ db, week: DEMO_WEEK, params: p, model: 'none', now: DEMO_NOW });
    let calls = 0;
    const write = async () => {
      calls += 1;
      return { asking: 'Checkout fails at the payment step.', cause: 'It follows a payment app update.', article_verdict: 'no_article' as const, article_index: -1, article_note: 'An article should cover the payment step.', action: 'report_bug' as const, next_step: 'Reproduce the failure and file it.', fin_gap: '', draft_title: '', draft_body: '' };
    };
    const first = await enrichInsights(db, DEMO_WEEK, { write, model: 'm' }, DEMO_NOW);
    expect(first.written).toBe(calls);
    expect(first.written).toBeGreaterThan(0);
    runInsights({ db, week: DEMO_WEEK, params: p, model: 'none', now: DEMO_NOW });
    const second = await enrichInsights(db, DEMO_WEEK, { write, model: 'm' }, DEMO_NOW);
    expect(second).toMatchObject({ written: 0, cached: first.written });
    const row = db.prepare("SELECT data_json FROM insights WHERE week = ? AND title = 'Checkout errors at payment' LIMIT 1").get(DEMO_WEEK) as { data_json: string };
    const d = JSON.parse(row.data_json) as { written: { asking: string }; gap: { text: string; status: string } };
    expect(d.written.asking).toBe('Checkout fails at the payment step.');
    expect(d.gap).toMatchObject({ status: 'none', text: 'No help article is close to this. An article should cover the payment step.' });
  });

  it('keeps brief bullets only when every number comes from the facts, and falls back otherwise', async () => {
    const source = 'Facts:\n- 1,204 merchant requests from 160 shops, 21% below the 8-week average of 262.5.';
    expect(checkBullets(['Volume fell 21% to 1204 requests.', 'About 300 shops wrote in.', 'Review the export article.'], source)).toEqual({ bullets: ['Volume fell 21% to 1204 requests.', 'Review the export article.'], dropped: 1 });
    const db = seedDemo();
    seedDemoTopics(db);
    runInsights({ db, week: DEMO_WEEK, params: p, model: 'none', now: DEMO_NOW });
    const bad = await enrichBriefs(db, DEMO_WEEK, { model: 'm', write: async () => ['There were 99999 requests.', 'Fine.', 'Also fine.'] }, DEMO_NOW);
    expect(bad).toMatchObject({ written: 0, bulletsDropped: bad.kept });
    const good = await enrichBriefs(db, DEMO_WEEK, { model: 'm', write: async () => ['Checkout errors are rising.', 'Send engineering a reproduction.', 'Volume is above usual.'] }, DEMO_NOW);
    expect(good.written).toBeGreaterThan(0);
    const brief = JSON.parse((db.prepare("SELECT data_json FROM briefs WHERE week = ? AND app_key = 'all'").get(DEMO_WEEK) as { data_json: string }).data_json) as { written: string[]; bullets: string[] };
    expect(brief.written).toEqual(['Checkout errors are rising.', 'Send engineering a reproduction.', 'Volume is above usual.']);
    expect(brief.bullets.length).toBeGreaterThan(0);
  });
});

describe('feedback', () => {
  it('lowers and then hides an insight that keeps being marked not useful', async () => {
    const db = seedDemo();
    seedDemoTopics(db);
    runInsights({ db, week: DEMO_WEEK, params: p, model: 'none', now: DEMO_NOW });
    const app = buildApp({ db, intercomAppId: 'x', minDenominator: 20, lists, now: () => DEMO_NOW }, [insightsRoutes(p)]);
    const feed = async () => (await app.inject({ url: `/api/insights?week=${DEMO_WEEK}&app=kiwi` })).json() as { insights: Array<{ key: string; title: string }>; hidden: Array<{ key: string; reason: string }> };
    const before = await feed();
    const top = before.insights[0]!;
    const mark = db.prepare('INSERT INTO insight_feedback (week, key, useful, reason, created_at) VALUES (?, ?, 0, NULL, 0)');
    mark.run(shiftWeek(DEMO_WEEK, -1), top.key);
    expect((await feed()).insights.map((i) => i.key)).toContain(top.key);
    mark.run(shiftWeek(DEMO_WEEK, -2), top.key);
    const after = await feed();
    expect(after.insights.map((i) => i.key)).not.toContain(top.key);
    expect(after.hidden.find((x) => x.key === top.key)!.reason).toBe('you marked it not useful 2 times');
    await app.close();
  }, 30000);

  it('moves a handled insight out of the list and tracks its numbers, and the brief mail carries no merchant text', async () => {
    const db = seedDemo();
    seedDemoTopics(db);
    for (const week of [shiftWeek(DEMO_WEEK, -1), DEMO_WEEK]) runInsights({ db, week, params: p, model: 'none', now: DEMO_NOW });
    const app = buildApp({ db, intercomAppId: 'x', minDenominator: 20, lists, now: () => DEMO_NOW }, [insightsRoutes(p)]);
    const get = async (week: string) => (await app.inject({ url: `/api/insights?week=${week}&app=kiwi` })).json() as { insights: Array<{ key: string }>; continuing: Array<{ key: string }>; handled: Array<{ key: string; then: { perWeek: number }; now: { perWeek: number } | null }> };
    const prev = shiftWeek(DEMO_WEEK, -1);
    const target = (await get(DEMO_WEEK)).insights[0]!.key;
    const post = (body: unknown) => app.inject({ method: 'POST', url: '/api/insights/handled', headers: { 'content-type': 'application/json' }, payload: JSON.stringify(body) });
    expect((await post({ week: DEMO_WEEK, key: target, handled: true })).statusCode).toBe(200);
    const same = await get(DEMO_WEEK);
    expect([...same.insights, ...same.continuing].map((i) => i.key)).not.toContain(target);
    expect(same.handled).toMatchObject([{ key: target, now: null }]);
    // Marked a week earlier, the current week shows then and now.
    db.prepare('UPDATE insight_handled SET week = ?').run(prev);
    const later = (await get(DEMO_WEEK)).handled[0]!;
    expect(later.now!.perWeek).toBeGreaterThan(0);
    expect(later.then.perWeek).toBeGreaterThan(0);
    const mail = briefMail(db, DEMO_WEEK, { to: 'a@example.com', from: 'b@example.com', smtpUrl: 'smtp://127.0.0.1:25', publicUrl: 'https://ngram.example.com' })!;
    expect(mail.subject).toBe('Support brief: Oct 19 to Oct 25');
    expect(mail.text).toContain('merchant requests');
    expect(mail.text).toContain(`https://ngram.example.com/?week=${DEMO_WEEK}`);
    expect(mail.text).not.toMatch(/topic\d+ detail\d+/); // the demo message bodies
    expect(failureMail(db, 'ngram-sync.service', { to: 'a@example.com', from: 'b@example.com', smtpUrl: '', publicUrl: '' }).subject).toBe('ngram: ngram-sync.service failed');
    await post({ week: DEMO_WEEK, key: target, handled: false });
    expect((await get(DEMO_WEEK)).handled).toEqual([]);
    // Marked as expected: gone from the lists and the mail until undone, in every later week too.
    const mark = (expected: boolean) => app.inject({ method: 'POST', url: '/api/insights/expected', headers: { 'content-type': 'application/json' }, payload: JSON.stringify({ week: DEMO_WEEK, key: target, expected }) });
    const title = ((await app.inject({ url: `/api/insights?week=${DEMO_WEEK}&app=kiwi` })).json() as { insights: Array<{ key: string; title: string }> }).insights.find((i) => i.key === target)!.title;
    expect((await mark(true)).statusCode).toBe(200);
    const gone = (await app.inject({ url: `/api/insights?week=${DEMO_WEEK}&app=kiwi` })).json() as { insights: Array<{ key: string }>; hidden: Array<{ key: string; reason: string; expected: boolean }> };
    expect(gone.insights.map((i) => i.key)).not.toContain(target);
    expect(gone.hidden.find((x) => x.key === target)).toMatchObject({ expected: true, reason: 'you marked it as expected' });
    expect(briefMail(db, DEMO_WEEK, { to: 'a@example.com', from: 'b@example.com', smtpUrl: '', publicUrl: '' })!.text).not.toContain(`- ${title} (Kiwi`);
    await mark(false);
    expect(((await app.inject({ url: `/api/insights?week=${DEMO_WEEK}&app=kiwi` })).json() as { insights: Array<{ key: string }> }).insights.map((i) => i.key)).toContain(target);
    await app.close();
  }, 30000);
});
