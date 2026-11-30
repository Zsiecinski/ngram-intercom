// Turns detector output into insights a person can act on: a title, what happened, the numbers,
// how these requests were handled, why it may have happened, whether a help article covers it,
// one suggested action and a confidence level. In phrases_only mode every sentence is a template
// filled from the numbers stored next to it, so each one can be traced.
import type { Db } from '../db/schema.js';
import { CORPUS } from '../ingest/aggregate.js';
import { ArticleIndex, type GapResult, requestVectors } from './articles.js';
import { type Candidate, type Conv, detect, HANDLING_KINDS, impactOf, type InsightParams, type Measure, measure, primarySignal, shiftWeek, type SignalKind, windows } from './detect.js';

export const LANGUAGE_NAMES: Record<string, string> = {
  en: 'English', de: 'German', nl: 'Dutch', es: 'Spanish', fr: 'French', pt: 'Portuguese', it: 'Italian', ja: 'Japanese', zh: 'Chinese',
  ko: 'Korean', pl: 'Polish', tr: 'Turkish', sv: 'Swedish', da: 'Danish', no: 'Norwegian', fi: 'Finnish', ru: 'Russian', ar: 'Arabic', he: 'Hebrew',
};
const langName = (code: string) => LANGUAGE_NAMES[code] ?? code;

export const TAGS: Record<SignalKind, string> = {
  rising: 'Rising', new: 'New', falling: 'Falling', fin_escalation: 'Fin hands off', low_csat: 'Low CSAT', low_cx: 'Low CX Score', repeat_contact: 'Repeat contact', app_volume: 'Volume', language_shift: 'Language',
};

/** The fixed list of suggested actions. An insight gets exactly one. */
export const ACTIONS = {
  write_article: 'Write a help article for this.',
  improve_article: 'Check that the help article and Fin actually answer this: an article exists, but the requests keep coming.',
  translate_article: 'Add this to the help center in the language merchants are writing in.',
  report_bug: 'Raise it with engineering as a possible bug.',
  check_billing: 'Check for a billing or plan change behind this.',
  contact_shops: 'Reach out to the few shops behind this.',
  review_conversations: 'Read the low-rated conversations.',
  fix_first_reply: 'Review the first replies: merchants are coming back about the same thing.',
  plan_staffing: 'Plan cover for the extra volume.',
  watch: 'Watch next week before acting.',
  no_action: 'No action needed.',
} as const;
export type ActionKey = keyof typeof ACTIONS;

export interface EventNote {
  label: string;
  date: string;
  when: 'this week' | 'next week';
}

export interface InsightData {
  level: Candidate['level'];
  theme: number | null;
  lang: string | null;
  label: string | null;
  kind: SignalKind;
  tag: string;
  what: string;
  signals: Array<{ kind: SignalKind; tag: string; text: string; p: number | null }>;
  numbers: {
    week: Measure;
    window: Measure;
    windowWeeks: number;
    expected: number;
    baselineWeeks: number;
    appWeek: number;
    series: Array<{ week: string; n: number }>;
    small: boolean;
    concentrated: boolean;
  };
  handling: { text: string; finRate: number | null; finBaseRate: number | null; csat: number | null; csatBase: number | null; repeatRate: number | null; repeatBaseRate: number | null; cxLowRate?: number | null; cxLowBase?: number | null };
  why: string[];
  gap: GapResult & { text: string };
  action: { key: ActionKey; text: string };
  confidence: { level: 'high' | 'medium' | 'low'; reasons: string[] };
  topics: Array<{ id: number; title: string; n: number; nWeek: number }>;
  focus: { topic: number; title: string } | null;
  events: EventNote[];
  weekIds: string[];
  windowIds: string[];
  weeksRunning: number;
  /** Model-written text, present in redacted_text mode. */
  written?: import('./write.js').Written;
}

export interface StoredInsight {
  week: string;
  app: string;
  key: string;
  kind: SignalKind;
  impact: number;
  shops: number;
  status: 'shown' | 'hidden';
  reason: string | null;
  title: string;
  confidence: string;
  action: ActionKey;
  continuing: boolean;
  data: InsightData;
}

