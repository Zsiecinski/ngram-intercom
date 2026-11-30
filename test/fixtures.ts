// Fixtures shaped like real v2.18 responses seen in Phase 2 discovery, with invented content.
import { AppMatcher, type AppsConfig } from '../src/ingest/apps.js';
import type { WordLists } from '../src/ingest/ngrams.js';
import { loadWordLists } from '../src/ingest/ngrams.js';
import type { IngestContext } from '../src/ingest/pipeline.js';
import type { Author, ConversationDetail, ConversationPart } from '../src/intercom/types.js';
import { loadAppsConfig } from '../src/ingest/apps.js';

export const T0 = 1_793_000_000; // a Tuesday in late 2026, unix seconds

export const user = (name = 'Dana Whitfield'): Author => ({ type: 'user', id: 'u1', name, email: 'dana@example-shop.test', from_ai_agent: false, is_ai_answer: false });
export const lead = (): Author => ({ type: 'lead', id: 'l1', name: null, email: 'lead@example.test', from_ai_agent: false, is_ai_answer: false });
export const admin = (): Author => ({ type: 'admin', id: '900', name: 'Agent Smith', email: 'agent@company.test', from_ai_agent: false, is_ai_answer: false });
export const bot = (): Author => ({ type: 'bot', id: '901', name: 'Operator', email: 'operator@company.test', from_ai_agent: false, is_ai_answer: false });
export const fin = (isAnswer = true): Author => ({ type: 'bot', id: '902', name: 'Fin', email: 'fin@company.test', from_ai_agent: true, is_ai_answer: isAnswer });
/** The docs also show Fin as an admin author. */
export const finAsAdmin = (): Author => ({ type: 'admin', id: '903', name: 'Fin', email: 'fin@company.test', from_ai_agent: true, is_ai_answer: false });

let partSeq = 1000;
export function part(part_type: string, author: Author, body: string | null, at = T0, extra: Partial<ConversationPart> = {}): ConversationPart {
  partSeq += 1;
  return { type: 'conversation_part', id: String(partSeq), part_type, body, created_at: at, updated_at: at, author, redacted: false, ...extra };
}

export interface ConvOptions {
  id?: string;
  at?: number;
  sourceAuthor?: Author;
  sourceBody?: string;
  sourceType?: string;
  subject?: string;
  url?: string | null;
  brand?: string;
  tags?: string[];
  parts?: ConversationPart[];
  aiAgent?: ConversationDetail['ai_agent'];
  aiParticipated?: boolean;
  rating?: ConversationDetail['conversation_rating'];
  attrs?: Record<string, unknown>;
  externalId?: string | null;
  contactId?: string;
  team?: number | null;
}

let convSeq = 500;
export function conv(o: ConvOptions = {}): ConversationDetail {
  convSeq += 1;
  const at = o.at ?? T0;
  const sourceType = o.sourceType ?? 'conversation';
  return {
    type: 'conversation',
    id: o.id ?? String(convSeq),
    created_at: at,
    updated_at: at + 600,
    state: 'closed',
    open: false,
    source: {
      type: sourceType,
      id: 's1',
      delivered_as: 'customer_initiated',
      subject: o.subject ?? '',
      body: o.sourceBody ?? 'The size chart is not showing on my product page',
      author: o.sourceAuthor ?? user(),
      url: o.url === undefined ? 'https://app.kiwisizing.com/admin/app/dashboard' : o.url,
      redacted: false,
    },
    contacts: { contacts: [{ type: 'contact', id: o.contactId ?? 'contact-1', external_id: o.externalId === undefined ? 'demo-store.myshopify.com' : o.externalId }] },
    admin_assignee_id: 0,
    team_assignee_id: o.team ?? 0,
    tags: { tags: (o.tags ?? []).map((name, i) => ({ id: String(i + 1), name })) },
    custom_attributes: { Brand: o.brand ?? 'Kiwi Size Chart & Recommender', Language: 'English', ...(o.attrs ?? {}) },
    conversation_rating: o.rating ?? null,
    statistics: { count_conversation_parts: (o.parts ?? []).length },
    ai_agent_participated: o.aiParticipated ?? false,
    ai_agent: o.aiAgent ?? null,
    channel: sourceType === 'email' ? { initial: 'email', current: 'email' } : { initial: 'messenger', current: 'messenger' },
    conversation_parts: { type: 'conversation_part.list', conversation_parts: o.parts ?? [], total_count: (o.parts ?? []).length },
  };
}

export const appsConfig: AppsConfig = loadAppsConfig('config/apps.json');
export const matcher = new AppMatcher(appsConfig);
export const lists: WordLists = loadWordLists('config');

export function ctx(extra: Partial<IngestContext> = {}): IngestContext {
  return { matcher, boilerplate: new Set(), hashSecret: 'unit-test-secret', now: T0 + 1000, ...extra };
}
