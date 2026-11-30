import { describe, expect, it } from 'vitest';
import { IntercomClient, IntercomError, parseRateHeaders } from '../src/intercom/client.js';
import type { Clock } from '../src/intercom/limiter.js';
import { Limiter } from '../src/intercom/limiter.js';
import type { Logger } from '../src/logger.js';

const T0 = 1_800_000_000_000; // fixed virtual start time (ms)

/** Virtual clock: sleeping advances time instantly, so tests never wait. */
function fakeClock(): Clock & { slept: number[] } {
  let t = T0;
  const slept: number[] = [];
  return {
    slept,
    now: () => t,
    sleep: async (ms: number) => {
      slept.push(ms);
      t += ms;
    },
  };
}

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
  at: number;
}

type Reply = { status: number; json?: unknown; headers?: Record<string, string> } | Error;

function fakeFetch(clock: Clock, replies: Reply[] | ((call: Call, index: number) => Reply)) {
  const calls: Call[] = [];
  const impl = (async (input: URL | string, init?: RequestInit) => {
    const call: Call = {
      url: String(input),
      method: init?.method ?? 'GET',
      headers: init?.headers as Record<string, string>,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
      at: clock.now(),
    };
    calls.push(call);
    const reply = typeof replies === 'function' ? replies(call, calls.length - 1) : replies[calls.length - 1];
    if (!reply) throw new Error(`unexpected call ${calls.length}`);
    if (reply instanceof Error) throw reply;
    return new Response(JSON.stringify(reply.json ?? {}), { status: reply.status, headers: reply.headers });
  }) as unknown as typeof fetch;
  return { impl, calls };
}

function capturingLogger(): Logger & { lines: string[] } {
  const lines: string[] = [];
  const push = (obj: object, msg?: string) => lines.push(JSON.stringify({ ...obj, msg }));
  return { lines, debug: push, info: push, warn: push, error: push };
}

function makeClient(clock: Clock, fetchImpl: typeof fetch, extra: Partial<ConstructorParameters<typeof IntercomClient>[0]> = {}) {
  return new IntercomClient({
    baseUrl: 'https://api.intercom.io/',
    token: 'unit-test-token',
    clock,
    fetchImpl,
    random: () => 0,
    ...extra,
  });
}

