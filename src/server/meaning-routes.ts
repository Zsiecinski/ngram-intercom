// Search by meaning: the query is embedded on this machine and compared with the stored request
// vectors, so "can't see the chart" finds "size guide is not showing" in any language. Nothing
// leaves the server. The model loads on first use and stays in memory.
import type { FastifyRequest } from 'fastify';
import { CORPUS } from '../ingest/aggregate.js';
import { center, dot, normalize, type Vec } from '../topics/cluster.js';
import { createLocalEmbedder, DEFAULT_MODEL, type Embedder, fromInt8 } from '../topics/embed.js';
import { bufferToF32, corpusMeans } from '../topics/store.js';
import { HttpError, type RouteModule } from './app.js';

type Query = Record<string, string | undefined>;

/** A request counts as a match at this similarity to the query (both mean-centred). */
export const MEANING_MIN_SIM = 0.4;

interface Stored {
  id: string;
  week: string;
  day: string;
  app: string;
  shop: string | null;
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
          .prepare(`SELECT c.id, c.week, c.day, c.app_key AS app, c.shop_key AS shop, COALESCE(c.language, 'und') AS lang, e.vec FROM conversations c JOIN embeddings e ON e.conversation_id = c.id WHERE e.model = ? AND ${CORPUS.replace(/\b(deleted|excluded|merchant_msg_count|week|kind)\b/g, 'c.$1')}`)
          .all(DEFAULT_MODEL) as Array<{ id: string; week: string; day: string; app: string; shop: string | null; lang: string; vec: Buffer }>;
        const items: Stored[] = means ? rows.map((r) => ({ id: r.id, week: r.week, day: r.day, app: r.app, shop: r.shop, vec: center(fromInt8(r.vec), means.byLang.get(r.lang) ?? means.all) })) : [];
        return { means, items };
      }).value;

    const scored = async (q: Query) => {
      const text = (q.q ?? '').trim();
      if (text.length < 3 || text.length > 300) throw new HttpError(400, 'Type 3 to 300 characters to search by meaning');
      const { means, items } = index();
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
      return { text, query, inScope, min, from, to };
    };

    app.get('/api/meaning/series', async (req: FastifyRequest<{ Querystring: Query }>) => {
      const { text, query, inScope, min } = await scored(req.query);
      const weeks = [...new Set(inScope.map((x) => x.week))].sort();
      const at = new Map(weeks.map((w, i) => [w, i]));
      const points = weeks.map(() => ({ n: 0, N: 0, shops: 0 }));
      const shops = weeks.map(() => new Set<string>());
      for (const x of inScope) {
        const p = points[at.get(x.week)!]!;
        p.N += 1;
        if (dot(query, x.vec) >= min) {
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
        note: `Requests at least ${Math.round(min * 100)}% similar in meaning to the query, in any language.`,
      };
    });

    app.get('/api/meaning/conversations', async (req: FastifyRequest<{ Querystring: Query }>) => {
      const { query, inScope, min } = await scored(req.query);
      const week = String(req.query.week ?? '');
      const hits = inScope.filter((x) => x.week === week).map((x) => ({ x, s: dot(query, x.vec) })).filter((h) => h.s >= min).sort((a, b) => b.s - a.s);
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