// ---- formatting --------------------------------------------------------------

const pct = (x: number) => `${Math.round(x * 100)}%`;
const one = (x: number) => (Math.abs(x) >= 10 ? String(Math.round(x)) : x.toFixed(1).replace(/\.0$/, ''));
const plural = (n: number, word: string) => `${n.toLocaleString('en-US')} ${word}${n === 1 ? '' : 's'}`;
const rate = (a: number, b: number) => (b > 0 ? a / b : null);

/** "25 min", "3 h", "2 days". */
export function duration(seconds: number): string {
  if (seconds < 5400) return `${Math.max(1, Math.round(seconds / 60))} min`;
  if (seconds < 36 * 3600) return `${Math.round(seconds / 3600)} h`;
  return `${Math.round(seconds / 86400)} days`;
}

export function shortDay(day: string): string {
  return new Date(`${day}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
}

// ---- loading -----------------------------------------------------------------

export function loadConvs(db: Db, from: string, to: string): Conv[] {
  return db
    .prepare(
      `SELECT c.id, c.week, COALESCE(c.first_merchant_at, c.created_at) AS at, c.app_key AS app, c.shop_key AS shop, c.contact_hash AS contact, COALESCE(c.language, 'und') AS lang,
              c.segment, c.rating, c.topic_id AS topic,
              t.theme_id AS theme, c.app_plan AS plan, x.human_reply_secs AS humanSecs, x.cx_score AS cx, x.cx_reasons AS cxReasons
       FROM conversations c LEFT JOIN topics t ON t.id = c.topic_id LEFT JOIN conv_extra x ON x.conversation_id = c.id
       WHERE ${CORPUS.replace(/\b(deleted|excluded|merchant_msg_count|week|kind)\b/g, 'c.$1')} AND c.week >= ? AND c.week <= ?`,
    )
    .all(from, to) as Conv[];
}

/** Black Friday, Cyber Monday and the year end, for the years the data can cover. Idempotent. */
export function seedEvents(db: Db, now: number): number {
  const seeds: Array<[string, string | null, string]> = [];
  for (let year = 2024; year <= new Date(now * 1000).getUTCFullYear() + 1; year++) {
    // Black Friday is the day after the fourth Thursday of November.
    const nov1 = new Date(Date.UTC(year, 10, 1)).getUTCDay();
    const firstThursday = 1 + ((4 - nov1 + 7) % 7);
    const blackFriday = firstThursday + 21 + 1;
    const day = (d: Date) => d.toISOString().slice(0, 10);
    seeds.push([day(new Date(Date.UTC(year, 10, blackFriday))), null, 'Black Friday']);
    seeds.push([day(new Date(Date.UTC(year, 10, blackFriday + 3))), null, 'Cyber Monday']);
    seeds.push([`${year}-12-24`, `${year + 1}-01-01`, 'Year end holidays']);
  }
  const has = db.prepare("SELECT 1 FROM events WHERE date = ? AND label = ?");
  const insert = db.prepare("INSERT INTO events (date, end_date, label, kind, source, created_at) VALUES (?, ?, ?, 'calendar', 'seed', ?)");
  let added = 0;
  db.transaction(() => {
    for (const [date, end, label] of seeds) {
      if (has.get(date, label)) continue;
      insert.run(date, end, label, now);
      added += 1;
    }
  })();
  return added;
}

export function eventsFor(db: Db, week: string, app: string | null): EventNote[] {
  const end = shiftWeek(week, 1);
  const next = shiftWeek(week, 2);
  const rows = db.prepare('SELECT date, COALESCE(end_date, date) AS last, label, app_key FROM events WHERE date < ? AND COALESCE(end_date, date) >= ? ORDER BY date').all(next, week) as Array<{ date: string; last: string; label: string; app_key: string | null }>;
  return rows
    .filter((e) => !e.app_key || !app || e.app_key === app)
    .map((e) => ({ label: e.label, date: e.date, when: e.date < end ? ('this week' as const) : ('next week' as const) }));
}

// ---- text --------------------------------------------------------------------

/** Intercom's reason labels that point at something wrong, in plain words. Others are not shown. */
const CX_REASONS: Record<string, string> = {
  'user_effort:high': 'the merchant had to work hard to get an answer',
  'answer_quality_bot:low': 'a poor answer from Fin',
  'answer_quality_teammate:low': 'a poor answer from an agent',
  'product_feedback:negative': 'negative feedback about the product',
  'policy_feedback:negative': 'negative feedback about a policy',
  'user_strong_emotion:negative': 'a frustrated merchant',
};

export function cxReasonText(reasons: Array<{ reason: string; n: number }> | undefined): string {
  const named = (reasons ?? []).filter((r) => CX_REASONS[r.reason]).slice(0, 3);
  return named.length ? ` Reasons Intercom gave most often on the low ones: ${named.map((r) => `${CX_REASONS[r.reason]} (${r.n})`).join(', ')}.` : '';
}

function signalText(kind: SignalKind, c: Candidate, appName: string, p: InsightParams): string {
  const { week, window, expected, appWeek, appBase } = c.numbers;
  const w = p.handlingWeeks;
  // A 4-week total reads like a weekly number unless the weekly rate is next to it.
  const weekly = window.n / w;
  const perWeek = `About ${weekly >= 3 ? Math.round(weekly) : one(weekly)} ${weekly >= 3 || one(weekly) !== "1" ? "requests" : "request"} a week.`;
  switch (kind) {
    case 'rising':
      return `${plural(week.n, 'request')} from ${plural(week.shops, 'shop')} this week. The ${p.baselineWeeks} weeks before point to about ${one(expected)}.`;
    case 'new':
      return `A topic first seen in the last ${p.fresh.maxAgeWeeks} weeks: ${plural(c.fresh?.n ?? week.n, 'request')} from ${plural(c.fresh?.shops ?? week.shops, 'shop')} this week.`;
    case 'falling':
      return `${plural(week.n, 'request')} this week, where the ${p.baselineWeeks} weeks before point to about ${one(expected)}.`;
    case 'fin_escalation':
      return `Over the last ${w} weeks Fin handed ${window.escalated} of ${window.fin} of these to a person (${pct(window.escalated / window.fin)}). Across ${appName} it is ${pct(appBase.escalated / Math.max(1, appBase.fin))}. ${perWeek}`;
    case 'low_csat':
      return `Over the last ${w} weeks ${plural(window.rated, 'rating')} average ${one(window.ratingSum / window.rated)} out of 5, and ${window.bad} ${window.bad === 1 ? 'was' : 'were'} 1 or 2. Across ${appName} the average is ${one(appBase.ratingSum / Math.max(1, appBase.rated))}. ${perWeek}`;
    case 'low_cx':
      return `Over the last ${w} weeks Intercom's CX Score rated ${window.cxLow} of ${window.cxScored} of these conversations 3 or lower out of 5 (${pct(window.cxLow / Math.max(1, window.cxScored))}). Across ${appName} it is ${pct(appBase.cxLow / Math.max(1, appBase.cxScored))}.${cxReasonText(window.cxReasons)} ${perWeek}`;
    case 'repeat_contact':
      return `Over the last ${w} weeks ${window.repeats} of ${window.themed} requests came from a merchant who had written about the same thing within ${p.repeatDays} days (${pct(window.repeats / Math.max(1, window.themed))}). Across ${appName} it is ${pct(appBase.repeats / Math.max(1, appBase.themed))}. ${perWeek}`;
    case 'app_volume': {
      const change = expected > 0 ? (week.n - expected) / expected : 0;
      return `${plural(week.n, 'merchant request')} from ${plural(week.shops, 'shop')} this week, ${pct(Math.abs(change))} ${change >= 0 ? 'above' : 'below'} the ${p.baselineWeeks}-week average of ${one(expected)}.`;
    }
    case 'language_shift':
      return `${week.n} of ${appWeek} requests this week were in ${langName(c.lang ?? '')} (${pct(week.n / Math.max(1, appWeek))}). Over the ${p.baselineWeeks} weeks before it was ${pct(c.numbers.baseShare)}.`;
  }
}