describe('IntercomClient', () => {
  it('sends version, auth and accept headers and returns JSON on 200', async () => {
    const clock = fakeClock();
    const { impl, calls } = fakeFetch(clock, [{ status: 200, json: { type: 'admin', id: '1', app: { id_code: 'abc' } } }]);
    const me = await makeClient(clock, impl).me();
    expect(me.app?.id_code).toBe('abc');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://api.intercom.io/me');
    expect(calls[0]!.headers['Intercom-Version']).toBe('2.18');
    expect(calls[0]!.headers.Authorization).toBe('Bearer unit-test-token');
    expect(calls[0]!.headers.Accept).toBe('application/json');
  });

  it('on 429 waits until X-RateLimit-Reset plus jitter, then retries', async () => {
    const clock = fakeClock();
    const reset = Math.floor(T0 / 1000) + 7; // 7 seconds ahead, unix seconds
    const { impl, calls } = fakeFetch(clock, [
      { status: 429, json: { errors: [{ code: 'rate_limit_exceeded' }] }, headers: { 'X-RateLimit-Reset': String(reset), 'X-RateLimit-Remaining': '0' } },
      { status: 200, json: { type: 'admin', id: '1' } },
    ]);
    await makeClient(clock, impl).me();
    expect(calls).toHaveLength(2);
    const waited = calls[1]!.at - calls[0]!.at;
    expect(waited).toBeGreaterThanOrEqual(7000 + 250);
    expect(waited).toBeLessThanOrEqual(7000 + 1000);
  });

  it('on 429 without headers falls back to backoff', async () => {
    const clock = fakeClock();
    const { impl, calls } = fakeFetch(clock, [{ status: 429 }, { status: 429 }, { status: 200, json: { id: '1' } }]);
    await makeClient(clock, impl).me();
    expect(calls).toHaveLength(3);
    expect(calls[1]!.at - calls[0]!.at).toBeGreaterThanOrEqual(1000);
    expect(calls[2]!.at - calls[1]!.at).toBeGreaterThanOrEqual(2000);
  });

  it('retries 5xx with exponential backoff and succeeds', async () => {
    const clock = fakeClock();
    const { impl, calls } = fakeFetch(clock, [{ status: 500 }, { status: 503 }, { status: 200, json: { id: '9' } }]);
    const me = await makeClient(clock, impl).me();
    expect(me.id).toBe('9');
    expect(calls).toHaveLength(3);
    expect(calls[1]!.at - calls[0]!.at).toBe(1000);
    expect(calls[2]!.at - calls[1]!.at).toBe(2000);
  });

  it('gives up after 5 attempts on 5xx and reports the failure', async () => {
    const clock = fakeClock();
    const { impl, calls } = fakeFetch(clock, () => ({ status: 502 }));
    const err = await makeClient(clock, impl).me().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(IntercomError);
    expect((err as IntercomError).status).toBe(502);
    expect((err as IntercomError).attempts).toBe(5);
    expect(calls).toHaveLength(5);
  });

  it('retries network errors, then gives up after 5 attempts', async () => {
    const clock = fakeClock();
    const ok = fakeFetch(clock, [new TypeError('fetch failed'), { status: 200, json: { id: '1' } }]);
    await makeClient(clock, ok.impl).me();
    expect(ok.calls).toHaveLength(2);

    const bad = fakeFetch(clock, () => new TypeError('fetch failed'));
    const err = await makeClient(clock, bad.impl).me().catch((e: unknown) => e);
    expect((err as IntercomError).status).toBe(0);
    expect(bad.calls).toHaveLength(5);
  });

  it('does not retry 4xx and exposes only the error code', async () => {
    const clock = fakeClock();
    for (const status of [400, 401, 404, 422]) {
      const { impl, calls } = fakeFetch(clock, [
        { status, json: { errors: [{ code: 'parameter_invalid', message: 'private detail that must not surface' }] } },
      ]);
      const err = (await makeClient(clock, impl).getConversation('123', { page: 0 }).catch((e: unknown) => e)) as IntercomError;
      expect(err).toBeInstanceOf(IntercomError);
      expect(err.status).toBe(status);
      expect(err.code).toBe('parameter_invalid');
      expect(err.message).not.toContain('private detail');
      expect(calls).toHaveLength(1);
    }
  });

  it('follows search pagination with starting_after until the last page', async () => {
    const clock = fakeClock();
    const conv = (id: string) => ({ id, created_at: 1, updated_at: 2 });
    const { impl, calls } = fakeFetch(clock, [
      { status: 200, json: { conversations: [conv('a'), conv('b')], total_count: 5, pages: { next: { starting_after: 'cur1' } } } },
      { status: 200, json: { conversations: [conv('c'), conv('d')], total_count: 5, pages: { next: { starting_after: 'cur2' } } } },
      { status: 200, json: { conversations: [conv('e')], total_count: 5, pages: {} } },
    ]);
    const client = makeClient(clock, impl);
    const ids: string[] = [];
    const query = { field: 'created_at', operator: '>' as const, value: 100 };
    for await (const c of client.iterateSearch(query, { sort: { field: 'created_at', order: 'ascending' }, perPage: 999 })) {
      ids.push(c.id);
    }
    expect(ids).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(calls).toHaveLength(3);
    expect(calls.map((c) => (c.body as { pagination: { starting_after?: string } }).pagination.starting_after)).toEqual([
      undefined,
      'cur1',
      'cur2',
    ]);
    const first = calls[0]!.body as { pagination: { per_page: number }; sort: unknown; query: unknown };
    expect(first.pagination.per_page).toBe(150); // clamped to the API maximum
    expect(first.sort).toEqual({ field: 'created_at', order: 'ascending' });
    expect(first.query).toEqual(query);
    expect(calls[0]!.method).toBe('POST');
  });

  it('stops paginating if the cursor repeats', async () => {
    const clock = fakeClock();
    const { impl, calls } = fakeFetch(clock, () => ({
      status: 200,
      json: { conversations: [{ id: 'x', created_at: 1, updated_at: 1 }], pages: { next: { starting_after: 'same' } } },
    }));
    const pages = [];
    for await (const p of makeClient(clock, impl).iterateSearchPages({ field: 'id', operator: '=', value: 'x' })) pages.push(p);
    expect(calls).toHaveLength(2);
    expect(pages).toHaveLength(2);
  });

  it('pauses before the limit is hit when remaining budget is low', async () => {
    const clock = fakeClock();
    const reset = Math.floor(T0 / 1000) + 5;
    const { impl, calls } = fakeFetch(clock, [
      { status: 200, json: { id: '1' }, headers: { 'X-RateLimit-Limit': '166', 'X-RateLimit-Remaining': '10', 'X-RateLimit-Reset': String(reset) } },
      { status: 200, json: { id: '1' }, headers: { 'X-RateLimit-Limit': '166', 'X-RateLimit-Remaining': '160', 'X-RateLimit-Reset': String(reset + 10) } },
      { status: 200, json: { id: '1' } },
    ]);
    const client = makeClient(clock, impl);
    await client.me();
    await client.me();
    await client.me();
    expect(calls[1]!.at - calls[0]!.at).toBeGreaterThanOrEqual(5000); // waited for the window
    expect(calls[2]!.at - calls[1]!.at).toBeLessThan(1000); // healthy budget: no pause
  });

  it('never logs the token or request bodies', async () => {
    const clock = fakeClock();
    const logger = capturingLogger();
    const { impl } = fakeFetch(clock, [{ status: 500 }, { status: 200, json: { conversations: [] } }, { status: 404, json: { errors: [{ code: 'not_found' }] } }]);
    const client = makeClient(clock, impl, { logger });
    await client.searchConversations({ query: { field: 'source.body', operator: '~', value: 'SENSITIVE-BODY-TEXT' } });
    await client.getConversation('42').catch(() => {});
    const all = logger.lines.join('\n');
    expect(logger.lines.length).toBeGreaterThan(0);
    expect(all).not.toContain('unit-test-token');
    expect(all).not.toContain('SENSITIVE-BODY-TEXT');
    expect(all).not.toContain('Bearer');
  });

  it('builds query strings for conversation retrieval', async () => {
    const clock = fakeClock();
    const { impl, calls } = fakeFetch(clock, [{ status: 200, json: { id: '77', created_at: 1, updated_at: 1 } }]);
    await makeClient(clock, impl).getConversation('77', { display_as: 'plaintext', page: 2, per_page: 500 });
    const url = new URL(calls[0]!.url);
    expect(url.pathname).toBe('/conversations/77');
    expect(Object.fromEntries(url.searchParams)).toEqual({ display_as: 'plaintext', page: '2', per_page: '500' });
  });
});

