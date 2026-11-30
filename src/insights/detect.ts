// Detectors: what changed this week, measured against the weeks before. Pure functions over
// conversation rows (no text), so every number in an insight can be recomputed and tested.
import { readFileSync } from 'node:fs';
import { poissonLowerTail, poissonUpperTail } from '../movers/score.js';

export interface InsightParams {
  /** Weeks before the scored week that define "usual". */
  baselineWeeks: number;
  /** Handling (Fin, CSAT, repeat contact) is measured over this many weeks ending with the scored week. */
  handlingWeeks: number;
  repeatDays: number;
  /** Shops needed for an insight to show on the All tab and on an app tab. */
  floorAll: number;
  floorApp: number;
  rising: { minConvs: number; minLift: number; p: number };
  fresh: { minConvs: number; minShops: number; maxAgeWeeks: number };
  falling: { minExpected: number; maxRatio: number; p: number };
  escalation: { minFin: number; minDelta: number; p: number };
  csat: { minRated: number; minDrop: number; minBad: number };
  /**
   * Intercom's CX Score. A conversation scored 3 or lower counts as low, which is how Intercom's
   * own percentage works (share scored 4 or 5). `minBase` is the scored conversations the app needs.
   */
  cx: { minScored: number; minLow: number; minDelta: number; p: number; minBase: number };
  repeat: { min: number; minRatio: number; minDelta: number };
  appVolume: { minChange: number; minSd: number; minConvs: number };
  language: { minConvs: number; minDelta: number; p: number };
  /** One shop with at least this share of the requests makes an insight "few shops". */
  topShopShare: number;
  /** Counts under this are labelled as small numbers. */
  smallN: number;
  /** A single topic with at least this share of a theme's requests is named on the insight. */
  focusShare: number;
  topPerTab: number;
  /**
   * Help article check. A request is "near" an article at this similarity or more; a topic is
   * covered when at least `covered` of its requests are near one, partly covered from `partial`.
   */
  gap: { near: number; covered: number; partial: number };
  /** Intercom help center identifier (from the article URL) to app key. */
  helpCenters: Record<string, string>;
}

export const DEFAULT_INSIGHT_PARAMS: InsightParams = {
  baselineWeeks: 8,
  handlingWeeks: 4,
  repeatDays: 14,
  floorAll: 5,
  floorApp: 3,
  rising: { minConvs: 4, minLift: 1.5, p: 0.02 },
  fresh: { minConvs: 4, minShops: 3, maxAgeWeeks: 2 },
  falling: { minExpected: 6, maxRatio: 0.5, p: 0.02 },
  escalation: { minFin: 6, minDelta: 0.15, p: 0.05 },
  csat: { minRated: 3, minDrop: 0.8, minBad: 2 },
  cx: { minScored: 8, minLow: 4, minDelta: 0.15, p: 0.05, minBase: 30 },
  repeat: { min: 3, minRatio: 2, minDelta: 0.08 },
  appVolume: { minChange: 0.25, minSd: 2, minConvs: 10 },
  language: { minConvs: 5, minDelta: 0.08, p: 0.01 },
  topShopShare: 0.5,
  smallN: 10,
  focusShare: 0.6,
  topPerTab: 8,
  gap: { near: 0.35, covered: 0.5, partial: 0.25 },
  helpCenters: {},
};

export function loadInsightParams(path = 'config/insights.json'): InsightParams {
  let file: Partial<InsightParams> = {};
  try {
    file = JSON.parse(readFileSync(path, 'utf8')) as Partial<InsightParams>;
  } catch {
    /* defaults */
  }
  const out = { ...DEFAULT_INSIGHT_PARAMS } as unknown as Record<string, unknown>;
  for (const [key, value] of Object.entries(file)) {
    if (key.startsWith('_') || !(key in DEFAULT_INSIGHT_PARAMS)) continue;
    const base = out[key];
    out[key] = base && typeof base === 'object' && value && typeof value === 'object' ? { ...(base as object), ...(value as object) } : value;
  }
  return out as unknown as InsightParams;
}