function handlingText(c: Candidate, appName: string, p: InsightParams): InsightData['handling'] {
  const m = c.numbers.window;
  const b = c.numbers.appBase;
  const parts: string[] = [];
  const finRate = rate(m.escalated, m.fin);
  const finBase = rate(b.escalated, b.fin);
  if (m.fin > 0) parts.push(`Fin took part in ${m.fin} of ${m.n} and handed ${m.escalated} to a person (${pct(finRate ?? 0)}${finBase !== null ? `, ${appName} average ${pct(finBase)}` : ''}).`);
  else parts.push(`Fin took part in none of the ${m.n}.`);
  if (m.humanOnly + m.noReply > 0) parts.push(`${m.humanOnly} went straight to a person and ${m.noReply} had no reply.`);
  const csat = rate(m.ratingSum, m.rated);
  const csatBase = rate(b.ratingSum, b.rated);
  parts.push(m.rated > 0 ? `${plural(m.rated, 'rating')}, average ${one(csat ?? 0)}${csatBase !== null ? ` (${appName} average ${one(csatBase)})` : ''}.` : 'No ratings.');
  const cxLowRate = (m.cxScored ?? 0) > 0 ? m.cxLow / m.cxScored : null;
  const cxLowBase = (b.cxScored ?? 0) > 0 ? b.cxLow / b.cxScored : null;
  if (cxLowRate !== null) parts.push(`Intercom's CX Score: ${m.cxLow} of ${m.cxScored} scored 3 or lower (${pct(cxLowRate)}${cxLowBase !== null ? `, ${appName} average ${pct(cxLowBase)}` : ''}).`);
  const repeatRate = rate(m.repeats, m.themed);
  if (c.level === 'theme' && m.repeats > 0) parts.push(`${m.repeats} came from a merchant who had already written about this within ${p.repeatDays} days.`);
  if (m.replied >= 3 && m.replyMedian !== null) parts.push(`A person first replied after a median of ${duration(m.replyMedian)}${b.replyMedian !== null ? ` (${appName} median ${duration(b.replyMedian)})` : ''}.`);
  return { text: `Last ${p.handlingWeeks} weeks: ${parts.join(' ')}`, finRate, finBaseRate: finBase, csat, csatBase, repeatRate, repeatBaseRate: rate(b.repeats, b.themed), cxLowRate, cxLowBase };
}

