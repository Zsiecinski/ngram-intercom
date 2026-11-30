import { beforeAll, describe, expect, it } from 'vitest';
import { type Db, openDb } from '../src/db/schema.js';
import { rebuildNgramWeekly, rebuildWeeklyTotals } from '../src/ingest/aggregate.js';
import { syncAppsToDb } from '../src/ingest/apps.js';
import { processConversation, upsertConversation } from '../src/ingest/pipeline.js';
import { wordListsByLanguage } from '../src/ingest/ngrams.js';
import { computeMovers, feedLanguages, loadLanguageContext, runMovers, trailingWeeks } from '../src/movers/run.js';
import { DEFAULT_PARAMS, poissonLowerTail } from '../src/movers/score.js';
import { buildApp } from '../src/server/app.js';
import { moversRoutes } from '../src/server/movers-routes.js';
import { appsConfig, conv, ctx, lists } from './fixtures.js';

const WEEK = '2026-10-19';
const NOW = Date.UTC(2026, 9, 28) / 1000;
const P = DEFAULT_PARAMS;

// German function words that are NOT in the shipped stopword list: they must be learned from data.
const GERMAN_FUNCTION = ['den', 'eine', 'ich', 'habe', 'zu', 'fur', 'wir', 'bei', 'mit', 'kann'];
const NOUNS = ['veranstaltung', 'bestellung', 'kunde', 'rechnung', 'einstellung', 'seite', 'farbe', 'tabelle', 'produkt', 'gutschein', 'lieferung', 'konto', 'vorlage', 'sprache', 'anzeige', 'zahlung', 'export', 'bericht', 'kalender', 'formular', 'adresse', 'schrift', 'kategorie', 'liste', 'nachricht', 'termin', 'rabatt', 'variante', 'bild', 'knopf'];

/**
 * English stays flat. German runs at 6 conversations a week, then triples to 18 in the last week
 * with exactly the same mix of topics: only the volume changes. `topic` adds a planted German topic.
 */
