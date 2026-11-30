// An in-memory stand-in for the Intercom API, driven through the real client and its fetch hook.
import { loadConfig } from '../src/config.js';
import { openDb } from '../src/db/schema.js';
import { IntercomClient } from '../src/intercom/client.js';
import type { ConversationDetail } from '../src/intercom/types.js';
import { silentLogger } from '../src/logger.js';
import type { SyncDeps } from '../src/sync/runner.js';
import { appsConfig, lists } from './fixtures.js';

export interface FakeOptions {
  conversations: ConversationDetail[];
  contacts?: Record<string, { name?: string; external_id?: string; custom_attributes?: Record<string, unknown> }>;
  deleted?: string[];
  /** Conversation ids that always answer 500. */
  broken?: Set<string>;
  /** Reject part paging with this status (400 or 422). */
  pagingStatus?: number;
  tags?: Array<{ id: string; name: string }>;
  pageSize?: number;
}

export class FakeIntercom {
  readonly log: string[] = [];
  conversations: Map<string, ConversationDetail>;
  onRequest?: (path: string) => void;

  constructor(readonly opts: FakeOptions) {
    this.conversations = new Map(opts.conversations.map((c) => [String(c.id), c]));
  }

  count(prefix: string): number {
    return this.log.filter((l) => l.startsWith(prefix)).length;
  }

  private json(status: number, body: unknown): Response {
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  }

  readonly fetch = (async (input: URL | string, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const path = url.pathname;
    this.log.push(`${init?.method ?? 'GET'} ${path}${url.search}`);
    this.onRequest?.(path);

    if (path === '/tags') return this.json(200, { type: 'list', data: this.opts.tags ?? [{ id: '77', name: 'gdpr_evey' }] });

    if (path === '/conversations/search') {
      type F = { field: string; operator: string; value: unknown };
      const body = JSON.parse(String(init?.body)) as { query: { value?: unknown } & Partial<F>; pagination?: { per_page?: number; starting_after?: string }; sort?: { field: string; order: string } };
      const filters: F[] = body.query.field === undefined ? (body.query.value as F[]) : [body.query as F];
      let rows = [...this.conversations.values()].filter((c) =>
        filters.every((f) => {
          const tagIds = (c.tags?.tags ?? []).map((t) => String(t.id));
          if (f.field === 'tag_ids') return f.operator === 'NIN' ? !(f.value as string[]).some((v) => tagIds.includes(String(v))) : true;
          const v = Number((c as unknown as Record<string, unknown>)[f.field]);
          if (f.operator === '>') return v > Number(f.value);
          if (f.operator === '<') return v < Number(f.value);
          return true;
        }),
      );
      const field = body.sort?.field ?? 'updated_at';
      const dir = body.sort?.order === 'ascending' ? 1 : -1;
      rows.sort((a, b) => dir * (Number((a as unknown as Record<string, number>)[field]) - Number((b as unknown as Record<string, number>)[field])) || String(a.id).localeCompare(String(b.id)));
      const total = rows.length;
      const per = Math.min(body.pagination?.per_page ?? 20, this.opts.pageSize ?? 150);
      const offset = body.pagination?.starting_after ? Number(body.pagination.starting_after) : 0;
      rows = rows.slice(offset, offset + per);
      const next = offset + per < total ? { starting_after: String(offset + per) } : undefined;
      // Search results never include parts.
      const items = rows.map((c) => ({ ...c, conversation_parts: undefined }));
      return this.json(200, { type: 'conversation.list', conversations: items, total_count: total, pages: next ? { next } : {} });
    }

    if (path === '/conversations/deleted') {
      return this.json(200, { type: 'conversations.list', conversations: (this.opts.deleted ?? []).map((id) => ({ id, deleted_at: 1 })), total_count: (this.opts.deleted ?? []).length, pages: {} });
    }

    const convMatch = /^\/conversations\/([^/]+)$/.exec(path);
    if (convMatch) {
      const id = decodeURIComponent(convMatch[1]!);
      if (this.opts.broken?.has(id)) return this.json(500, { errors: [{ code: 'server_error' }] });
      const c = this.conversations.get(id);
      if (!c) return this.json(404, { errors: [{ code: 'not_found' }] });
      const all = c.conversation_parts?.conversation_parts ?? [];
      const page = url.searchParams.get('page');
      if (page !== null) {
        if (this.opts.pagingStatus) return this.json(this.opts.pagingStatus, { errors: [{ code: 'parameter_invalid' }] });
        const per = Number(url.searchParams.get('per_page') ?? 20);
        const p = Number(page);
        const slice = all.slice((p - 1) * per, p * per);
        const pages = { type: 'pages', next: p * per < all.length ? `https://api.intercom.io${path}?page=${p + 1}&per_page=${per}` : null, page: p, per_page: per, total_pages: Math.ceil(all.length / per) };
        return this.json(200, { ...c, conversation_parts: { conversation_parts: slice, total_count: slice.length, pages } });
      }
      // Default: the 500 most recent parts.
      return this.json(200, { ...c, statistics: { count_conversation_parts: all.length + 1 }, conversation_parts: { conversation_parts: all.slice(-500), total_count: Math.min(all.length, 500) } });
    }

    const contactMatch = /^\/contacts\/([^/]+)$/.exec(path);
    if (contactMatch) {
      const contact = this.opts.contacts?.[decodeURIComponent(contactMatch[1]!)];
      return contact ? this.json(200, { type: 'contact', ...contact }) : this.json(404, { errors: [{ code: 'not_found' }] });
    }
    return this.json(404, { errors: [{ code: 'not_found' }] });
  }) as unknown as typeof fetch;
}

/** Sync dependencies wired to the fake API with an in-memory database and no rate limiting delay. */
export function fakeDeps(fake: FakeIntercom, now: number, env: Record<string, string> = {}): SyncDeps {
  const config = loadConfig({ INTERCOM_TOKEN: 't', INTERCOM_APP_ID: 'app', HASH_SECRET: 'unit-test-secret', BOILERPLATE_MIN_CONVS: '25', ...env });
  const instant = { now: () => Date.now(), sleep: async () => {} };
  const client = new IntercomClient({ baseUrl: 'https://api.intercom.io', token: 't', rps: 100, concurrency: config.intercomConcurrency, fetchImpl: fake.fetch, clock: instant, random: () => 0, maxAttempts: 2 });
  return { db: openDb(':memory:'), client, config, apps: appsConfig, lists, logger: silentLogger, now: () => now };
}