function gapText(gap: GapResult, appName: string, lang: { code: string; n: number; of: number } | null): string {
  let text: string;
  const best = gap.articles[0];
  if (gap.status === 'unchecked') text = gap.checked < 3 ? `Help articles not checked: too few are loaded for ${appName}.` : 'Help articles not checked: these requests have no stored vectors yet.';
  else {
    const near = Math.round(gap.coverage * gap.requests);
    const share = `${near} of ${gap.requests} of these requests are close to a help article`;
    if (gap.status === 'covered') text = `Help articles cover this: ${share}, most often "${best!.title}".`;
    else if (gap.status === 'partial') text = `Help articles cover this only partly: ${share}${best ? `, most often "${best.title}"` : ''}.`;
    else text = `Possible knowledge gap: ${near === 0 ? `none of the ${gap.requests} requests is` : `only ${near} of ${gap.requests} requests ${near === 1 ? 'is' : 'are'}`} close to any of the ${gap.checked} ${appName} help articles.`;
  }
  if (lang && lang.code !== 'en' && gap.checked > 0 && !gap.locales.includes(lang.code)) {
    text += ` The ${appName} help center has no ${langName(lang.code)} articles (${lang.n} of ${lang.of} of these requests are in ${langName(lang.code)}).`;
  }
  return text;
}