describe('Limiter', () => {
  it('holds the request rate to the configured budget', async () => {
    const clock = fakeClock();
    const limiter = new Limiter(8, 4, clock);
    const starts: number[] = [];
    await Promise.all(Array.from({ length: 40 }, () => limiter.run(async () => void starts.push(clock.now()))));
    const elapsed = starts.at(-1)! - starts[0]!;
    // 40 requests at 8 per second with a burst of 8: at least 4 virtual seconds.
    expect(elapsed).toBeGreaterThanOrEqual(4000);
    for (let i = 0; i + 16 < starts.length; i++) {
      // worst case in any one second window is the burst (8) plus one second of refill (8)
      expect(starts[i + 16]! - starts[i]!).toBeGreaterThanOrEqual(1000);
    }  });

  it('never runs more than the concurrency cap at once', async () => {
    const limiter = new Limiter(1000, 3);
    let active = 0;
    let peak = 0;
    await Promise.all(
      Array.from({ length: 20 }, () =>
        limiter.run(async () => {
          active += 1;
          peak = Math.max(peak, active);
          await new Promise((r) => setTimeout(r, 2));
          active -= 1;
        }),
      ),
    );
    expect(peak).toBe(3);
  });
});

describe('parseRateHeaders', () => {
  it('reads seconds or milliseconds and tolerates missing headers', () => {
    expect(parseRateHeaders(new Headers({ 'X-RateLimit-Reset': '1800000007' })).resetMs).toBe(1_800_000_007_000);
    expect(parseRateHeaders(new Headers({ 'X-RateLimit-Reset': '1800000007000' })).resetMs).toBe(1_800_000_007_000);
    expect(parseRateHeaders(new Headers())).toEqual({ limit: null, remaining: null, resetMs: null });
  });
});
