// Search by meaning: the query is embedded on this machine and compared with the stored request
// vectors, so "can't see the chart" finds "size guide is not showing" in any language. Nothing
// leaves the server. The model loads on first use and stays in memory.
import type { FastifyRequest } from 'fastify';
import { CORPUS } from '../ingest/aggregate.js';
import { center, dot, normalize, type Vec } from '../topics/cluster.js';
import { createLocalEmbedder, DEFAULT_MODEL, type Embedder, fromInt8 } from '../topics/embed.js';
import { bufferToF32, corpusMeans } from '../topics/store.js';
import { checkAnswer, OUTCOME_NAMES } from '../insights/write.js';
import { HttpError, type RouteModule } from './app.js';
import { ASK_MAX_DAYS, askFloor, askRange } from './ask-range.js';

type Query = Record<string, string | undefined>;

/**
 * A request matches when it is itself this similar to the query, or when it belongs to a topic
 * whose centre is close to the query. Measured on real data, a direct cut-off alone finds about
 * a fifth of a topic's requests at 49% precision; going through topics finds most of them.
 */
export const MEANING_MIN_SIM = 0.5;
/** Topics count when their centre is at least this similar and within TOPIC_MARGIN of the best one (0.2 keeps the near-duplicate topics of one subject together). */
export const TOPIC_MIN_SIM = 0.5;
export const TOPIC_MARGIN = 0.2;

interface Stored {
  id: string;
  week: string;
  day: string;
  app: string;
  shop: string | null;
  topic: number | null;
  vec: Vec;
}

