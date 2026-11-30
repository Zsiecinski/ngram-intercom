import { type Logger, silentLogger } from '../logger.js';
import { INTERCOM_VERSION } from './constants.js';
import { type Clock, Limiter, systemClock } from './limiter.js';
import type {
  AdminList,
  ConversationDetail,
  ConversationSearchPage,
  ConversationSearchRequest,
  ConversationSummary,
  DeletedConversationsPage,
  MeResponse,
  RetrieveConversationParams,
  SearchQuery,
  SearchSort,
  TeamList,
} from './types.js';

export interface IntercomClientOptions {
  baseUrl: string;
  token: string;
  /** Requests per second across the whole client. */
  rps?: number;
  concurrency?: number;
  /** Attempts for 5xx and network errors before giving up. */
  maxAttempts?: number;
  /** Separate cap for consecutive 429s on one request. */
  max429Retries?: number;
  /** Pause when remaining calls in the window drop to this share of the limit. Other integrations share the budget. */
  reserveShare?: number;
  timeoutMs?: number;
  logger?: Logger;
  clock?: Clock;
  fetchImpl?: typeof fetch;
  random?: () => number;
}

export class IntercomError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly method: string,
    readonly path: string,
    readonly code: string | null,
    readonly requestId: string | null,
    readonly attempts: number,
  ) {
    super(message);
    this.name = 'IntercomError';
  }
}

interface RequestOptions {
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
}

interface RateInfo {
  limit: number | null;
  remaining: number | null;
  resetMs: number | null;
}

function headerNumber(headers: Headers, name: string): number | null {
  const raw = headers.get(name);
  if (raw === null || raw.trim() === '') return null;
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
}

/** X-RateLimit-Reset is documented as a UNIX timestamp. Accept seconds or milliseconds. */
export function parseRateHeaders(headers: Headers): RateInfo {
  const reset = headerNumber(headers, 'x-ratelimit-reset');
  return {
    limit: headerNumber(headers, 'x-ratelimit-limit'),
    remaining: headerNumber(headers, 'x-ratelimit-remaining'),
    resetMs: reset === null ? null : reset > 1e11 ? reset : reset * 1000,
  };
}

export class IntercomClient {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly maxAttempts: number;
  private readonly max429Retries: number;
  private readonly reserveShare: number;
  private readonly timeoutMs: number;
  private readonly log: Logger;
  private readonly clock: Clock;
  private readonly fetchImpl: typeof fetch;
  private readonly random: () => number;
  private readonly limiter: Limiter;
  /** Total HTTP calls made, including retries. Used in sync run reports. */
  calls = 0;

  constructor(opts: IntercomClientOptions) {
    if (!opts.token) throw new Error('IntercomClient: token is required');
    this.baseUrl = opts.baseUrl.replace(/\/+$/, '');
    this.token = opts.token;
    this.maxAttempts = opts.maxAttempts ?? 5;
    this.max429Retries = opts.max429Retries ?? 10;
    this.reserveShare = opts.reserveShare ?? 0.1;
    this.timeoutMs = opts.timeoutMs ?? 30_000;
    this.log = opts.logger ?? silentLogger;
    this.clock = opts.clock ?? systemClock;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.random = opts.random ?? Math.random;
    this.limiter = new Limiter(opts.rps ?? 8, opts.concurrency ?? 4, this.clock);
  }

  // ---- endpoints -------------------------------------------------------

  me(): Promise<MeResponse> {
    return this.request<MeResponse>('GET', '/me');
  }

  searchConversations(body: ConversationSearchRequest): Promise<ConversationSearchPage> {
    return this.request<ConversationSearchPage>('POST', '/conversations/search', { body });
  }

  /**
   * Follows pages.next.starting_after until the last page. The cursor is stateless on
   * the Intercom side, so callers must use overlapping windows and idempotent upserts.
   */
  async *iterateSearchPages(
    query: SearchQuery,
    opts: { sort?: SearchSort; perPage?: number; startingAfter?: string | null } = {},
  ): AsyncGenerator<ConversationSearchPage> {
    const perPage = Math.min(Math.max(opts.perPage ?? 150, 1), 150);
    let cursor = opts.startingAfter ?? null;
    for (;;) {
      const pagination: ConversationSearchRequest['pagination'] = { per_page: perPage };
      if (cursor) pagination.starting_after = cursor;
      const body: ConversationSearchRequest = { query, pagination };
      if (opts.sort) body.sort = opts.sort;
      const page = await this.searchConversations(body);
      yield page;
      const next = page.pages?.next?.starting_after ?? null;
      if (!next || next === cursor || page.conversations.length === 0) return;
      cursor = next;
    }
  }

  async *iterateSearch(
    query: SearchQuery,
    opts: { sort?: SearchSort; perPage?: number } = {},
  ): AsyncGenerator<ConversationSummary> {
    for await (const page of this.iterateSearchPages(query, opts)) yield* page.conversations;
  }

  getConversation(id: string, params: RetrieveConversationParams = {}): Promise<ConversationDetail> {
    return this.request<ConversationDetail>('GET', `/conversations/${encodeURIComponent(id)}`, {
      query: { ...params },
    });
  }

