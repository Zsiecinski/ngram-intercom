import { IntercomClient, IntercomError } from '../intercom/client.js';
import type { ConversationDetail, ConversationPart } from '../intercom/types.js';
import { asShopDomain, type ContactInfo } from '../ingest/pipeline.js';
import { hashContactId } from '../ingest/redact.js';
import type { Db } from '../db/schema.js';

export const DEFAULT_PART_LIMIT = 500;

export interface FetchedConversation {
  conv: ConversationDetail;
  partsTruncated: boolean;
  pagesFetched: number;
}

function nextPage(pages: unknown, current: number): number | null {
  const next = (pages as { next?: unknown } | null | undefined)?.next;
  if (next === null || next === undefined) return null;
  if (typeof next === 'number') return next;
  if (typeof next === 'object') {
    const page = (next as { page?: unknown }).page;
    if (typeof page === 'number') return page;
    return current + 1;
  }
  if (typeof next === 'string') return current + 1;
  return null;
}

/**
 * Retrieves one conversation as plaintext. The default response carries the 500 most recent
 * parts, so when there are more we page through all of them (oldest first). If paging is
 * rejected (400 or 422) the default response is kept and flagged as truncated.
 */
export async function fetchFullConversation(client: IntercomClient, id: string): Promise<FetchedConversation> {
  const conv = await client.getConversation(id, { display_as: 'plaintext' });
  const got = conv.conversation_parts?.conversation_parts ?? [];
  // statistics.count_conversation_parts is off by one from the real part count on live data
  // (see docs/API_NOTES.md), so the only reliable signal is hitting the 500 part cap.
  const stat = Number(conv.statistics?.count_conversation_parts ?? 0);
  const needsPaging = got.length >= DEFAULT_PART_LIMIT || stat > DEFAULT_PART_LIMIT + 1;
  if (!needsPaging) return { conv, partsTruncated: false, pagesFetched: 1 };

  const byId = new Map<string, ConversationPart>();
  let page = 1;
  let pagesFetched = 1;
  let complete = false;
  try {
    for (let guard = 0; guard < 400; guard++) {
      const chunk = await client.getConversation(id, { display_as: 'plaintext', page, per_page: DEFAULT_PART_LIMIT });
      pagesFetched += 1;
      const parts = chunk.conversation_parts?.conversation_parts ?? [];
      for (const p of parts) byId.set(String(p.id), p);
      const next = nextPage(chunk.conversation_parts?.pages, page);
      if (parts.length === 0 || next === null || next <= page) {
        complete = true;
        break;
      }
      page = next;
    }
  } catch (err) {
    if (err instanceof IntercomError && (err.status === 400 || err.status === 422)) {
      return { conv, partsTruncated: true, pagesFetched };
    }
    throw err;
  }
  for (const p of got) if (!byId.has(String(p.id))) byId.set(String(p.id), p);
  const all = [...byId.values()].sort((a, b) => Number(a.created_at ?? 0) - Number(b.created_at ?? 0));
  const merged: ConversationDetail = {
    ...conv,
    conversation_parts: { ...(conv.conversation_parts ?? {}), conversation_parts: all, total_count: all.length },
  };
  return { conv: merged, partsTruncated: !complete, pagesFetched };
}

interface RawContact {
  name?: string | null;
  external_id?: string | null;
  custom_attributes?: Record<string, unknown> | null;
}

function text(value: unknown, max = 80): string | null {
  if (typeof value !== 'string') return null;
  const v = value.replace(/\s+/g, ' ').trim();
  return v ? v.slice(0, max) : null;
}

export function contactInfoFrom(raw: RawContact): ContactInfo {
  const attrs = raw.custom_attributes ?? {};
  return {
    shopId: asShopDomain(attrs.shopify_domain) ?? asShopDomain(raw.external_id),
    plan: text(attrs['Shopify Plan']),
    appPlan: text(attrs['Latest Subscription']),
    application: text(attrs.Application),
    name: text(raw.name, 120),
  };
}

const CONTACT_TTL_SECONDS = 7 * 24 * 3600;

/**
 * Resolves shop, plan and application for a contact with one API call per contact per run.
 * Only those fields are persisted (keyed by the hashed contact id). The name stays in memory
 * for redaction and is never written anywhere.
 */
export class ContactResolver {
  private readonly memory = new Map<string, Promise<ContactInfo | null>>();
  apiCalls = 0;

  constructor(
    private readonly client: IntercomClient,
    private readonly db: Db,
    private readonly hashSecret: string,
    private readonly now: () => number = () => Math.floor(Date.now() / 1000),
  ) {}

  get(contactId: string | null | undefined): Promise<ContactInfo | null> {
    if (!contactId) return Promise.resolve(null);
    let pending = this.memory.get(contactId);
    if (!pending) {
      pending = this.load(contactId);
      this.memory.set(contactId, pending);
      if (this.memory.size > 50_000) this.memory.delete(this.memory.keys().next().value as string);
    }
    return pending;
  }

  private async load(contactId: string): Promise<ContactInfo | null> {
    const hash = hashContactId(this.hashSecret, contactId);
    const cached = this.db
      .prepare('SELECT shop_id, plan, app_plan, application, fetched_at FROM contacts_cache WHERE contact_hash = ?')
      .get(hash) as { shop_id: string | null; plan: string | null; app_plan: string | null; application: string | null; fetched_at: number } | undefined;
    if (cached && this.now() - cached.fetched_at < CONTACT_TTL_SECONDS) {
      return { shopId: cached.shop_id, plan: cached.plan, appPlan: cached.app_plan, application: cached.application, name: null };
    }
    let info: ContactInfo | null;
    try {
      this.apiCalls += 1;
      info = contactInfoFrom(await this.client.request<RawContact>('GET', `/contacts/${encodeURIComponent(contactId)}`));
    } catch (err) {
      if (err instanceof IntercomError && err.status === 404) info = null;
      else if (cached) return { shopId: cached.shop_id, plan: cached.plan, appPlan: cached.app_plan, application: cached.application, name: null };
      else throw err;
    }
    this.db
      .prepare(
        `INSERT INTO contacts_cache (contact_hash, shop_id, plan, app_plan, application, fetched_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (contact_hash) DO UPDATE SET shop_id = excluded.shop_id, plan = excluded.plan,
           app_plan = excluded.app_plan, application = excluded.application, fetched_at = excluded.fetched_at`,
      )
      .run(hash, info?.shopId ?? null, info?.plan ?? null, info?.appPlan ?? null, info?.application ?? null, this.now());
    return info;
  }
}