function chooseAction(kind: SignalKind, c: Candidate, label: string | null, gap: GapResult, concentrated: boolean, confidence: string, langGap: boolean): ActionKey {
  const has = (k: SignalKind) => c.signals.some((s) => s.kind === k);
  if (concentrated && c.level === 'theme') return 'contact_shops';
  if (kind === 'low_csat' || kind === 'low_cx') return 'review_conversations';
  if (kind === 'app_volume') return c.numbers.week.n > c.numbers.expected ? 'plan_staffing' : 'no_action';
  if (kind === 'falling') return 'no_action';
  if (kind === 'language_shift') return langGap ? 'translate_article' : has('fin_escalation') ? 'improve_article' : 'watch';
  if (confidence === 'low') return 'watch';
  if (kind === 'repeat_contact') return 'fix_first_reply';
  if (has('fin_escalation')) return gap.status === 'none' ? 'write_article' : gap.status === 'unchecked' ? 'watch' : 'improve_article';
  if (label === 'issue') return 'report_bug';
  if (label === 'billing') return 'check_billing';
  if (gap.status === 'none') return 'write_article';
  if (gap.status === 'covered' || gap.status === 'partial') return 'improve_article';
  return 'watch';
}

// ---- assembly ----------------------------------------------------------------

export interface BuildResult {
  week: string;
  candidates: number;
  shown: number;
  hidden: number;
  byApp: Record<string, number>;
}

export interface BuildOptions {
  db: Db;
  week: string;
  params: InsightParams;
  /** Embedding model whose vectors are used for the help article check. */
  model: string;
  now: number;
  /** Built once and reused when several weeks are scored in one run. */
  articles?: ArticleIndex;
}

