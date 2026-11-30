// Help articles, read from the Intercom Articles API (read only) and compared with what
// merchants ask. Articles are public help center content: no merchant data is involved, and
// nothing is sent anywhere. The comparison runs on the local embedding model.
import type { Db } from '../db/schema.js';
import { textHash } from '../ingest/clean.js';
import { htmlToText } from '../ingest/html.js';
import type { IntercomClient } from '../intercom/client.js';
import { normalize, type Vec } from '../topics/cluster.js';
import { type Embedder, fromInt8, toInt8 } from '../topics/embed.js';
import type { InsightParams } from './detect.js';

interface ArticleApi {
  id: string | number;
  title?: string | null;
  description?: string | null;
  body?: string | null;
  state?: string | null;
  url?: string | null;
  updated_at?: number | null;
}

interface ArticlePage {
  data?: ArticleApi[];
  pages?: { page?: number; total_pages?: number };
}

/** "https://intercom.help/kiwi-sizing-chart/en/articles/1-x" gives the help center and locale. */
export function parseArticleUrl(url: string | null | undefined): { helpCenter: string | null; locale: string | null } {
  if (!url) return { helpCenter: null, locale: null };
  try {
    const parts = new URL(url).pathname.split('/').filter(Boolean);
    const i = parts.indexOf('articles');
    if (i >= 2) return { helpCenter: parts[i - 2]!, locale: parts[i - 1]!.toLowerCase().slice(0, 2) };
    if (i === 1) return { helpCenter: null, locale: parts[0]!.toLowerCase().slice(0, 2) };
  } catch {
    /* not a URL */
  }
  return { helpCenter: null, locale: null };
}

/** The text that stands for an article: its title, summary and opening. */
export function articleText(a: ArticleApi): string {
  const body = htmlToText(a.body ?? '').replace(/\s+/g, ' ').trim();
  return [a.title ?? '', a.description ?? '', body].filter(Boolean).join('. ').slice(0, 900);
}

export interface ArticleSync {
  fetched: number;
  published: number;
  embedded: number;
  removed: number;
  byApp: Record<string, number>;
  unmapped: Record<string, number>;
}

/** Fetches every article, keeps the published ones, and embeds new or changed ones locally. */
export async function syncArticles(db: Db, client: IntercomClient, embedder: Embedder, p: InsightParams, now: number): Promise<ArticleSync> {
  const result: ArticleSync = { fetched: 0, published: 0, embedded: 0, removed: 0, byApp: {}, unmapped: {} };
  const seen = new Set<string>();
  const have = new Map((db.prepare('SELECT id, text_hash, model FROM articles').all() as Array<{ id: string; text_hash: string | null; model: string | null }>).map((r) => [r.id, r]));
  const upsert = db.prepare(
    `INSERT INTO articles (id, app_key, help_center, locale, title, url, state, text_hash, vec, model, updated_at, fetched_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET app_key = excluded.app_key, help_center = excluded.help_center, locale = excluded.locale, title = excluded.title, url = excluded.url, state = excluded.state,
       text_hash = excluded.text_hash, vec = COALESCE(excluded.vec, articles.vec), model = COALESCE(excluded.model, articles.model), updated_at = excluded.updated_at, fetched_at = excluded.fetched_at`,
  );
  const pending: Array<{ a: ArticleApi; text: string; hash: string; app: string | null; helpCenter: string | null; locale: string | null }> = [];
  for (let page = 1; page <= 200; page++) {
    const res = await client.request<ArticlePage>('GET', '/articles', { query: { page, per_page: 100 } });
    const data = res.data ?? [];
    result.fetched += data.length;
    for (const a of data) {
      if (a.state !== 'published' || !a.url || !a.title) continue;
      const { helpCenter, locale } = parseArticleUrl(a.url);
      const app = helpCenter ? (p.helpCenters[helpCenter] ?? null) : null;
      if (!app) result.unmapped[helpCenter ?? 'none'] = (result.unmapped[helpCenter ?? 'none'] ?? 0) + 1;
      else result.byApp[app] = (result.byApp[app] ?? 0) + 1;
      const text = articleText(a);
      pending.push({ a, text, hash: textHash(text), app, helpCenter, locale });
      seen.add(String(a.id));
      result.published += 1;
    }
    if (data.length === 0 || page >= (res.pages?.total_pages ?? page)) break;
  }
  for (let i = 0; i < pending.length; i += 16) {
    const batch = pending.slice(i, i + 16);
    const stale = batch.filter((x) => {
      const old = have.get(String(x.a.id));
      return !old || old.text_hash !== x.hash || old.model !== embedder.model;
    });
    const vectors = stale.length ? await embedder.embed(stale.map((x) => x.text), 'passage') : [];
    db.transaction(() => {
      for (const x of batch) {
        const j = stale.indexOf(x);
        upsert.run(String(x.a.id), x.app, x.helpCenter, x.locale, String(x.a.title).slice(0, 300), x.a.url, x.a.state, x.hash, j >= 0 ? toInt8(vectors[j]!) : null, j >= 0 ? embedder.model : null, x.a.updated_at ?? null, now);
      }
    })();
    result.embedded += stale.length;
  }
  // Articles that are gone or unpublished leave the table, but only after a complete listing.
  if (result.fetched > 0) {
    const gone = [...have.keys()].filter((id) => !seen.has(id));
    const del = db.prepare('DELETE FROM articles WHERE id = ?');
    db.transaction(() => gone.forEach((id) => del.run(id)))();
    result.removed = gone.length;
  }
  return result;
}

