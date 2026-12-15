import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import type { Db } from '../db/schema.js';
import { CORPUS } from '../ingest/aggregate.js';
import type { AnyLists } from '../ingest/ngrams.js';
import {
  type Bucket, type CountBy, type Filters, lastCompleteWeek, listMatches, type Metric, runSeries, type SeriesOptions, toCsv, today,
} from '../query/engine.js';
import { type ParseContext, parseQuery, QueryError } from '../query/parser.js';

export interface AppDeps {
  db: Db;
  intercomAppId: string;
  minDenominator: number;
  lists: AnyLists;
  backgroundMaxShare?: number;
  /** Directory with the built single page app. Skipped when it does not exist. */
  webDir?: string;
  logLevel?: string;
  now?: () => number;
  /** Saves an unpublished draft article in Intercom. Absent when no token is configured. */
  createDraftArticle?: (title: string, html: string) => Promise<{ id: string; url: string | null }>;
  /** Answers a question from matched excerpts. Absent outside redacted_text mode. */
  ask?: { fn: import('../insights/write.js').AskFn; model: string };
}

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const SEGMENTS = new Set(['fin_resolved', 'fin_escalated', 'fin_unresolved', 'human_only', 'no_reply']);
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const GROUP_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;

type Query = Record<string, string | undefined>;

function list(value: string | undefined): string[] {
  return (value ?? '').split(',').map((v) => v.trim()).filter(Boolean);
}

function flag(value: string | undefined): boolean {
  return value === '1' || value === 'true';
}

function oneOf<T extends string>(value: string | undefined, allowed: readonly T[], fallback: T, name: string): T {
  if (value === undefined || value === '') return fallback;
  if ((allowed as readonly string[]).includes(value)) return value as T;
  throw new HttpError(400, `${name} must be one of: ${allowed.join(', ')}`);
}

function int(value: string | undefined, fallback: number, min: number, max: number, name: string): number {
  if (value === undefined || value === '') return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw new HttpError(400, `${name} must be a whole number from ${min} to ${max}`);
  return n;
}

/** Shared state and helpers for all route modules. */
export class Context {
  private cache = new Map<string, unknown>();
  private cacheVersion = '';
  readonly now: () => number;

  constructor(readonly deps: AppDeps) {
    this.now = deps.now ?? (() => Math.floor(Date.now() / 1000));
  }

  get db(): Db {
    return this.deps.db;
  }

  appKeys(): string[] {
    return (this.db.prepare('SELECT key FROM apps ORDER BY sort').all() as Array<{ key: string }>).map((r) => r.key);
  }

  parseContext(): ParseContext {
    const groups = new Map<string, string[]>();
    for (const row of this.db.prepare('SELECT name, terms_json FROM term_groups').all() as Array<{ name: string; terms_json: string }>) {
      groups.set(row.name, JSON.parse(row.terms_json) as string[]);
    }
    return { apps: new Set(this.appKeys()), groups };
  }

  /** In-memory cache, emptied whenever a sync or movers run finishes or saved data changes. */
  cached<T>(key: string, compute: () => T): { value: T; hit: boolean } {
    const row = this.db.prepare("SELECT COALESCE(MAX(id), 0) || ':' || COALESCE(MAX(finished_at), 0) AS v FROM sync_runs").get() as { v: string };
    if (row.v !== this.cacheVersion) {
      this.cache.clear();
      this.cacheVersion = row.v;
    }
    if (this.cache.has(key)) return { value: this.cache.get(key) as T, hit: true };
    const value = compute();
    if (this.cache.size > 500) this.cache.delete(this.cache.keys().next().value as string);
    this.cache.set(key, value);
    return { value, hit: false };
  }

  clearCache(): void {
    this.cache.clear();
  }

  filters(q: Query): Filters {
    const to = q.to ?? today(this.now());
    const from = q.from ?? new Date(Date.parse(`${to}T00:00:00Z`) - 365 * 86400_000).toISOString().slice(0, 10);
    if (!DATE_RE.test(from) || !DATE_RE.test(to) || Number.isNaN(Date.parse(from)) || Number.isNaN(Date.parse(to))) {
      throw new HttpError(400, 'from and to must be dates like 2026-11-01');
    }
    if (from > to) throw new HttpError(400, 'from must not be after to');
    const known = new Set(this.appKeys());
    const apps = list(q.apps);
    for (const a of apps) if (!known.has(a)) throw new HttpError(400, `Unknown app "${a}"`);
    const segments = list(q.segments);
    for (const s of segments) if (!SEGMENTS.has(s)) throw new HttpError(400, `Unknown segment "${s}"`);
    const languages = list(q.langs);
    for (const l of languages) if (!/^[a-z]{2,3}$/.test(l)) throw new HttpError(400, `Unknown language "${l}"`);
    return {
      from,
      to,
      bucket: oneOf<Bucket>(q.bucket, ['day', 'week', 'month'], 'week', 'bucket'),
      countBy: oneOf<CountBy>(q.countBy, ['conversations', 'shops'], 'conversations', 'countBy'),
      apps,
      segments,
      languages,
      stem: flag(q.stem),
      includeOther: flag(q.all),
    };
  }