export function buildInsights(opts: BuildOptions): { insights: StoredInsight[]; result: BuildResult } {
  const { db, week, params: p } = opts;
  const w = windows(week, p);
  const convs = loadConvs(db, w.from, week);
  const firstWeek = new Map((db.prepare('SELECT id, first_week FROM topics WHERE first_week IS NOT NULL').all() as Array<{ id: number; first_week: string }>).map((t) => [t.id, t.first_week]));
  const candidates = detect(convs, week, p, firstWeek);
  const appNames = new Map((db.prepare('SELECT key, name FROM apps').all() as Array<{ key: string; name: string }>).map((a) => [a.key, a.name]));
  const themes = new Map((db.prepare('SELECT id, title, label, title_source AS source FROM themes').all() as Array<{ id: number; title: string | null; label: string | null; source: string | null }>).map((t) => [t.id, t]));
  const topics = new Map((db.prepare('SELECT id, title, label, title_source AS source FROM topics').all() as Array<{ id: number; title: string | null; label: string | null; source: string | null }>).map((t) => [t.id, t]));
  // Titles made from raw phrases are only trusted when no naming model is in use at all.
  const namingOn = [...topics.values()].some((t) => t.source?.startsWith('claude'));
  const clear = (t: { title: string | null; source: string | null } | undefined) => !!t?.title && !/^Unclear/i.test(t.title) && (!namingOn || t.source !== 'phrases');
  const articles = opts.articles ?? new ArticleIndex(db, opts.model, p);
  const prevWeek = shiftWeek(week, -1);
  const previous = new Map((db.prepare("SELECT key, data_json FROM insights WHERE week = ? AND status = 'shown'").all(prevWeek) as Array<{ key: string; data_json: string }>).map((r) => [r.key, (JSON.parse(r.data_json) as InsightData).weeksRunning ?? 1]));
  const insights: StoredInsight[] = [];

  for (const c of candidates) {
    const appName = appNames.get(c.app) ?? c.app;
    const primary = primarySignal(c);
    const { impact, shops, concentrated } = impactOf(c, p);
    const handlingLed = HANDLING_KINDS.has(primary.kind);
    const main = handlingLed ? c.numbers.window : c.numbers.week;
    const theme = c.theme !== null ? themes.get(c.theme) : undefined;
    const named = c.topics.filter((t) => clear(topics.get(t.id))).map((t) => ({ id: t.id, title: topics.get(t.id)!.title!, n: t.n, nWeek: t.nWeek }));

    // A single clearly named topic behind most of a theme's requests is named on the insight.
    let focus: InsightData['focus'] = null;
    if (c.level === 'theme') {
      const top = [...named].sort((a, b) => (handlingLed ? b.n - a.n : b.nWeek - a.nWeek))[0];
      const share = top ? (handlingLed ? top.n : top.nWeek) / Math.max(1, main.n) : 0;
      if (top && share >= p.focusShare) focus = { topic: top.id, title: top.title };
    }

    let title: string;
    let label: string | null = null;
    if (c.level === 'app') title = `${appName}: ${c.numbers.week.n > c.numbers.expected ? 'more' : 'fewer'} requests than usual`;
    else if (c.level === 'language') title = `${langName(c.lang ?? '')}-language requests in ${appName}`;
    else {
      title = focus?.title ?? (clear(theme) ? theme!.title! : (named[0]?.title ?? ''));
      label = (focus ? topics.get(focus.topic)?.label : theme?.label) ?? null;
    }

    const events = eventsFor(db, week, c.app);
    const topLang = main.langs[0];
    const dominantLang = c.level === 'language' ? { code: c.lang!, n: main.n, of: main.n } : topLang && topLang.lang !== 'en' && topLang.lang !== 'und' && topLang.n / Math.max(1, main.n) >= 0.4 ? { code: topLang.lang, n: topLang.n, of: main.n } : null;

    const why: string[] = [];
    for (const s of c.signals) if (s !== primary) why.push(signalText(s.kind, c, appName, p));
    if (c.level === 'language' || c.level === 'app') {
      const top = [...named].sort((a, b) => b.nWeek - a.nWeek).filter((t) => t.nWeek > 0).slice(0, 3);
      if (top.length) why.push(`${c.level === 'language' ? 'They are mostly about' : 'The largest topics this week'}: ${top.map((t) => `${t.title} (${t.nWeek})`).join('; ')}.`);
    }
    if (focus) why.push(`Mostly one topic: "${focus.title}".`);
    else if (c.level === 'theme' && named.length > 1) {
      const top = [...named].sort((a, b) => (handlingLed ? b.n - a.n : b.nWeek - a.nWeek)).slice(0, 3);
      if (top.length) why.push(`Spread over several topics, led by: ${top.map((t) => `${t.title} (${handlingLed ? t.n : t.nWeek})`).join('; ')}.`);
    }
    if (c.level === 'theme' && dominantLang) why.push(`${dominantLang.n} of ${dominantLang.of} are in ${langName(dominantLang.code)}.`);
    if (concentrated) why.push(`${main.topShop} of ${main.n} came from one shop.`);
    // Who is affected: paid plans, when the share differs from the app's usual mix or is most of them.
    if (c.level !== 'app' && main.n >= 4 && main.paid > 0) {
      const names = main.plans.slice(0, 3).map((x) => `${x.plan} ${x.n}`).join(', ');
      const usual = c.numbers.appBase.paidShare;
      why.push(`${main.paid} of ${main.n} are from shops on a paid plan (${names})${usual !== null ? `. Across ${appName} it is ${pct(usual)}` : ''}.`);
    }
    // The calendar only explains changes in volume, not how requests were handled.
    if (!handlingLed && primary.kind !== 'language_shift') {
      for (const e of events) if (e.when === 'this week' || c.level === 'app') why.push(e.when === 'this week' ? `The week included ${e.label} (${shortDay(e.date)}).` : `${e.label} (${shortDay(e.date)}) is the week after.`);
    }

    const gap = c.level === 'app' ? ({ status: 'unchecked', articles: [], locales: [], checked: -1, coverage: 0, requests: 0 } as GapResult) : articles.check(c.app, requestVectors(db, opts.model, c.windowIds));
    const langGap = !!dominantLang && gap.checked > 0 && !gap.locales.includes(dominantLang.code);

    const small = main.n < p.smallN;
    const reasons: string[] = [];
    let points = 0;
    if (shops >= 8) points += 1;
    if (main.n >= p.smallN) points += 1;
    if (primary.p !== null && primary.p <= 0.005) points += 1;
    if (concentrated) points -= 1;
    if (main.n < 5) points -= 1;
    reasons.push(plural(shops, 'shop'));
    reasons.push(small ? `small numbers (${main.n})` : `${main.n} requests`);
    if (primary.p !== null) reasons.push(primary.p <= 0.005 ? 'very unlikely to be chance' : 'could partly be chance');
    if (concentrated) reasons.push('one shop dominates');
    const level: InsightData['confidence']['level'] = points >= 2 ? 'high' : points >= 1 ? 'medium' : 'low';

    const actionKey = chooseAction(primary.kind, c, label, gap, concentrated, level, langGap);
    const weeksRunning = (previous.get(c.key) ?? 0) + 1;
    const data: InsightData = {
      level: c.level, theme: c.theme, lang: c.lang, label, kind: primary.kind, tag: TAGS[primary.kind],
      what: signalText(primary.kind, c, appName, p) + (small ? ' Small numbers.' : ''),
      signals: c.signals.map((s) => ({ kind: s.kind, tag: TAGS[s.kind], text: signalText(s.kind, c, appName, p), p: s.p })),
      numbers: { week: c.numbers.week, window: c.numbers.window, windowWeeks: p.handlingWeeks, expected: Number(c.numbers.expected.toFixed(2)), baselineWeeks: p.baselineWeeks, appWeek: c.numbers.appWeek, series: c.numbers.series, small, concentrated },
      handling: handlingText(c, appName, p),
      why: why.length ? why : ['Nothing in the numbers points to a single cause.'],
      gap: { ...gap, text: c.level === 'app' ? '' : gapText(gap, appName, dominantLang) },
      action: { key: actionKey, text: ACTIONS[actionKey] },
      confidence: { level, reasons },
      topics: named.slice(0, 8), focus, events,
      weekIds: c.weekIds.slice(0, 300), windowIds: c.windowIds.slice(0, 300), weeksRunning,
    };
    const unnamed = title === '';
    if (unnamed) title = theme?.title ?? 'Unnamed theme';
    const below = shops < p.floorApp;
    insights.push({
      week, app: c.app, key: c.key, kind: primary.kind, impact, shops,
      status: below || unnamed ? 'hidden' : 'shown', reason: below ? `fewer than ${p.floorApp} shops` : unnamed ? 'the topic has no clear name' : null,
      title, confidence: level, action: actionKey, continuing: weeksRunning > 1, data,
    });
  }
  insights.sort((a, b) => b.impact - a.impact);
  const byApp: Record<string, number> = {};
  for (const i of insights) if (i.status === 'shown') byApp[i.app] = (byApp[i.app] ?? 0) + 1;
  return { insights, result: { week, candidates: candidates.length, shown: insights.filter((i) => i.status === 'shown').length, hidden: insights.filter((i) => i.status === 'hidden').length, byApp } };
}