/** One merchant request, without its text. */
export interface Conv {
  id: string;
  week: string;
  at: number;
  app: string;
  shop: string | null;
  contact: string | null;
  lang: string;
  segment: string;
  rating: number | null;
  topic: number | null;
  /** Null when the request has no topic or its topic has no subject. */
  theme: number | null;
  /** The shop's plan for this app, when Intercom has one on record. */
  plan?: string | null;
  /** Seconds from the merchant's first message to the first reply by a person. */
  humanSecs?: number | null;
  /** Intercom's CX Score, 1 to 5, and its reason labels as a JSON list of "name:value". */
  cx?: number | null;
  cxReasons?: string | null;
}

export function shiftWeek(week: string, weeks: number): string {
  const d = new Date(`${week}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 7 * weeks);
  return d.toISOString().slice(0, 10);
}

/** P(X >= k) for X ~ Binomial(n, p). */
export function binomialUpperTail(k: number, n: number, p: number): number {
  if (k <= 0) return 1;
  if (k > n) return 0;
  if (p <= 0) return 0;
  if (p >= 1) return 1;
  let term = Math.exp(n * Math.log(1 - p)); // P(X = 0)
  let below = 0;
  for (let i = 0; i < k; i++) {
    below += term;
    term = (term * (n - i) * p) / ((i + 1) * (1 - p));
  }
  return Math.max(0, Math.min(1, 1 - below));
}

export interface Measure {
  n: number;
  shops: number;
  topShop: number;
  fin: number;
  escalated: number;
  finResolved: number;
  humanOnly: number;
  noReply: number;
  rated: number;
  ratingSum: number;
  bad: number;
  repeats: number;
  langs: Array<{ lang: string; n: number }>;
  /** Requests from shops with a paid plan on record, and the plans, largest first. */
  paid: number;
  plans: Array<{ plan: string; n: number }>;
  /** Median seconds until a person first replied, over the requests a person replied to. */
  replyMedian: number | null;
  replied: number;
  /** Requests that belong to a theme. Repeat contact is only defined for these. */
  themed: number;
  /** Conversations Intercom gave a CX Score, those scored 3 or lower, and the reasons on the low ones. */
  cxScored: number;
  cxLow: number;
  cxReasons: Array<{ reason: string; n: number }>;
}

/** Scores at or under this are low. Intercom's percentage counts 4 and 5 as positive. */
export const CX_LOW_MAX = 3;

export function measure(convs: Conv[], repeatIds: ReadonlySet<string> = new Set()): Measure {
  const shops = new Map<string, number>();
  const langs = new Map<string, number>();
  const m: Measure = { n: convs.length, shops: 0, topShop: 0, fin: 0, escalated: 0, finResolved: 0, humanOnly: 0, noReply: 0, rated: 0, ratingSum: 0, bad: 0, repeats: 0, langs: [], paid: 0, plans: [], replyMedian: null, replied: 0, themed: 0, cxScored: 0, cxLow: 0, cxReasons: [] };
  const plans = new Map<string, number>();
  const reasons = new Map<string, number>();
  const waits: number[] = [];
  for (const c of convs) {
    const shop = c.shop ?? `c:${c.contact ?? c.id}`;
    shops.set(shop, (shops.get(shop) ?? 0) + 1);
    langs.set(c.lang, (langs.get(c.lang) ?? 0) + 1);
    if (c.segment.startsWith('fin_')) m.fin += 1;
    if (c.segment === 'fin_escalated') m.escalated += 1;
    if (c.segment === 'fin_resolved') m.finResolved += 1;
    if (c.segment === 'human_only') m.humanOnly += 1;
    if (c.segment === 'no_reply') m.noReply += 1;
    if (c.rating !== null) {
      m.rated += 1;
      m.ratingSum += c.rating;
      if (c.rating <= 2) m.bad += 1;
    }
    if (typeof c.cx === 'number') {
      m.cxScored += 1;
      if (c.cx <= CX_LOW_MAX) {
        m.cxLow += 1;
        let list: unknown = [];
        try {
          list = c.cxReasons ? JSON.parse(c.cxReasons) : [];
        } catch {
          /* no reasons */
        }
        if (Array.isArray(list)) for (const r of list) if (typeof r === 'string') reasons.set(r, (reasons.get(r) ?? 0) + 1);
      }
    }
    if (repeatIds.has(c.id)) m.repeats += 1;
    if (c.theme !== null) m.themed += 1;
    if (c.plan && !/free/i.test(c.plan)) {
      m.paid += 1;
      // "[Test the Waters] 1.2% fee ..." is the plan "Test the Waters".
      const name = c.plan.replace(/^\[([^\]]*)\]?.*$/, '$1').replace(/\s*\((?:monthly|annually|Active|Old)\)/gi, '').replace(/\s+(Subscription|Plan)\b.*$/i, '').trim() || c.plan;
      plans.set(name, (plans.get(name) ?? 0) + 1);
    }
    if (typeof c.humanSecs === 'number' && c.humanSecs >= 0) waits.push(c.humanSecs);
  }
  m.cxReasons = [...reasons].map(([reason, n]) => ({ reason, n })).sort((a, b) => b.n - a.n || a.reason.localeCompare(b.reason)).slice(0, 8);
  m.plans = [...plans].map(([plan, n]) => ({ plan, n })).sort((a, b) => b.n - a.n).slice(0, 4);
  waits.sort((a, b) => a - b);
  m.replied = waits.length;
  m.replyMedian = waits.length ? waits[Math.floor((waits.length - 1) / 2)]! : null;
  m.shops = shops.size;
  m.topShop = Math.max(0, ...shops.values());
  m.langs = [...langs].map(([lang, n]) => ({ lang, n })).sort((a, b) => b.n - a.n);
  return m;
}

/**
 * Requests that follow an earlier request from the same contact about the same theme within
 * `days`. The first request is not a repeat; each later one is.
 */
export function findRepeats(convs: Conv[], days: number): Set<string> {
  const last = new Map<string, number>();
  const out = new Set<string>();
  for (const c of [...convs].sort((a, b) => a.at - b.at)) {
    if (!c.contact || c.theme === null) continue;
    const key = `${c.contact}|${c.theme}`;
    const prev = last.get(key);
    if (prev !== undefined && c.at - prev <= days * 86400) out.add(c.id);
    last.set(key, c.at);
  }
  return out;
}

export type SignalKind = 'rising' | 'new' | 'falling' | 'fin_escalation' | 'low_csat' | 'low_cx' | 'repeat_contact' | 'app_volume' | 'language_shift';

export interface Signal {
  kind: SignalKind;
  /** Extra (or missing) requests a week this signal stands for. The unit of the impact score. */
  excess: number;
  /** Chance of seeing this by luck alone, when a test applies. */
  p: number | null;
}

export interface GroupNumbers {
  week: Measure;
  window: Measure;
  /** Requests a week over the baseline weeks, oldest first, then the scored week. */
  series: Array<{ week: string; n: number }>;
  expected: number;
  baseShare: number;
  appWeek: number;
  appBase: { fin: number; escalated: number; rated: number; ratingSum: number; themed: number; repeats: number; replyMedian: number | null; paidShare: number | null; cxScored: number; cxLow: number };
}

export interface Candidate {
  key: string;
  app: string;
  level: 'theme' | 'app' | 'language';
  theme: number | null;
  lang: string | null;
  signals: Signal[];
  numbers: GroupNumbers;
  weekIds: string[];
  windowIds: string[];
  /** For a "new" signal: this week's requests and shops in the newly seen topics only. */
  fresh?: { n: number; shops: number };
  /** Topics inside the group over the handling window, largest first. */
  topics: Array<{ id: number; n: number; nWeek: number }>;
}

export interface Windows {
  week: string;
  base: string[];
  window: string[];
  handlingBase: string[];
  /** Earliest week that must be loaded (handling base, plus room to see earlier contacts). */
  from: string;
}

export function windows(week: string, p: InsightParams): Windows {
  const base = Array.from({ length: p.baselineWeeks }, (_, i) => shiftWeek(week, -(p.baselineWeeks - i)));
  const window = Array.from({ length: p.handlingWeeks }, (_, i) => shiftWeek(week, -(p.handlingWeeks - 1 - i)));
  const handlingBase = Array.from({ length: p.baselineWeeks }, (_, i) => shiftWeek(window[0]!, -(p.baselineWeeks - i)));
  return { week, base, window, handlingBase, from: shiftWeek(handlingBase[0]!, -Math.ceil(p.repeatDays / 7)) };
}

function rate(a: number, b: number): number {
  return b > 0 ? a / b : 0;
}

function topicsOf(windowConvs: Conv[], week: string): Array<{ id: number; n: number; nWeek: number }> {
  const map = new Map<number, { id: number; n: number; nWeek: number }>();
  for (const c of windowConvs) {
    if (c.topic === null) continue;
    const t = map.get(c.topic) ?? { id: c.topic, n: 0, nWeek: 0 };
    t.n += 1;
    if (c.week === week) t.nWeek += 1;
    map.set(c.topic, t);
  }
  return [...map.values()].sort((a, b) => b.nWeek - a.nWeek || b.n - a.n);
}

/** Handling signals shared by theme and language groups. */
function handlingSignals(window: Measure, base: GroupNumbers['appBase'], weekN: number, p: InsightParams): Signal[] {
  const out: Signal[] = [];
  const weeks = p.handlingWeeks;
  if (weekN < 1) return out; // nothing this week: not this week's news
  const baseEsc = rate(base.escalated, base.fin);
  if (window.fin >= p.escalation.minFin && base.fin >= 20) {
    const r = rate(window.escalated, window.fin);
    const pv = binomialUpperTail(window.escalated, window.fin, baseEsc);
    if (r - baseEsc >= p.escalation.minDelta && pv <= p.escalation.p) out.push({ kind: 'fin_escalation', excess: (window.escalated - window.fin * baseEsc) / weeks, p: pv });
  }
  // Satisfaction comes from Intercom's CX Score, which covers most closed conversations. Ratings
  // left by merchants are too few to carry a signal (about one a week per theme), so 'low_csat'
  // is no longer raised; it remains a kind only for insights stored before 2026-11-30.
  const baseLow = rate(base.cxLow, base.cxScored);
  if (window.cxScored >= p.cx.minScored && window.cxLow >= p.cx.minLow && base.cxScored >= p.cx.minBase) {
    const r = rate(window.cxLow, window.cxScored);
    const pv = binomialUpperTail(window.cxLow, window.cxScored, baseLow);
    if (r - baseLow >= p.cx.minDelta && pv <= p.cx.p) out.push({ kind: 'low_cx', excess: (window.cxLow - window.cxScored * baseLow) / weeks, p: pv });
  }
  const baseRep = rate(base.repeats, base.themed);
  if (window.repeats >= p.repeat.min) {
    // Like for like: repeats and the baseline are both counted over themed requests.
    const r = rate(window.repeats, window.themed);
    if (r >= baseRep * p.repeat.minRatio && r - baseRep >= p.repeat.minDelta) out.push({ kind: 'repeat_contact', excess: (window.repeats - window.themed * baseRep) / weeks, p: binomialUpperTail(window.repeats, window.themed, baseRep) });
  }
  return out;
}

/**
 * Runs every detector for one week. `convs` must cover `windows(week).from` through the week.
 * `topicFirstWeek` says when each topic was first seen, for the "new" detector.
 */
export function detect(convs: Conv[], week: string, p: InsightParams, topicFirstWeek: ReadonlyMap<number, string> = new Map()): Candidate[] {
  const w = windows(week, p);
  const baseSet = new Set(w.base);
  const windowSet = new Set(w.window);
  const hBaseSet = new Set(w.handlingBase);
  const repeats = findRepeats(convs, p.repeatDays);
  const out: Candidate[] = [];

  for (const app of [...new Set(convs.map((c) => c.app))]) {
    const mine = convs.filter((c) => c.app === app);
    const weekConvs = mine.filter((c) => c.week === week);
    const baseConvs = mine.filter((c) => baseSet.has(c.week));
    const windowConvs = mine.filter((c) => windowSet.has(c.week));
    const hBase = measure(mine.filter((c) => hBaseSet.has(c.week)), repeats);
    const appBase = { fin: hBase.fin, escalated: hBase.escalated, rated: hBase.rated, ratingSum: hBase.ratingSum, themed: mine.filter((c) => hBaseSet.has(c.week) && c.theme !== null).length, repeats: hBase.repeats, replyMedian: hBase.replyMedian, paidShare: hBase.n ? hBase.paid / hBase.n : null, cxScored: hBase.cxScored, cxLow: hBase.cxLow };
    const perWeek = (list: Conv[]) => [...w.base, week].map((wk) => ({ week: wk, n: list.filter((c) => c.week === wk).length }));
    const appSeries = perWeek(mine);
    const appBaseTotal = baseConvs.length;

    // ---- app volume ----
    {
      const counts = appSeries.slice(0, -1).map((x) => x.n);
      const mean = counts.reduce((a, b) => a + b, 0) / Math.max(1, counts.length);
      const sd = Math.sqrt(counts.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, counts.length));
      const n = weekConvs.length;
      const signals: Signal[] = [];
      if (Math.max(n, mean) >= p.appVolume.minConvs && mean > 0 && Math.abs(n - mean) >= Math.max(p.appVolume.minSd * sd, p.appVolume.minChange * mean)) {
        signals.push({ kind: 'app_volume', excess: n - mean, p: n > mean ? poissonUpperTail(n, mean) : poissonLowerTail(n, mean) });
      }
      if (signals.length) {
        out.push({
          key: `app:${app}:volume`, app, level: 'app', theme: null, lang: null, signals,
          numbers: { week: measure(weekConvs, repeats), window: measure(windowConvs, repeats), series: appSeries, expected: mean, baseShare: 1, appWeek: n, appBase },
          weekIds: weekConvs.map((c) => c.id), windowIds: windowConvs.map((c) => c.id), topics: topicsOf(windowConvs, week),
        });
      }
    }

    // ---- language mix ----
    for (const lang of new Set(weekConvs.map((c) => c.lang))) {
      if (lang === 'und') continue;
      const inWeek = weekConvs.filter((c) => c.lang === lang);
      if (inWeek.length < p.language.minConvs || appBaseTotal < 30) continue;
      const baseShare = baseConvs.filter((c) => c.lang === lang).length / appBaseTotal;
      const share = inWeek.length / weekConvs.length;
      const pv = binomialUpperTail(inWeek.length, weekConvs.length, Math.max(baseShare, 0.5 / appBaseTotal));
      if (share - baseShare < p.language.minDelta || pv > p.language.p) continue;
      const inWindow = windowConvs.filter((c) => c.lang === lang);
      const numbers: GroupNumbers = { week: measure(inWeek, repeats), window: measure(inWindow, repeats), series: perWeek(mine.filter((c) => c.lang === lang)), expected: baseShare * weekConvs.length, baseShare, appWeek: weekConvs.length, appBase };
      out.push({
        key: `lang:${app}:${lang}`, app, level: 'language', theme: null, lang,
        signals: [{ kind: 'language_shift', excess: inWeek.length - numbers.expected, p: pv }, ...handlingSignals(numbers.window, appBase, inWeek.length, p)],
        numbers, weekIds: inWeek.map((c) => c.id), windowIds: inWindow.map((c) => c.id), topics: topicsOf(inWindow, week),
      });
    }

    // ---- themes ----
    for (const theme of new Set(mine.map((c) => c.theme))) {
      if (theme === null) continue;
      const all = mine.filter((c) => c.theme === theme);
      const inWeek = all.filter((c) => c.week === week);
      const inBase = all.filter((c) => baseSet.has(c.week));
      const inWindow = all.filter((c) => windowSet.has(c.week));
      const baseShare = appBaseTotal > 0 ? inBase.length / appBaseTotal : 0;
      const expected = baseShare * weekConvs.length;
      const numbers: GroupNumbers = { week: measure(inWeek, repeats), window: measure(inWindow, repeats), series: perWeek(all), expected, baseShare, appWeek: weekConvs.length, appBase };
      const signals: Signal[] = [];
      const n = inWeek.length;
      const topics = topicsOf(inWindow, week);

      // New: a topic first seen in the last weeks that already has several shops.
      const cutoff = shiftWeek(week, -(p.fresh.maxAgeWeeks - 1));
      const freshTopics = topics.filter((t) => (topicFirstWeek.get(t.id) ?? '0000') >= cutoff);
      const freshConvs = inWindow.filter((c) => c.week >= cutoff && freshTopics.some((t) => t.id === c.topic));
      const fresh = measure(freshConvs);
      const freshWeek = measure(freshConvs.filter((c) => c.week === week));
      const isNew = fresh.n >= p.fresh.minConvs && fresh.shops >= p.fresh.minShops && freshConvs.some((c) => c.week === week);
      if (isNew) signals.push({ kind: 'new', excess: fresh.n / p.fresh.maxAgeWeeks, p: null });

      if (appBaseTotal >= 30) {
        const up = poissonUpperTail(n, Math.max(expected, 0.05));
        if (n >= p.rising.minConvs && n >= p.rising.minLift * expected && up <= p.rising.p) signals.push({ kind: 'rising', excess: n - expected, p: up });
        const down = poissonLowerTail(n, expected);
        if (expected >= p.falling.minExpected && n <= p.falling.maxRatio * expected && down <= p.falling.p) signals.push({ kind: 'falling', excess: 0.3 * (expected - n), p: down });
      }
      signals.push(...handlingSignals(numbers.window, appBase, n, p));
      if (signals.length === 0) continue;
      out.push({ key: `theme:${theme}`, app, level: 'theme', theme, lang: null, signals, fresh: isNew ? { n: freshWeek.n, shops: freshWeek.shops } : undefined, numbers, weekIds: inWeek.map((c) => c.id), windowIds: inWindow.map((c) => c.id), topics });
    }
  }
  return out;
}

export const HANDLING_KINDS: ReadonlySet<SignalKind> = new Set(['fin_escalation', 'low_csat', 'low_cx', 'repeat_contact']);

/** The signal an insight is filed under: the one that stands for the most requests. */
export function primarySignal(c: Candidate): Signal {
  if (c.level === 'language') return c.signals.find((s) => s.kind === 'language_shift')!;
  // When most of this week's requests are in a newly seen topic, "new" says more than "rising".
  const fresh = c.signals.find((s) => s.kind === 'new');
  if (fresh && c.fresh && c.fresh.n >= 0.6 * c.numbers.week.n) return fresh;
  return [...c.signals].sort((a, b) => b.excess - a.excess)[0]!;
}

/**
 * One number to rank insights by: extra requests a week behind the signals, scaled down when
 * few shops are involved or one shop dominates.
 */
export function impactOf(c: Candidate, p: InsightParams): { impact: number; shops: number; concentrated: boolean } {
  const primary = primarySignal(c);
  const handlingLed = HANDLING_KINDS.has(primary.kind);
  const m = handlingLed ? c.numbers.window : c.numbers.week;
  const shops = primary.kind === 'falling' ? Math.max(m.shops, Math.round(c.numbers.expected)) : m.shops;
  const concentrated = m.n >= 4 && m.topShop / m.n >= p.topShopShare;
  const total = c.signals.reduce((a, s) => a + Math.max(0, s.kind === 'app_volume' ? Math.abs(s.excess) * 0.15 : s.excess), 0);
  const breadth = Math.min(1, Math.sqrt(shops / 10));
  return { impact: Number((total * breadth * (concentrated ? 0.5 : 1)).toFixed(3)), shops, concentrated };
}
