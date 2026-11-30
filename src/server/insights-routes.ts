// The insight feed: the weekly brief, insight cards, the conversations behind them, feedback,
// and weekly series for themes and topics. Everything is read from what the nightly job stored.
import type { FastifyRequest } from 'fastify';
import { CORPUS } from '../ingest/aggregate.js';
import type { Brief, InsightData } from '../insights/build.js';
import { type InsightParams, loadInsightParams, shiftWeek } from '../insights/detect.js';
import { lastCompleteWeek } from '../query/engine.js';
import { HttpError, type RouteModule } from './app.js';

type Query = Record<string, string | undefined>;

interface Row {
  id: number;
  week: string;
  app_key: string;
  key: string;
  kind: string;
  impact: number;
  shops: number;
  status: string;
  reason: string | null;
  title: string;
  confidence: string;
  action: string;
  continuing: number;
  data_json: string;
}

/** The small subset of Markdown the drafts use: paragraphs, numbered and bulleted lists, headings, bold. */
export function markdownToHtml(md: string): string {
  const esc = (t: string) => t.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]!).replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>');
  const out: string[] = [];
  let list: 'ol' | 'ul' | null = null;
  const close = () => {
    if (list) out.push(`</${list}>`);
    list = null;
  };
  for (const raw of md.split('\n')) {
    const line = raw.trim();
    const ol = /^\d+[.)]\s+(.*)$/.exec(line);
    const ul = /^[-*]\s+(.*)$/.exec(line);
    const h = /^#{1,4}\s+(.*)$/.exec(line);
    if (ol || ul) {
      const kind = ol ? 'ol' : 'ul';
      if (list !== kind) {
        close();
        out.push(`<${kind}>`);
        list = kind;
      }
      out.push(`<li>${esc((ol ?? ul)![1]!)}</li>`);
      continue;
    }
    close();
    if (!line) continue;
    out.push(h ? `<h2>${esc(h[1]!)}</h2>` : `<p>${esc(line)}</p>`);
  }
  close();
  return out.join('');
}

export const FEEDBACK_REASONS = ['Not a real change', 'Already knew this', 'Wrong grouping', 'Too small to matter', 'Nothing to act on'];

const WEEK_RE = /^\d{4}-\d{2}-\d{2}$/;