export function storeInsights(db: Db, week: string, insights: StoredInsight[], now: number): void {
  const insert = db.prepare('INSERT INTO insights (week, app_key, key, kind, impact, shops, status, reason, title, confidence, action, continuing, data_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  db.transaction(() => {
    db.prepare('DELETE FROM insights WHERE week = ?').run(week);
    for (const i of insights) insert.run(i.week, i.app, i.key, i.kind, i.impact, i.shops, i.status, i.reason, i.title, i.confidence, i.action, i.continuing ? 1 : 0, JSON.stringify(i.data), now);
  })();
}

// ---- weekly brief --------------------------------------------------------------

export interface Brief {
  week: string;
  app: string;
  conversations: number;
  shops: number;
  bullets: string[];
  /** Model-written bullets, present in redacted_text mode when they pass the number check. */
  written?: string[];
  perApp: Array<{ app: string; name: string; conversations: number; change: number | null; top: string | null }>;
}

/** "This week in support": 3 to 6 sentences, each built from counts. */
export function buildBrief(db: Db, week: string, app: string, insights: StoredInsight[], p: InsightParams): Brief {
  const w = windows(week, p);
  const all = loadConvs(db, w.base[0]!, week).filter((c) => app === 'all' || c.app === app);
  const now = measure(all.filter((c) => c.week === week));
  const base = measure(all.filter((c) => c.week !== week));
  const weeks = p.baselineWeeks;
  const mean = base.n / weeks;
  const appNames = new Map((db.prepare('SELECT key, name FROM apps').all() as Array<{ key: string; name: string }>).map((a) => [a.key, a.name]));
  const scope = app === 'all' ? 'all apps' : (appNames.get(app) ?? app);
  const floor = app === 'all' ? p.floorAll : p.floorApp;
  const expected = new Set((db.prepare('SELECT key FROM insight_expected').all() as Array<{ key: string }>).map((x) => x.key));
  const mine = insights.filter((i) => i.status === 'shown' && i.shops >= floor && (app === 'all' || i.app === app) && !expected.has(i.key));
  const bullets: string[] = [];

  const change = mean > 0 ? (now.n - mean) / mean : null;
  bullets.push(
    `${plural(now.n, 'merchant request')} from ${plural(now.shops, 'shop')} across ${scope}` +
      (change === null ? '.' : Math.abs(change) < 0.05 ? `, in line with the ${weeks}-week average of ${one(mean)}.` : `, ${pct(Math.abs(change))} ${change > 0 ? 'above' : 'below'} the ${weeks}-week average of ${one(mean)}.`),
  );
  for (const i of mine.filter((x) => x.kind !== 'app_volume').slice(0, 2)) {
    bullets.push(`${i.data.tag}: ${app === 'all' ? `${appNames.get(i.app) ?? i.app}, ` : ''}${i.title}. ${i.data.what}`);
  }
  if (now.fin > 0) {
    const r = now.escalated / now.fin;
    const b = base.fin > 0 ? base.escalated / base.fin : null;
    bullets.push(`Fin took part in ${now.fin} of ${now.n} requests and handed ${now.escalated} to a person (${pct(r)}${b !== null ? `, ${weeks}-week average ${pct(b)}` : ''}).`);
  }
  if (now.rated > 0) {
    const b = base.rated > 0 ? base.ratingSum / base.rated : null;
    bullets.push(`${plural(now.rated, 'rating')} this week, average ${one(now.ratingSum / now.rated)} out of 5${b !== null ? ` (${weeks}-week average ${one(b)})` : ''}.${now.rated < p.smallN ? ' Small numbers.' : ''}`);
  }
  for (const e of eventsFor(db, week, app === 'all' ? null : app).slice(0, 1)) bullets.push(e.when === 'this week' ? `The week included ${e.label} (${shortDay(e.date)}).` : `${e.label} (${shortDay(e.date)}) is the week after.`);
  if (mine.length === 0) bullets.push('Nothing moved beyond its usual range this week.');

  const perApp: Brief['perApp'] = [];
  if (app === 'all') {
    for (const key of [...new Set(all.map((c) => c.app))]) {
      const n = all.filter((c) => c.app === key && c.week === week).length;
      const m = all.filter((c) => c.app === key && c.week !== week).length / weeks;
      if (n < 3 && m < 3) continue;
      const top = insights.find((i) => i.status === 'shown' && i.app === key && i.shops >= p.floorApp && i.kind !== 'app_volume');
      perApp.push({ app: key, name: appNames.get(key) ?? key, conversations: n, change: m > 0 ? (n - m) / m : null, top: top ? `${top.data.tag}: ${top.title}` : null });
    }
    perApp.sort((a, b) => b.conversations - a.conversations);
  }
  return { week, app, conversations: now.n, shops: now.shops, bullets: bullets.slice(0, 6), perApp };
}

export function storeBriefs(db: Db, week: string, insights: StoredInsight[], p: InsightParams, now: number): number {
  const apps = ['all', ...new Set((db.prepare(`SELECT DISTINCT app_key FROM conversations WHERE ${CORPUS} AND week = ?`).all(week) as Array<{ app_key: string }>).map((r) => r.app_key))];
  const save = db.prepare('INSERT INTO briefs (week, app_key, data_json, created_at) VALUES (?, ?, ?, ?) ON CONFLICT (week, app_key) DO UPDATE SET data_json = excluded.data_json, created_at = excluded.created_at');
  const briefs = apps.map((app) => buildBrief(db, week, app, insights, p));
  db.transaction(() => {
    db.prepare('DELETE FROM briefs WHERE week = ?').run(week);
    for (const b of briefs) save.run(week, b.app, JSON.stringify(b), now);
  })();
  return briefs.length;
}

/** The whole insight step for one week: detect, write, store, brief. */
export function runInsights(opts: BuildOptions): BuildResult {
  const { insights, result } = buildInsights(opts);
  storeInsights(opts.db, opts.week, insights, opts.now);
  storeBriefs(opts.db, opts.week, insights, opts.params, opts.now);
  return result;
}