  seriesOptions(q: Query): SeriesOptions {
    return {
      ...this.filters(q),
      metric: oneOf<Metric>(q.metric, ['share', 'count'], 'share', 'metric'),
      smooth: int(q.smooth, 0, 0, 12, 'smooth'),
      splitByApp: flag(q.split),
    };
  }

  intercomUrl(conversationId: string): string {
    return `https://app.intercom.com/a/apps/${encodeURIComponent(this.deps.intercomAppId)}/conversations/${encodeURIComponent(conversationId)}`;
  }
}

/** Blocks cross-site writes: browsers attach basic auth to cross-site requests automatically. */
function guardWrite(req: FastifyRequest): void {
  const origin = req.headers.origin;
  if (origin) {
    let host = '';
    try {
      host = new URL(origin).host;
    } catch {
      /* fall through to the mismatch error */
    }
    const expected = (req.headers['x-forwarded-host'] as string | undefined) ?? req.headers.host;
    if (host !== expected) throw new HttpError(403, 'Cross-site request blocked');
  }
  if (req.method !== 'DELETE' && !String(req.headers['content-type'] ?? '').startsWith('application/json')) {
    throw new HttpError(415, 'Content-Type must be application/json');
  }
}

export type RouteModule = (app: FastifyInstance, ctx: Context) => void;