export function insightsRoutes(params: InsightParams = loadInsightParams()): RouteModule {
  return (app, ctx) => {
    const { db } = ctx;
    const firstText = db.prepare('SELECT text FROM messages WHERE conversation_id = ? AND is_dup = 0 ORDER BY seq LIMIT 1');
    const conv = db.prepare("SELECT id, day, app_key AS app, COALESCE(language, 'und') AS lang, segment, rating, shop_id AS shop, topic_sim AS sim, topic_id AS topic FROM conversations WHERE id = ?");
    const snippet = (id: string, max = 280) => {
      const text = ((firstText.get(id) as { text: string } | undefined)?.text ?? '').replace(/\s*\n\s*/g, ' / ');
      return text.length > max ? `${text.slice(0, max)} ...` : text;
    };

    const weekOf = (q: Query): string => {
      const week = q.week && q.week !== '' ? q.week : lastCompleteWeek(ctx.now());
      if (!WEEK_RE.test(week)) throw new HttpError(400, 'week must look like 2026-11-23');
      return week;
    };
    const appOf = (q: Query): string => {
      const key = q.app && q.app !== '' ? q.app : 'all';
      if (key !== 'all' && !ctx.appKeys().includes(key)) throw new HttpError(400, `Unknown app "${key}"`);
      return key;
    };

    const savedDraft = db.prepare("SELECT article_id AS id, url FROM insight_drafts WHERE week = ? AND key = ? AND status = 'saved'");
    const present = (r: Row, feedback: Map<string, { useful: number; reason: string | null }>) => {
      const d = JSON.parse(r.data_json) as InsightData;
      const handlingLed = d.kind === 'fin_escalation' || d.kind === 'low_csat' || d.kind === 'low_cx' || d.kind === 'repeat_contact';
      const ids = handlingLed ? d.windowIds : d.weekIds;
      // Examples: the requests closest to the centre of their topic say most clearly what it is about.
      const examples = ids
        .map((id) => conv.get(id) as { id: string; day: string; lang: string; segment: string; sim: number | null } | undefined)
        .filter((c): c is NonNullable<typeof c> => !!c)
        .sort((a, b) => (b.sim ?? 0) - (a.sim ?? 0))
        .slice(0, 3)
        .map((c) => ({ date: c.day, lang: c.lang, segment: c.segment, snippet: snippet(c.id, 240), intercomUrl: ctx.intercomUrl(c.id) }));
      const fb = feedback.get(r.key);
      return {
        id: r.id, key: r.key, app: r.app_key, kind: r.kind, tag: d.tag, title: r.title, label: d.label, impact: r.impact, shops: r.shops,
        status: r.status, reason: r.reason, confidence: d.confidence, action: d.action, continuing: r.continuing === 1, weeksRunning: d.weeksRunning,
        what: d.what, why: d.why, handling: d.handling.text, gap: { status: d.gap.status, text: d.gap.text, articles: d.gap.articles.slice(0, 2) },
        signals: d.signals.map((s) => ({ kind: s.kind, tag: s.tag })),
        numbers: { week: d.numbers.week.n, shops: d.numbers.week.shops, expected: d.numbers.expected, window: d.numbers.window.n, windowWeeks: d.numbers.windowWeeks, small: d.numbers.small },
        stats: {
          windowWeeks: d.numbers.windowWeeks, requests: d.numbers.window.n, fin: d.numbers.window.fin, escalated: d.numbers.window.escalated, finRate: d.handling.finRate, finBase: d.handling.finBaseRate,
          rated: d.numbers.window.rated, csat: d.handling.csat, csatBase: d.handling.csatBase, repeats: d.numbers.window.repeats, repeatRate: d.handling.repeatRate, repeatBase: d.handling.repeatBaseRate,
          noReply: d.numbers.window.noReply, humanOnly: d.numbers.window.humanOnly,
          cxScored: d.numbers.window.cxScored ?? 0, cxLow: d.numbers.window.cxLow ?? 0, cxLowRate: d.handling.cxLowRate ?? null, cxLowBase: d.handling.cxLowBase ?? null,
          replied: d.numbers.window.replied ?? 0, replyMedian: d.numbers.window.replyMedian ?? null, paid: d.numbers.window.paid ?? 0,
        },
        series: d.numbers.series, scope: handlingLed ? 'window' : 'week', conversations: ids.length,
        theme: d.theme, lang: d.lang, level: d.level, topics: d.topics.slice(0, 5), examples,
        written: d.written ? { asking: d.written.asking, cause: d.written.cause, nextStep: d.written.nextStep, verdict: d.written.article.verdict, articleUrl: d.written.article.url, finGap: d.written.finGap ?? '', draft: d.written.draft ?? null, draftArticle: (savedDraft.get(r.week, r.key) as { id: string; url: string | null } | undefined) ?? null } : null,
        canSaveDraft: !!ctx.deps.createDraftArticle,
        feedback: fb ? { useful: fb.useful === 1, reason: fb.reason } : null,
      };
    };

    /** Requests a week and Fin hand-off rate for a theme or language group over the handling window ending with `week`. */
    const measureGroup = (key: string, week: string): { perWeek: number; finRate: number | null } | null => {
      const [kind, a, b] = key.split(':');
      const from = shiftWeek(week, -(params.handlingWeeks - 1));
      const corpus = CORPUS.replace(/\b(deleted|excluded|merchant_msg_count|week|kind)\b/g, 'c.$1');
      let row: { n: number; fin: number; esc: number } | undefined;
      if (kind === 'theme') row = db.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(c.segment LIKE 'fin_%'), 0) AS fin, COALESCE(SUM(c.segment = 'fin_escalated'), 0) AS esc FROM conversations c JOIN topics t ON t.id = c.topic_id WHERE ${corpus} AND t.theme_id = ? AND c.week >= ? AND c.week <= ?`).get(Number(a), from, week) as typeof row;
      else if (kind === 'lang') row = db.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(c.segment LIKE 'fin_%'), 0) AS fin, COALESCE(SUM(c.segment = 'fin_escalated'), 0) AS esc FROM conversations c WHERE ${corpus} AND c.app_key = ? AND c.language = ? AND c.week >= ? AND c.week <= ?`).get(a, b, from, week) as typeof row;
      if (!row) return null;
      return { perWeek: Number((row.n / params.handlingWeeks).toFixed(1)), finRate: row.fin > 0 ? row.esc / row.fin : null };
    };

    app.post('/api/insights/expected', async (req) => {
      const b = (req.body ?? {}) as Record<string, unknown>;
      const week = String(b.week ?? '');
      const key = String(b.key ?? '');
      if (b.expected === false) {
        db.prepare('DELETE FROM insight_expected WHERE key = ?').run(key);
        return { expected: false };
      }
      const row = WEEK_RE.test(week) ? (db.prepare('SELECT app_key, title, data_json FROM insights WHERE week = ? AND key = ?').get(week, key) as { app_key: string; title: string; data_json: string } | undefined) : undefined;
      if (!row) throw new HttpError(404, 'Insight not found');
      if ((JSON.parse(row.data_json) as InsightData).level === 'app') throw new HttpError(400, 'A volume change cannot be marked as expected');
      db.prepare('INSERT INTO insight_expected (key, app_key, title, created_at) VALUES (?, ?, ?, ?) ON CONFLICT (key) DO UPDATE SET title = excluded.title').run(key, row.app_key, row.title, ctx.now());
      return { expected: true };
    });

    app.post('/api/insights/handled', async (req) => {
      const b = (req.body ?? {}) as Record<string, unknown>;
      const week = String(b.week ?? '');
      const key = String(b.key ?? '');
      if (b.handled === false) {
        db.prepare('DELETE FROM insight_handled WHERE key = ?').run(key);
        return { handled: false };
      }
      const row = WEEK_RE.test(week) ? (db.prepare('SELECT app_key, title, data_json FROM insights WHERE week = ? AND key = ?').get(week, key) as { app_key: string; title: string; data_json: string } | undefined) : undefined;
      if (!row) throw new HttpError(404, 'Insight not found');
      const d = JSON.parse(row.data_json) as InsightData;
      if (d.level === 'app') throw new HttpError(400, 'A volume change cannot be marked as handled');
      const snapshot = { perWeek: Number((d.numbers.window.n / d.numbers.windowWeeks).toFixed(1)), finRate: d.handling.finRate };
      db.prepare('INSERT INTO insight_handled (key, app_key, title, tag, week, snapshot_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (key) DO UPDATE SET app_key = excluded.app_key, title = excluded.title, tag = excluded.tag, week = excluded.week, snapshot_json = excluded.snapshot_json, created_at = excluded.created_at').run(key, row.app_key, row.title, d.tag, week, JSON.stringify(snapshot), ctx.now());
      return { handled: true };
    });

    app.post('/api/insights/draft-article', async (req) => {
      const b = (req.body ?? {}) as Record<string, unknown>;
      const week = String(b.week ?? '');
      const key = String(b.key ?? '');
      if (!ctx.deps.createDraftArticle) throw new HttpError(409, 'No Intercom token is configured on the server');
      const row = WEEK_RE.test(week) ? (db.prepare('SELECT id, data_json FROM insights WHERE week = ? AND key = ?').get(week, key) as { id: number; data_json: string } | undefined) : undefined;
      if (!row) throw new HttpError(404, 'Insight not found');
      const d = JSON.parse(row.data_json) as InsightData;
      if (!d.written?.draft) throw new HttpError(400, 'This insight has no draft');
      const saved = db.prepare('SELECT status, article_id AS id, url FROM insight_drafts WHERE week = ? AND key = ?').get(week, key) as { status: string; id: string | null; url: string | null } | undefined;
      if (saved?.status === 'saved') return { article: { id: saved.id, url: saved.url }, existing: true };
      if (saved) throw new HttpError(409, 'This draft is already being saved');
      // The pending row is written before the call, so a second click cannot create a second article.
      db.prepare("INSERT INTO insight_drafts (week, key, status, created_at) VALUES (?, ?, 'pending', ?)").run(week, key, ctx.now());
      let article: { id: string; url: string | null };
      try {
        // Always a new, unpublished article. Published content is never touched.
        article = await ctx.deps.createDraftArticle(d.written.draft.title, markdownToHtml(d.written.draft.body));
      } catch {
        db.prepare("DELETE FROM insight_drafts WHERE week = ? AND key = ? AND status = 'pending'").run(week, key);
        throw new HttpError(502, 'Intercom did not accept the draft');
      }
      db.prepare("UPDATE insight_drafts SET status = 'saved', article_id = ?, url = ? WHERE week = ? AND key = ?").run(article.id, article.url, week, key);
      return { article, existing: false };
    });

    app.get('/api/insights', async (req: FastifyRequest<{ Querystring: Query }>) => {
      const week = weekOf(req.query);
      const appKey = appOf(req.query);
      const floor = appKey === 'all' ? params.floorAll : params.floorApp;
      const rows = db.prepare(`SELECT * FROM insights WHERE week = ? ${appKey === 'all' ? '' : 'AND app_key = ?'} ORDER BY impact DESC`).all(...(appKey === 'all' ? [week] : [week, appKey])) as Row[];
      const feedback = new Map((db.prepare('SELECT key, useful, reason FROM insight_feedback WHERE week = ?').all(week) as Array<{ key: string; useful: number; reason: string | null }>).map((f) => [f.key, f]));
      // Earlier feedback on the same theme carries forward: each "not useful" in the 8 weeks
      // before halves its rank, two or more hide it, and a "useful" lifts it a little.
      const past = new Map((db.prepare('SELECT key, SUM(useful = 0) AS no, SUM(useful = 1) AS yes FROM insight_feedback WHERE week < ? AND week >= ? GROUP BY key').all(week, shiftWeek(week, -8)) as Array<{ key: string; no: number; yes: number }>).map((f) => [f.key, f]));
      const muted = (r: Row) => (past.get(r.key)?.no ?? 0) >= 2;
      const rank = (r: Row) => r.impact * 0.5 ** (past.get(r.key)?.no ?? 0) * ((past.get(r.key)?.yes ?? 0) > 0 ? 1.25 : 1);
      rows.sort((a, b) => rank(b) - rank(a));
      // Handled insights leave the lists for 12 weeks and are tracked separately.
      const handledRows = (db.prepare('SELECT key, app_key, title, tag, week, snapshot_json FROM insight_handled WHERE week <= ? AND week >= ?').all(week, shiftWeek(week, -12)) as Array<{ key: string; app_key: string; title: string; tag: string; week: string; snapshot_json: string }>).filter((x) => appKey === 'all' || x.app_key === appKey);
      const isHandled = new Set(handledRows.map((x) => x.key));
      // Marked as expected: by design, so not flagged again until the mark is removed.
      const isExpected = new Set((db.prepare('SELECT key FROM insight_expected').all() as Array<{ key: string }>).map((x) => x.key));
      const visible = rows.filter((r) => r.status === 'shown' && r.shops >= floor && !muted(r) && !isHandled.has(r.key) && !isExpected.has(r.key));
      const hidden = rows.filter((r) => (!(r.status === 'shown' && r.shops >= floor && !muted(r)) || isExpected.has(r.key)) && !isHandled.has(r.key));
      const briefRow = db.prepare('SELECT data_json FROM briefs WHERE week = ? AND app_key = ?').get(week, appKey) as { data_json: string } | undefined;
      const computed = (db.prepare('SELECT MAX(created_at) AS at FROM insights WHERE week = ?').get(week) as { at: number | null }).at;
      const apps = (db.prepare(`SELECT app_key AS app, COUNT(*) AS n FROM conversations WHERE ${CORPUS} AND week = ? GROUP BY app_key ORDER BY n DESC`).all(week) as Array<{ app: string; n: number }>).map((r) => r.app);
      const order = ctx.appKeys();
      return {
        week, weekEnd: new Date(Date.parse(`${week}T00:00:00Z`) + 6 * 86400_000).toISOString().slice(0, 10),
        lastCompleteWeek: lastCompleteWeek(ctx.now()), app: appKey,
        apps: order.filter((k) => apps.includes(k) || rows.some((r) => r.app_key === k)),
        computedAt: computed, floor, topCount: params.topPerTab,
        brief: briefRow ? (JSON.parse(briefRow.data_json) as Brief) : null,
        insights: visible.filter((r) => r.continuing === 0).map((r) => present(r, feedback)),
        continuing: visible.filter((r) => r.continuing === 1).map((r) => present(r, feedback)),
        hidden: hidden.map((r) => ({ expected: isExpected.has(r.key), key: r.key, app: r.app_key, title: r.title, tag: (JSON.parse(r.data_json) as InsightData).tag, shops: r.shops, reason: isExpected.has(r.key) ? 'you marked it as expected' : r.status === 'hidden' ? (r.reason ?? 'hidden') : muted(r) ? `you marked it not useful ${past.get(r.key)!.no} times` : `fewer than ${floor} shops (shown on the app tab)` })),
        handled: handledRows.map((x) => ({ key: x.key, app: x.app_key, title: x.title, tag: x.tag, markedWeek: x.week, weeksSince: Math.round((Date.parse(week) - Date.parse(x.week)) / (7 * 86400_000)), then: JSON.parse(x.snapshot_json) as { perWeek: number; finRate: number | null }, now: x.week < week ? measureGroup(x.key, week) : null })),
        feedbackReasons: FEEDBACK_REASONS,
        events: db.prepare('SELECT date, COALESCE(end_date, date) AS endDate, label FROM events WHERE date <= ? AND COALESCE(end_date, date) >= ? ORDER BY date').all(shiftWeek(week, 1), week),
      };
    });

    app.get('/api/insights/conversations', async (req: FastifyRequest<{ Querystring: Query }>) => {
      const week = weekOf(req.query);
      const row = db.prepare('SELECT data_json, title FROM insights WHERE week = ? AND key = ?').get(week, String(req.query.key ?? '')) as { data_json: string; title: string } | undefined;
      if (!row) throw new HttpError(404, 'Insight not found');
      const d = JSON.parse(row.data_json) as InsightData;
      const ids = req.query.scope === 'window' ? d.windowIds : d.weekIds;
      const page = Math.max(1, Number(req.query.page ?? 1) || 1);
      const perPage = 15;
      const all = ids
        .map((id) => conv.get(id) as { id: string; day: string; app: string; lang: string; segment: string; rating: number | null; shop: string | null; topic: number | null } | undefined)
        .filter((c): c is NonNullable<typeof c> => !!c)
        .sort((a, b) => (a.day < b.day ? 1 : -1));
      const topicTitle = db.prepare('SELECT title FROM topics WHERE id = ?');
      return {
        title: row.title, total: all.length, shops: new Set(all.map((c) => c.shop ?? c.id)).size, page, perPage,
        rows: all.slice((page - 1) * perPage, page * perPage).map((c) => ({
          id: c.id, date: c.day, app: c.app, lang: c.lang, segment: c.segment, rating: c.rating, shop: c.shop,
          topic: c.topic !== null ? ((topicTitle.get(c.topic) as { title: string | null } | undefined)?.title ?? null) : null,
          snippet: snippet(c.id), intercomUrl: ctx.intercomUrl(c.id),
        })),
      };
    });

    app.post('/api/insights/feedback', async (req) => {
      const b = (req.body ?? {}) as Record<string, unknown>;
      const week = String(b.week ?? '');
      const key = String(b.key ?? '');
      if (!WEEK_RE.test(week) || !db.prepare('SELECT 1 FROM insights WHERE week = ? AND key = ?').get(week, key)) throw new HttpError(404, 'Insight not found');
      if (b.useful === null) {
        db.prepare('DELETE FROM insight_feedback WHERE week = ? AND key = ?').run(week, key);
        return { feedback: null };
      }
      if (typeof b.useful !== 'boolean') throw new HttpError(400, 'useful must be true, false or null');
      const reason = b.reason ? String(b.reason).slice(0, 80) : null;
      if (reason && !FEEDBACK_REASONS.includes(reason)) throw new HttpError(400, 'Unknown reason');
      db.prepare('INSERT INTO insight_feedback (week, key, useful, reason, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (week, key) DO UPDATE SET useful = excluded.useful, reason = excluded.reason, created_at = excluded.created_at').run(week, key, b.useful ? 1 : 0, reason, ctx.now());
      return { feedback: { useful: b.useful, reason } };
    });

    // ---- weekly series for themes and topics (chart view) ----
    app.get('/api/groups', async (req: FastifyRequest<{ Querystring: Query }>) => {
      const appKey = appOf(req.query);
      const where = appKey === 'all' ? '' : 'AND th.app_key = ?';
      const args = appKey === 'all' ? [] : [appKey];
      const themes = db.prepare(`SELECT th.id, th.app_key AS app, th.title, th.label, COALESCE(SUM(t.size), 0) AS size, COUNT(t.id) AS topics FROM themes th LEFT JOIN topics t ON t.theme_id = th.id WHERE th.title IS NOT NULL ${where} GROUP BY th.id ORDER BY size DESC`).all(...args);
      const topics = db.prepare(`SELECT th.id AS theme, t.id, t.app_key AS app, t.title, t.label, t.size FROM topics t JOIN themes th ON th.id = t.theme_id WHERE t.title IS NOT NULL ${where} ORDER BY t.size DESC`).all(...args);
      return { themes, topics };
    });

    app.get('/api/groups/series', async (req: FastifyRequest<{ Querystring: Query }>) => {
      const q = req.query;
      const to = q.to && WEEK_RE.test(q.to) ? q.to : new Date(ctx.now() * 1000).toISOString().slice(0, 10);
      const from = q.from && WEEK_RE.test(q.from) ? q.from : new Date(Date.parse(`${to}T00:00:00Z`) - 365 * 86400_000).toISOString().slice(0, 10);
      const ids = (value: string | undefined) => (value ?? '').split(',').map((v) => Number(v)).filter((n) => Number.isInteger(n) && n > 0).slice(0, 8);
      const weeks = (db.prepare(`SELECT DISTINCT week FROM conversations WHERE ${CORPUS} AND day >= ? AND day <= ? ORDER BY week`).all(from, to) as Array<{ week: string }>).map((r) => r.week);
      const totals = new Map((db.prepare(`SELECT week, app_key AS app, COUNT(*) AS n FROM conversations WHERE ${CORPUS} AND day >= ? AND day <= ? GROUP BY week, app_key`).all(from, to) as Array<{ week: string; app: string; n: number }>).map((r) => [`${r.week}|${r.app}`, r.n]));
      const series: Array<{ key: string; label: string; app: string; kind: 'theme' | 'topic'; points: Array<{ n: number; N: number; shops: number }> }> = [];
      const add = (kind: 'theme' | 'topic', id: number) => {
        const meta = (kind === 'theme' ? db.prepare('SELECT title, app_key AS app FROM themes WHERE id = ?') : db.prepare('SELECT title, app_key AS app FROM topics WHERE id = ?')).get(id) as { title: string | null; app: string } | undefined;
        if (!meta) return;
        const sql = kind === 'theme'
          ? `SELECT c.week, COUNT(*) AS n, COUNT(DISTINCT c.shop_key) AS shops FROM conversations c JOIN topics t ON t.id = c.topic_id WHERE ${CORPUS.replace(/\b(deleted|excluded|merchant_msg_count|week|kind)\b/g, 'c.$1')} AND t.theme_id = ? AND c.day >= ? AND c.day <= ? GROUP BY c.week`
          : `SELECT week, COUNT(*) AS n, COUNT(DISTINCT shop_key) AS shops FROM conversations WHERE ${CORPUS} AND topic_id = ? AND day >= ? AND day <= ? GROUP BY week`;
        const counts = new Map((db.prepare(sql).all(id, from, to) as Array<{ week: string; n: number; shops: number }>).map((r) => [r.week, r]));
        series.push({ key: `${kind}:${id}`, label: meta.title ?? `${kind} ${id}`, app: meta.app, kind, points: weeks.map((w) => ({ n: counts.get(w)?.n ?? 0, shops: counts.get(w)?.shops ?? 0, N: totals.get(`${w}|${meta.app}`) ?? 0 })) });
      };
      for (const id of ids(q.themes)) add('theme', id);
      for (const id of ids(q.topics)) add('topic', id);
      return { weeks, series };
    });
  };
}