function seed(opts: { germanTopic?: boolean } = {}): Db {
  const db = openDb(':memory:');
  syncAppsToDb(db, appsConfig);
  let state = 4242;
  const rand = () => ((state = (state * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const pick = <T>(xs: T[]) => xs[Math.floor(rand() * xs.length)]!;
  let id = 0;
  const add = (week: string, body: string, language: string) => {
    id += 1;
    const at = Date.parse(`${week}T00:00:00Z`) / 1000 + Math.floor(rand() * 6 * 86400) + 3600;
    upsertConversation(db, processConversation(conv({ id: `l${id}`, at, sourceBody: body, brand: 'Evey Events & Tickets', url: null, contactId: `ct${id}`, externalId: `shop${id}.myshopify.com`, attrs: { Language: language } }), null, ctx()));
  };
  const german = () => `ich habe eine frage zu den ${pick(NOUNS)} fur die ${pick(NOUNS)}, wir kann das bei der ${pick(NOUNS)} mit ${pick(NOUNS)} nicht finden`;
  for (const week of [...trailingWeeks(WEEK, 12), WEEK]) {
    const current = week === WEEK;
    for (let i = 0; i < 80; i++) add(week, `topic${Math.floor(rand() * 900)} detail${Math.floor(rand() * 900)} about my event page widget${Math.floor(rand() * 900)}`, 'English');
    for (let i = 0; i < (current ? 18 : 6); i++) add(week, german(), 'German');
    if (opts.germanTopic && current) for (let i = 0; i < 7; i++) add(week, `${german()} ticket varianten fehlen`, 'German');
  }
  rebuildWeeklyTotals(db);
  rebuildNgramWeekly(db, lists);
  return db;
}

describe('language-aware scoring', () => {
  let db: Db;
  beforeAll(() => {
    db = seed();
  });

  it('counts phrases and totals per language', () => {
    const total = (lang: string) => (db.prepare("SELECT conversations n FROM weekly_totals WHERE week = ? AND app_key = '*' AND segment = '*' AND lang = ?").get(WEEK, lang) as { n: number }).n;
    expect([total('en'), total('de'), total('*')]).toEqual([80, 18, 98]);
    expect(db.prepare("SELECT COUNT(*) n FROM ngram_weekly WHERE gram = 'den' AND lang = 'en'").get()).toEqual({ n: 0 });
    expect((db.prepare("SELECT conv_count n FROM ngram_weekly WHERE gram = 'den' AND lang = 'de' AND app_key = '*' AND week = ?").get(WEEK) as { n: number }).n).toBe(18);
    expect(feedLanguages(db, WEEK, P)).toEqual(['en', 'de']);
  });

  it('learns function words from the data, not from a shipped list', () => {
    for (const w of ['den', 'eine']) expect(lists.stopwords.has(w), `${w} is not shipped`).toBe(false);
    const de = loadLanguageContext(db, trailingWeeks(WEEK, 12), 'de', P);
    for (const w of GERMAN_FUNCTION) expect(de.functionWords.has(w), w).toBe(true);
    expect(de.functionWords.has('veranstaltung')).toBe(false);
    const en = loadLanguageContext(db, trailingWeeks(WEEK, 12), 'en', P);
    expect(en.functionWords.has('den')).toBe(false);
    // shipped stopwords such as "about" are never counted, so learning only adds what the list lacks
    expect(en.functionWords.has('event')).toBe(true);
  });

  it('German volume tripling with no topic change ranks zero German function words', () => {
    const de = computeMovers(db, WEEK, '*', 'de', lists, P);
    expect(de.enoughHistory).toBe(true);
    const ranked = [...de.lists.rising, ...de.lists.new].map((r) => r.gram);
    for (const w of GERMAN_FUNCTION) expect(ranked.filter((g) => g.split(' ').includes(w)), w).toEqual([]);
    expect(ranked).toEqual([]); // the share of every phrase among German conversations is unchanged
    // and nothing German can appear on the English feed
    const en = computeMovers(db, WEEK, '*', 'en', lists, P);
    const english = [...en.lists.rising, ...en.lists.new, ...en.hidden].map((r) => r.gram).join(' ');
    for (const w of ['den', 'eine', 'habe', 'frage']) expect(english.split(' ')).not.toContain(w);
  });

  it('a real German topic still ranks, on the German feed only, without function-word fragments', () => {
    const withTopic = seed({ germanTopic: true });
    const stored = runMovers(withTopic, lists, P, { week: WEEK, apps: ['evey'], now: NOW });
    expect(stored.langs).toEqual(['en', 'de']);
    const de = computeMovers(withTopic, WEEK, 'evey', 'de', lists, P);
    const ranked = [...de.lists.rising, ...de.lists.new].map((r) => r.gram);
    expect(ranked).toContain('ticket varianten fehlen');
    for (const g of ranked) {
      const tokens = g.split(' ');
      expect(GERMAN_FUNCTION.includes(tokens[0]!) || GERMAN_FUNCTION.includes(tokens[tokens.length - 1]!), g).toBe(false);
    }
    expect(de.hidden.some((h) => h.reason === 'fragment')).toBe(true);
    const en = computeMovers(withTopic, WEEK, 'evey', 'en', lists, P);
    expect([...en.lists.rising, ...en.lists.new].map((r) => r.gram).join(' ')).not.toMatch(/varianten|fehlen/);
  });

  it('a language without enough history in an app cannot rank anything', () => {
    const de = computeMovers(db, WEEK, 'kiwi', 'de', lists, P); // every conversation here is Evey
    expect(de.enoughHistory).toBe(false);
    expect(de.lists.rising).toEqual([]);
    const strict = computeMovers(db, WEEK, '*', 'de', lists, { ...P, langMinHistory: 500 });
    expect(strict.enoughHistory).toBe(false);
  });

  it('the feed API is English by default and serves other languages on request', async () => {
    const withTopic = seed({ germanTopic: true });
    runMovers(withTopic, lists, P, { week: WEEK, apps: ['evey'], now: NOW });
    const app = buildApp({ db: withTopic, intercomAppId: 'a', minDenominator: 20, lists, now: () => NOW }, [moversRoutes]);
    const en = (await app.inject({ method: 'GET', url: '/api/movers?app=evey' })).json();
    expect(en).toMatchObject({ lang: 'en', langs: ['en', 'de'], conversations: 80, conversationsAllLanguages: 105, enoughHistory: true });
    const de = (await app.inject({ method: 'GET', url: '/api/movers?app=evey&lang=de' })).json();
    expect(de).toMatchObject({ lang: 'de', conversations: 25 });
    const row = [...de.lists.rising, ...de.lists.new].find((r: { gram: string }) => r.gram === 'ticket varianten fehlen');
    expect(row).toMatchObject({ n: 7, N: 25 }); // counted against German conversations only
    expect((await app.inject({ method: 'GET', url: '/api/movers?lang=xx1' })).statusCode).toBe(400);
    const thin = (await app.inject({ method: 'GET', url: '/api/movers?app=kiwi&lang=de' })).json();
    expect(thin.enoughHistory).toBe(false);
  });

  it('per-language stopword supplements apply only to that language', () => {
    const by = wordListsByLanguage('config');
    expect(by('de').stopwords.has('diese')).toBe(true);
    expect(by('de').stopwords.has('fur')).toBe(true); // "für" with the accent stripped, like the index
    expect(by('en').stopwords.has('diese')).toBe(false);
    expect(by('en').stopwords.has('die')).toBe(true); // already in the shared list
    expect(by('xx')).toBe(by('yy')); // unknown languages share the base lists
    expect(by('nl').stopwords.has('graag')).toBe(true);
  });

  it('falling uses an exact lower tail, so a real drop is found', () => {
    expect(poissonLowerTail(0, 5)).toBeCloseTo(Math.exp(-5), 6);
    expect(poissonLowerTail(1, 8)).toBeLessThan(P.fallPMax);
    expect(poissonLowerTail(4, 5)).toBeGreaterThan(P.fallPMax);
  });
});