  listDeletedConversations(page = 1, perPage = 60): Promise<DeletedConversationsPage> {
    return this.request<DeletedConversationsPage>('GET', '/conversations/deleted', {
      query: { page, per_page: perPage, order: 'desc' },
    });
  }

  listAdmins(): Promise<AdminList> {
    return this.request<AdminList>('GET', '/admins');
  }

  listTeams(): Promise<TeamList> {
    return this.request<TeamList>('GET', '/teams');
  }

  // ---- transport -------------------------------------------------------

  async request<T>(method: 'GET' | 'POST', path: string, opts: RequestOptions = {}): Promise<T> {
    const url = new URL(this.baseUrl + path);
    for (const [key, value] of Object.entries(opts.query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.token}`,
      Accept: 'application/json',
      'Intercom-Version': INTERCOM_VERSION,
    };
    let payload: string | undefined;
    if (opts.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(opts.body);
    }

    let attempt = 0; // counts 5xx and network failures
    let throttled = 0; // counts 429s
    for (;;) {
      const started = this.clock.now();
      let response: Response;
      try {
        response = await this.limiter.run(() => {
          this.calls += 1;
          return this.fetchImpl(url, { method, headers, body: payload, signal: AbortSignal.timeout(this.timeoutMs) });
        });
      } catch (err) {
        attempt += 1;
        const reason = err instanceof Error ? err.name : 'Error';
        if (attempt >= this.maxAttempts) {
          this.log.error({ method, path, attempt, reason }, 'intercom request failed (network)');
          throw new IntercomError(`${method} ${path} failed: ${reason}`, 0, method, path, null, null, attempt);
        }
        const wait = this.backoffMs(attempt);
        this.log.warn({ method, path, attempt, reason, wait }, 'intercom network error, retrying');
        await this.clock.sleep(wait);
        continue;
      }

      const rate = parseRateHeaders(response.headers);
      const ms = this.clock.now() - started;
      const requestId = response.headers.get('x-request-id');

      if (response.status === 429) {
        throttled += 1;
        await response.body?.cancel().catch(() => {});
        const now = this.clock.now();
        // Sleep until the window resets, plus jitter. Some 429s carry no headers: fall back to backoff.
        const base = rate.resetMs !== null && rate.resetMs > now ? rate.resetMs : now + this.backoffMs(throttled);
        const until = base + 250 + Math.floor(this.random() * 750);
        this.limiter.pauseUntil(until);
        this.log.warn({ method, path, status: 429, throttled, waitMs: until - now, requestId }, 'intercom rate limited');
        if (throttled > this.max429Retries) {
          throw new IntercomError(
            `${method} ${path} rate limited too many times`,
            429, method, path, 'rate_limit_exceeded', requestId, attempt + throttled,
          );
        }
        continue; // the limiter gate enforces the wait for this and every other request
      }

      this.applyRateHeaders(rate);

      if (response.status >= 500) {
        attempt += 1;
        await response.body?.cancel().catch(() => {});
        if (attempt >= this.maxAttempts) {
          this.log.error({ method, path, status: response.status, attempt, requestId }, 'intercom request failed (5xx)');
          throw new IntercomError(
            `${method} ${path} failed with ${response.status}`,
            response.status, method, path, null, requestId, attempt,
          );
        }
        const wait = this.backoffMs(attempt);
        this.log.warn({ method, path, status: response.status, attempt, wait, requestId }, 'intercom 5xx, retrying');
        await this.clock.sleep(wait);
        continue;
      }

      if (!response.ok) {
        // 4xx other than 429 is not retried. Only the error code is surfaced, never the response body.
        const code = await this.errorCode(response);
        this.log.warn({ method, path, status: response.status, code, requestId }, 'intercom client error');
        throw new IntercomError(
          `${method} ${path} failed with ${response.status}${code ? ` (${code})` : ''}`,
          response.status, method, path, code, requestId, attempt + 1,
        );
      }

      this.log.debug({ method, path, status: response.status, ms, remaining: rate.remaining }, 'intercom ok');
      return (await response.json()) as T;
    }
  }

  /** Slow down before hitting the wall: other integrations share the workspace budget. */
  private applyRateHeaders(rate: RateInfo): void {
    if (rate.remaining === null || rate.resetMs === null) return;
    const floor = rate.limit !== null ? Math.max(2, Math.ceil(rate.limit * this.reserveShare)) : 2;
    if (rate.remaining <= floor && rate.resetMs > this.clock.now()) {
      const until = rate.resetMs + Math.floor(this.random() * 500);
      if (until > this.limiter.pausedUntilMs) {
        this.log.info(
          { remaining: rate.remaining, limit: rate.limit, waitMs: until - this.clock.now() },
          'intercom budget low, pausing until window reset',
        );
      }
      this.limiter.pauseUntil(until);
    }
  }

  /** 1s, 2s, 4s, 8s (capped at 30s) with up to 25% jitter. */
  private backoffMs(attempt: number): number {
    const base = Math.min(30_000, 1000 * 2 ** (attempt - 1));
    return base + Math.floor(this.random() * base * 0.25);
  }

  private async errorCode(response: Response): Promise<string | null> {
    try {
      const data = (await response.json()) as { errors?: Array<{ code?: unknown }> };
      const code = data.errors?.[0]?.code;
      return typeof code === 'string' ? code.slice(0, 80) : null;
    } catch {
      return null;
    }
  }
}