export function meaningRoutes(dataDir: string, makeEmbedder: (dir: string) => Promise<Embedder> = createLocalEmbedder): RouteModule {
  return (app, ctx) => {
    const { db } = ctx;
    let embedder: Promise<Embedder> | null = null;
    const getEmbedder = () => (embedder ??= makeEmbedder(dataDir).catch((err: unknown) => {
      embedder = null;
      throw err;
    }));

    const index = () =>
      ctx.cached('meaning-index', () => {
        const means = corpusMeans(db, DEFAULT_MODEL);
        const rows = db
          .prepare(`SELECT c.id, c.week, c.day, c.app_key AS app, c.shop_key AS shop, c.topic_id AS topic, COALESCE(c.language, 'und') AS lang, e.vec FROM conversations c JOIN embeddings e ON e.conversation_id = c.id WHERE e.model = ? AND ${CORPUS.replace(/\b(deleted|excluded|merchant_msg_count|week|kind)\b/g, 'c.$1')}`)
          .all(DEFAULT_MODEL) as Array<{ id: string; week: string; day: string; app: string; shop: string | null; topic: number | null; lang: string; vec: Buffer }>;
        const items: Stored[] = means ? rows.map((r) => ({ id: r.id, week: r.week, day: r.day, app: r.app, shop: r.shop, topic: r.topic, vec: center(fromInt8(r.vec), means.byLang.get(r.lang) ?? means.all) })) : [];
        const topics = (db.prepare('SELECT id, app_key AS app, centroid FROM topics WHERE theme_id IS NOT NULL').all() as Array<{ id: number; app: string; centroid: Buffer }>).map((t) => ({ id: t.id, app: t.app, centroid: bufferToF32(t.centroid) }));
        return { means, items, topics };
      }).value;

    const scored = async (q: Query) => {
      const text = (q.q ?? '').trim();
      if (text.length < 3 || text.length > 300) throw new HttpError(400, 'Type 3 to 300 characters to search by meaning');
      const { means, items, topics } = index();
      if (!means || items.length === 0) throw new HttpError(409, 'No request vectors yet. The nightly topics step creates them.');
      let model: Embedder;
      try {
        model = await getEmbedder();
      } catch {
        throw new HttpError(503, 'The local language model could not be loaded on this server.');
      }
      const [raw] = await model.embed([text]);
      const query = normalize(center(raw!, means.all));
      const to = q.to && /^\d{4}-\d{2}-\d{2}$/.test(q.to) ? q.to : new Date(ctx.now() * 1000).toISOString().slice(0, 10);
      const from = q.from && /^\d{4}-\d{2}-\d{2}$/.test(q.from) ? q.from : new Date(Date.parse(`${to}T00:00:00Z`) - 365 * 86400_000).toISOString().slice(0, 10);
      const apps = new Set((q.apps ?? '').split(',').filter(Boolean));
      const inScope = items.filter((x) => x.day >= from && x.day <= to && (apps.size === 0 || apps.has(x.app)));
      const min = Math.min(0.9, Math.max(0.2, Number(q.min ?? MEANING_MIN_SIM) || MEANING_MIN_SIM));
      // Topics close to the query, judged per app so one app's best match does not hide another's.
      const near = new Set<number>();
      for (const key of new Set(topics.map((t) => t.app))) {
        if (apps.size > 0 && !apps.has(key)) continue;
        const sims = topics.filter((t) => t.app === key).map((t) => ({ id: t.id, s: dot(query, t.centroid) }));
        const best = Math.max(-1, ...sims.map((x) => x.s));
        for (const x of sims) if (x.s >= TOPIC_MIN_SIM && x.s >= best - TOPIC_MARGIN) near.add(x.id);
      }
      const matches = (x: Stored): number | null => {
        const s = dot(query, x.vec);
        return s >= min || (x.topic !== null && near.has(x.topic)) ? s : null;
      };
      return { text, query, inScope, min, from, to, matches, topicCount: near.size };
    };

    app.get('/api/meaning/series', async (req: FastifyRequest<{ Querystring: Query }>) => {
      const { text, query, inScope, matches, topicCount } = await scored(req.query);
      const weeks = [...new Set(inScope.map((x) => x.week))].sort();
      const at = new Map(weeks.map((w, i) => [w, i]));
      const points = weeks.map(() => ({ n: 0, N: 0, shops: 0 }));
      const shops = weeks.map(() => new Set<string>());
      for (const x of inScope) {
        const p = points[at.get(x.week)!]!;
        p.N += 1;
        if (matches(x) !== null) {
          p.n += 1;
          shops[at.get(x.week)!]!.add(x.shop ?? x.id);
        }
      }
      points.forEach((p, i) => (p.shops = shops[i]!.size));
      // Themes and topics whose centre is closest to the query, as a way in.
      const near = (table: 'themes' | 'topics', kind: 'theme' | 'topic') =>
        (db.prepare(`SELECT id, app_key AS app, title, centroid FROM ${table} WHERE title IS NOT NULL`).all() as Array<{ id: number; app: string; title: string; centroid: Buffer }>)
          .map((t) => ({ kind, id: t.id, title: t.title, app: t.app, similarity: Number(dot(query, bufferToF32(t.centroid)).toFixed(3)) }))
          .sort((a, b) => b.similarity - a.similarity)
          .slice(0, 4);
      return {
        weeks,
        series: [{ key: 'meaning', label: `Means: ${text}`, app: '', kind: 'meaning', points }],
        related: [...near('themes', 'theme'), ...near('topics', 'topic')].filter((r) => r.similarity >= 0.35),
        note: topicCount > 0 ? `Requests in the ${topicCount} closest topic${topicCount === 1 ? '' : 's'}, plus any request that itself means the same, in any language.` : 'No topic is close to this query, so only requests that themselves mean the same are counted.',
      };
    });

    app.post('/api/ask', async (req) => {
      const b = (req.body ?? {}) as Record<string, unknown>;
      const ask = ctx.deps.ask;
      if (!ask) throw new HttpError(409, 'Asking questions needs INSIGHT_MODE=redacted_text and an API key on the server');
      const asked = String(b.q ?? '');
      const { days, topic } = askRange(asked, b.days);
      const to = new Date(ctx.now() * 1000).toISOString().slice(0, 10);
      const from = new Date((ctx.now() - days * 86400) * 1000).toISOString().slice(0, 10);
      const widest = new Date((ctx.now() - ASK_MAX_DAYS * 86400) * 1000).toISOString().slice(0, 10);
      const { text, query, inScope, matches } = await scored({ q: topic, apps: b.app && b.app !== 'all' ? String(b.app) : '', from: widest, to });
      // Matching uses the subject alone; the answer is written to the question as it was asked.
      const question = asked.trim().slice(0, 300) || text;
      // The cut-off is worked out over the longest period a question may cover, then applied to
      // the period asked for. Every period therefore uses the same bar, and a longer one can
      // never return fewer requests than a shorter one.
      const scoredAll = inScope.map((x) => ({ x, s: dot(query, x.vec) }));
      const floor = askFloor(scoredAll.map((h) => h.s));
      const hits = scoredAll.filter((h) => h.x.day >= from && (h.s >= floor || matches(h.x) !== null)).sort((a, c) => c.s - a.s);
      const names = new Map((db.prepare('SELECT key, name FROM apps').all() as Array<{ key: string; name: string }>).map((a) => [a.key, a.name]));
      const first = db.prepare('SELECT text FROM messages WHERE conversation_id = ? AND is_dup = 0 ORDER BY seq LIMIT 1');
      const meta = db.prepare("SELECT segment, COALESCE(language, 'und') AS lang FROM conversations WHERE id = ?");
      const top = hits.slice(0, 30).map((h) => ({ h, m: meta.get(h.x.id) as { segment: string; lang: string }, text: ((first.get(h.x.id) as { text: string } | undefined)?.text ?? '') }));
      const byApp = new Map<string, number>();
      for (const h of hits) byApp.set(h.x.app, (byApp.get(h.x.app) ?? 0) + 1);
      const handed = hits.filter((h) => (meta.get(h.x.id) as { segment: string }).segment === 'fin_escalated').length;
      const facts = [
        `${hits.length} matching requests in the last ${days} days, from ${new Set(hits.map((h) => h.x.shop ?? h.x.id)).size} shops.`,
        ...[...byApp].sort((a, c) => c[1] - a[1]).slice(0, 5).map(([k, n]) => `${names.get(k) ?? k}: ${n} request${n === 1 ? "" : "s"}.`),
        `Fin handed ${handed} of the ${hits.length} to a person.`,
      ];
      if (hits.length === 0) return { question, answer: `Nothing in the last ${days} days matches that question.`, matched: 0, days, facts: [], conversations: [] };
      const input = { question, facts, excerpts: top.map((t) => ({ app: names.get(t.h.x.app) ?? t.h.x.app, date: t.h.x.day, lang: t.m.lang, outcome: OUTCOME_NAMES[t.m.segment] ?? t.m.segment, text: t.text })) };
      const raw = await ask.fn(input, ask.model);
      const answer = raw ? checkAnswer(raw.answer, input) : '';
      const order = [...new Set([...(raw?.used ?? []).filter((i) => i >= 0 && i < top.length), ...top.map((_, i) => i)])].slice(0, 10);
      return {
        question, answer: answer || 'No answer could be written from these requests. The closest ones are listed below.', matched: hits.length, days, facts, floor: Number(floor.toFixed(3)), top: hits.slice(0, 12).map((h) => Number(h.s.toFixed(3))),
        conversations: order.map((i) => ({ date: top[i]!.h.x.day, app: top[i]!.h.x.app, lang: top[i]!.m.lang, segment: top[i]!.m.segment, snippet: top[i]!.text.replace(/\s*\n\s*/g, ' / ').slice(0, 280), intercomUrl: ctx.intercomUrl(top[i]!.h.x.id) })),
      };
    });

    app.get('/api/meaning/conversations', async (req: FastifyRequest<{ Querystring: Query }>) => {
      const { inScope, matches } = await scored(req.query);
      const week = String(req.query.week ?? '');
      const hits = inScope.filter((x) => x.week === week).map((x) => ({ x, s: matches(x) })).filter((h): h is { x: Stored; s: number } => h.s !== null).sort((a, b) => b.s - a.s);
      const first = db.prepare('SELECT text FROM messages WHERE conversation_id = ? AND is_dup = 0 ORDER BY seq LIMIT 1');
      const meta = db.prepare("SELECT segment, rating, COALESCE(language, 'und') AS lang FROM conversations WHERE id = ?");
      return {
        total: hits.length, shops: new Set(hits.map((h) => h.x.shop ?? h.x.id)).size,
        rows: hits.slice(0, 40).map((h) => {
          const m = meta.get(h.x.id) as { segment: string; rating: number | null; lang: string };
          const text = ((first.get(h.x.id) as { text: string } | undefined)?.text ?? '').replace(/\s*\n\s*/g, ' / ');
          return { id: h.x.id, date: h.x.day, app: h.x.app, ...m, similarity: Number(h.s.toFixed(2)), snippet: text.length > 280 ? `${text.slice(0, 280)} ...` : text, intercomUrl: ctx.intercomUrl(h.x.id) };
        }),
      };
    });

    app.get('/api/groups/conversations', async (req: FastifyRequest<{ Querystring: Query }>) => {
      const [kind, idText] = String(req.query.key ?? '').split(':');
      const id = Number(idText);
      const week = String(req.query.week ?? '');
      if ((kind !== 'theme' && kind !== 'topic') || !Number.isInteger(id)) throw new HttpError(400, 'key must look like theme:12 or topic:34');
      const where = kind === 'theme' ? 'c.topic_id IN (SELECT id FROM topics WHERE theme_id = ?)' : 'c.topic_id = ?';
      const rows = db.prepare(`SELECT c.id, c.day AS date, c.app_key AS app, c.segment, c.rating, COALESCE(c.language, 'und') AS lang, c.shop_key AS shop FROM conversations c WHERE ${CORPUS.replace(/\b(deleted|excluded|merchant_msg_count|week|kind)\b/g, 'c.$1')} AND ${where} AND c.week = ? ORDER BY c.topic_sim DESC LIMIT 60`).all(id, week) as Array<{ id: string; date: string; app: string; segment: string; rating: number | null; lang: string; shop: string | null }>;
      const first = db.prepare('SELECT text FROM messages WHERE conversation_id = ? AND is_dup = 0 ORDER BY seq LIMIT 1');
      return {
        total: rows.length, shops: new Set(rows.map((r) => r.shop ?? r.id)).size,
        rows: rows.map((r) => {
          const text = ((first.get(r.id) as { text: string } | undefined)?.text ?? '').replace(/\s*\n\s*/g, ' / ');
          return { id: r.id, date: r.date, app: r.app, segment: r.segment, rating: r.rating, lang: r.lang, snippet: text.length > 280 ? `${text.slice(0, 280)} ...` : text, intercomUrl: ctx.intercomUrl(r.id) };
        }),
      };
    });
  };
}