export interface GapArticle {
  title: string;
  url: string | null;
  locale: string | null;
  similarity: number;
}

export interface GapResult {
  status: 'covered' | 'partial' | 'none' | 'unchecked';
  articles: GapArticle[];
  /** Locales the app's help center has articles in. */
  locales: string[];
  checked: number;
}

interface StoredArticle {
  app: string | null;
  title: string;
  url: string | null;
  locale: string | null;
  vec: Vec;
}

export class ArticleIndex {
  private readonly byApp = new Map<string, StoredArticle[]>();
  private readonly requestMean = new Map<string, Vec>();

  constructor(db: Db, private readonly model: string, private readonly p: InsightParams) {
    const rows = db.prepare('SELECT app_key, title, url, locale, vec FROM articles WHERE vec IS NOT NULL AND model = ? AND app_key IS NOT NULL').all(model) as Array<{ app_key: string; title: string; url: string | null; locale: string | null; vec: Buffer }>;
    for (const r of rows) {
      const list = this.byApp.get(r.app_key) ?? [];
      list.push({ app: r.app_key, title: r.title, url: r.url, locale: r.locale, vec: fromInt8(r.vec) });
      this.byApp.set(r.app_key, list);
    }
    // Every article of an app shares a "this is about the app" direction, and so does every
    // request. Left in, a generic article looks close to everything. Both means are removed.
    for (const list of this.byApp.values()) {
      const mean = meanOf(list.map((a) => a.vec));
      for (const a of list) a.vec = normalize(minus(a.vec, mean));
    }
    const sums = new Map<string, { sum: Float32Array; n: number }>();
    for (const r of db.prepare("SELECT c.app_key AS app, e.vec FROM embeddings e JOIN conversations c ON c.id = e.conversation_id WHERE e.model = ? AND c.deleted = 0 AND c.kind = 'merchant_request'").iterate(model) as IterableIterator<{ app: string; vec: Buffer }>) {
      if (!this.byApp.has(r.app)) continue;
      const v = fromInt8(r.vec);
      let s = sums.get(r.app);
      if (!s) sums.set(r.app, (s = { sum: new Float32Array(v.length), n: 0 }));
      for (let i = 0; i < v.length; i++) s.sum[i] = s.sum[i]! + v[i]!;
      s.n += 1;
    }
    for (const [app, s] of sums) this.requestMean.set(app, s.sum.map((x) => x / s.n));
  }

  count(app: string): number {
    return this.byApp.get(app)?.length ?? 0;
  }

  /** Compares the mean of the requests' vectors with every article of the app. */
  check(app: string, requestVectors: Vec[]): GapResult {
    const articles = this.byApp.get(app) ?? [];
    const locales = [...new Set(articles.map((a) => a.locale).filter((l): l is string => !!l))].sort();
    if (articles.length === 0 || requestVectors.length === 0) return { status: 'unchecked', articles: [], locales, checked: articles.length };
    const appMean = this.requestMean.get(app);
    const mean = meanOf(requestVectors);
    const q = normalize(appMean ? minus(mean, appMean) : mean);
    const scored = articles
      .map((a) => {
        let s = 0;
        for (let i = 0; i < q.length; i++) s += q[i]! * a.vec[i]!;
        return { title: a.title, url: a.url, locale: a.locale, similarity: Number(s.toFixed(3)) };
      })
      .sort((a, b) => b.similarity - a.similarity)
      .slice(0, 3);
    const best = scored[0]!.similarity;
    return { status: best >= this.p.gap.covered ? 'covered' : best >= this.p.gap.partial ? 'partial' : 'none', articles: scored, locales, checked: articles.length };
  }
}

function meanOf(vectors: Vec[]): Vec {
  const mean = new Float32Array(vectors[0]!.length);
  for (const v of vectors) for (let i = 0; i < mean.length; i++) mean[i] = mean[i]! + v[i]! / vectors.length;
  return mean;
}

function minus(a: Vec, b: Vec): Vec {
  const out = new Float32Array(a.length);
  for (let i = 0; i < a.length; i++) out[i] = a[i]! - b[i]!;
  return out;
}

/** Raw (uncentred) request vectors for the given conversations. */
export function requestVectors(db: Db, model: string, ids: string[]): Vec[] {
  const out: Vec[] = [];
  const get = db.prepare('SELECT vec FROM embeddings WHERE conversation_id = ? AND model = ?');
  for (const id of ids.slice(0, 400)) {
    const row = get.get(id, model) as { vec: Buffer } | undefined;
    if (row) out.push(fromInt8(row.vec));
  }
  return out;
}