export function buildApp(deps: AppDeps, modules: RouteModule[] = []): FastifyInstance {
  const app = Fastify({ logger: deps.logLevel ? { level: deps.logLevel } : false });
  const ctx = new Context(deps);
  const { db } = deps;

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof QueryError) return reply.code(400).send({ error: err.message });
    if (err instanceof HttpError) return reply.code(err.status).send({ error: err.message });
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status >= 400 && status < 500) return reply.code(status).send({ error: (err as Error).message });
    app.log.error({ err: (err as Error).message }, 'request failed');
    return reply.code(500).send({ error: 'Internal error' });
  });

  app.addHook('preHandler', async (req) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') guardWrite(req);
  });
  app.addHook('onSend', async (req, reply) => {
    if (req.url.startsWith('/api/')) reply.header('Cache-Control', 'no-store');
  });

  // ---- reference data ----
  app.get('/api/apps', async () => {
    const counts = new Map((db.prepare(`SELECT app_key, COUNT(*) AS n FROM conversations WHERE ${CORPUS} GROUP BY app_key`).all() as Array<{ app_key: string; n: number }>).map((r) => [r.app_key, r.n]));
    const apps = (db.prepare('SELECT key, name FROM apps ORDER BY sort').all() as Array<{ key: string; name: string }>).map((a) => ({ ...a, conversations: counts.get(a.key) ?? 0 }));
    const languages = db.prepare(`SELECT language AS code, COUNT(*) AS n FROM conversations WHERE ${CORPUS} AND language IS NOT NULL GROUP BY language ORDER BY n DESC LIMIT 20`).all();
    return { apps, segments: [...SEGMENTS], languages, minDenominator: deps.minDenominator, lastCompleteWeek: lastCompleteWeek(ctx.now()), today: today(ctx.now()) };
  });

  app.get('/api/status', async () => {
    const runs = (db.prepare('SELECT id, kind, started_at, finished_at, status, stats_json, error FROM sync_runs ORDER BY id DESC LIMIT 30').all() as Array<{ id: number; kind: string; started_at: number; finished_at: number | null; status: string; stats_json: string | null; error: string | null }>).map((r) => {
      const stats = r.stats_json ? (JSON.parse(r.stats_json) as Record<string, unknown>) : {};
      return {
        id: r.id, kind: r.kind, status: r.status, startedAt: r.started_at, finishedAt: r.finished_at, error: r.error,
        processed: stats.processed ?? null, changed: stats.changed ?? null, failed: stats.failed ?? null, seconds: stats.seconds ?? null,
      };
    });
    const lastOf = (kind: string) => runs.find((r) => r.kind === kind && r.finishedAt) ?? null;
    const counts = db.prepare(`SELECT COUNT(*) AS conversations, COUNT(DISTINCT shop_id) AS shops, MIN(day) AS firstDay, MAX(day) AS lastDay FROM conversations WHERE ${CORPUS}`).get() as Record<string, unknown>;
    const messages = (db.prepare('SELECT COUNT(*) AS n FROM messages').get() as { n: number }).n;
    const failures = db.prepare("SELECT conversation_id AS id, attempts, last_error AS error FROM fetch_queue WHERE status = 'failed' ORDER BY finished_at DESC LIMIT 20").all();
    const failed = (db.prepare("SELECT COUNT(*) AS n FROM fetch_queue WHERE status = 'failed'").get() as { n: number }).n;
    return {
      lastSync: lastOf('incremental') ?? lastOf('backfill'),
      lastBackfill: lastOf('backfill'),
      lastMovers: lastOf('movers'),
      counts: { ...counts, messages },
      failures: { count: failed, recent: failures },
      runs: runs.slice(0, 10),
    };
  });

  // ---- chart ----
  app.get('/api/series', async (req: FastifyRequest<{ Querystring: Query }>, reply: FastifyReply) => {
    const q = req.query;
    const opts = ctx.seriesOptions(q);
    const parsed = parseQuery(q.q ?? '', ctx.parseContext());
    const key = `series|${parsed.normalized}|${JSON.stringify(opts)}`;
    const { value, hit } = ctx.cached(key, () => runSeries(db, parsed, opts, ctx.appKeys()));
    if (q.format === 'csv') {
      return reply.header('Content-Type', 'text/csv; charset=utf-8').header('Content-Disposition', 'attachment; filename="ngram-series.csv"').send(toCsv(value));
    }
    reply.header('X-Cache', hit ? 'hit' : 'miss');
    return { ...value, query: { text: q.q, normalized: parsed.normalized }, options: opts, minDenominator: deps.minDenominator };
  });

  app.get('/api/matches', async (req: FastifyRequest<{ Querystring: Query }>) => {
    const q = req.query;
    const filters = ctx.filters(q);
    const parsed = parseQuery(q.q ?? '', ctx.parseContext());
    const index = int(q.series, 0, 0, parsed.series.length - 1, 'series');
    const s = parsed.series[index]!;
    const expr = s.kind === 'ratio' ? s.num : s.expr;
    const appKey = q.app && q.app !== '' ? q.app : null;
    if (appKey && !ctx.appKeys().includes(appKey)) throw new HttpError(400, `Unknown app "${appKey}"`);
    const bucketKey = q.bucketKey && q.bucketKey !== '' ? q.bucketKey : null;
    if (bucketKey && !/^\d{4}-\d{2}(-\d{2})?$/.test(bucketKey)) throw new HttpError(400, 'bucketKey must look like 2026-11-23 or 2026-11');
    const page = int(q.page, 1, 1, 100000, 'page');
    const perPage = int(q.perPage, 25, 1, 100, 'perPage');
    const result = listMatches(db, expr, filters, appKey, bucketKey, page, perPage);
    return {
      series: s.label,
      bucketKey,
      page,
      perPage,
      total: result.total,
      shops: result.shops,
      rows: result.rows.map((r) => ({ ...r, intercomUrl: ctx.intercomUrl(r.id) })),
    };
  });

  // ---- events ----
  const EVENT_KINDS = ['release', 'incident', 'pricing', 'marketing', 'calendar', 'other'];
  function eventBody(body: unknown): { date: string; label: string; kind: string; app_key: string | null; url: string | null } {
    const b = (body ?? {}) as Record<string, unknown>;
    const date = String(b.date ?? '');
    const label = String(b.label ?? '').trim();
    if (!DATE_RE.test(date) || Number.isNaN(Date.parse(date))) throw new HttpError(400, 'date must look like 2026-11-01');
    if (!label || label.length > 120) throw new HttpError(400, 'label is required (max 120 characters)');
    const kind = oneOf(b.kind === undefined ? undefined : String(b.kind), EVENT_KINDS, 'other', 'kind');
    const appKey = b.app ? String(b.app) : null;
    if (appKey && !ctx.appKeys().includes(appKey)) throw new HttpError(400, `Unknown app "${appKey}"`);
    const url = b.url ? String(b.url).trim() : null;
    if (url && !/^https?:\/\/\S{3,500}$/.test(url)) throw new HttpError(400, 'url must start with http:// or https://');
    return { date, label, kind, app_key: appKey, url };
  }
  const eventRow = 'id, date, end_date AS endDate, label, kind, app_key AS app, url';
  app.get('/api/events', async () => ({ events: db.prepare(`SELECT ${eventRow} FROM events ORDER BY date, id`).all(), kinds: EVENT_KINDS }));
  app.post('/api/events', async (req, reply) => {
    const e = eventBody(req.body);
    const id = db.prepare('INSERT INTO events (date, label, kind, app_key, url, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(e.date, e.label, e.kind, e.app_key, e.url, ctx.now()).lastInsertRowid;
    return reply.code(201).send(db.prepare(`SELECT ${eventRow} FROM events WHERE id = ?`).get(id));
  });
  app.put('/api/events/:id', async (req: FastifyRequest<{ Params: { id: string } }>) => {
    const e = eventBody(req.body);
    const info = db.prepare('UPDATE events SET date = ?, label = ?, kind = ?, app_key = ?, url = ? WHERE id = ?').run(e.date, e.label, e.kind, e.app_key, e.url, Number(req.params.id));
    if (info.changes === 0) throw new HttpError(404, 'Event not found');
    return db.prepare(`SELECT ${eventRow} FROM events WHERE id = ?`).get(Number(req.params.id));
  });
  app.delete('/api/events/:id', async (req: FastifyRequest<{ Params: { id: string } }>, reply) => {
    const info = db.prepare('DELETE FROM events WHERE id = ?').run(Number(req.params.id));
    if (info.changes === 0) throw new HttpError(404, 'Event not found');
    return reply.code(204).send();
  });

  // ---- term groups ----
  const groupRows = () =>
    (db.prepare('SELECT name, terms_json, updated_at FROM term_groups ORDER BY name').all() as Array<{ name: string; terms_json: string; updated_at: number }>).map((g) => ({ name: g.name, terms: JSON.parse(g.terms_json) as string[], updatedAt: g.updated_at }));
  app.get('/api/term-groups', async () => ({ groups: groupRows() }));
  app.put('/api/term-groups/:name', async (req: FastifyRequest<{ Params: { name: string } }>) => {
    const name = req.params.name.trim().toLowerCase();
    if (!GROUP_NAME_RE.test(name)) throw new HttpError(400, 'Group names use letters, digits, dash and underscore (max 40 characters)');
    const raw = (req.body as { terms?: unknown } | null)?.terms;
    if (!Array.isArray(raw) || raw.length === 0 || raw.length > 40) throw new HttpError(400, 'terms must be a list of 1 to 40 phrases');
    const terms = [...new Set(raw.map((t) => String(t).trim()).filter(Boolean))];
    // Each member must be a single plain term: no commas, groups, ratios or app suffixes.
    const plain: ParseContext = { apps: new Set(), groups: new Map() };
    for (const term of terms) {
      if (/[,#]/.test(term) || / \/ /.test(term)) throw new HttpError(400, `"${term}" is not a single phrase`);
      const parsed = parseQuery(term, plain).series[0];
      if (parsed?.kind === 'terms' && parsed.expr.all.length > 1) throw new HttpError(400, `"${term}" uses "&". A group member is one phrase; use & in the query instead`);
    }
    db.prepare('INSERT INTO term_groups (name, terms_json, updated_at) VALUES (?, ?, ?) ON CONFLICT (name) DO UPDATE SET terms_json = excluded.terms_json, updated_at = excluded.updated_at').run(name, JSON.stringify(terms), ctx.now());
    ctx.clearCache();
    return groupRows().find((g) => g.name === name);
  });
  app.delete('/api/term-groups/:name', async (req: FastifyRequest<{ Params: { name: string } }>, reply) => {
    const info = db.prepare('DELETE FROM term_groups WHERE name = ?').run(req.params.name.trim().toLowerCase());
    if (info.changes === 0) throw new HttpError(404, 'Term group not found');
    ctx.clearCache();
    return reply.code(204).send();
  });

  for (const register of modules) register(app, ctx);

  app.get('/robots.txt', async (_req, reply) => reply.type('text/plain').send('User-agent: *\nDisallow: /\n'));

  // ---- single page app ----
  const webDir = resolve(deps.webDir ?? 'web/dist');
  if (existsSync(webDir)) {
    void app.register(fastifyStatic, { root: webDir, index: ['index.html'] });
    app.setNotFoundHandler((req, reply) => {
      if (req.method === 'GET' && !req.url.startsWith('/api/')) return reply.sendFile('index.html');
      return reply.code(404).send({ error: 'Not found' });
    });
  } else {
    app.setNotFoundHandler((_req, reply) => reply.code(404).send({ error: 'Not found' }));
  }
  return app;
}
