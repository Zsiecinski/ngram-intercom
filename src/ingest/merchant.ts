import type { Author, ConversationDetail, ConversationPart } from '../intercom/types.js';

/** Allowlists. Anything not listed here is never treated as merchant text. */
export const MERCHANT_AUTHOR_TYPES: ReadonlySet<string> = new Set(['user', 'lead', 'contact']);
/**
 * `comment` is a normal reply. `open` is how Intercom delivers a merchant reply that reopens a
 * closed conversation (seen on real data, see docs/API_NOTES.md).
 */
export const MERCHANT_PART_TYPES: ReadonlySet<string> = new Set(['comment', 'open']);

export function isMerchantAuthor(author: Author | null | undefined): boolean {
  if (!author || typeof author.type !== 'string') return false;
  if (author.from_ai_agent === true || author.is_ai_answer === true) return false;
  return MERCHANT_AUTHOR_TYPES.has(author.type);
}

export function isFinAuthor(author: Author | null | undefined): boolean {
  return author?.from_ai_agent === true || author?.is_ai_answer === true;
}

/** A human teammate: admin author that is not Fin. Bots and teams never count. */
export function isHumanAdmin(author: Author | null | undefined): boolean {
  return author?.type === 'admin' && !isFinAuthor(author);
}

export interface RawMerchantMessage {
  id: string;
  createdAt: number;
  authorType: string;
  authorName: string | null;
  body: string;
  isSource: boolean;
}

export interface ExtractResult {
  messages: RawMerchantMessage[];
  /** Part types that are not in the known set, for logging. */
  unknownPartTypes: string[];
  /** Parts skipped because the redacted flag is set. */
  redactedParts: number;
}

function parts(conv: ConversationDetail): ConversationPart[] {
  return conv.conversation_parts?.conversation_parts ?? [];
}

export function extractMerchantMessages(conv: ConversationDetail): ExtractResult {
  const messages: RawMerchantMessage[] = [];
  const unknownPartTypes: string[] = [];
  let redactedParts = 0;

  const src = conv.source;
  if (src && isMerchantAuthor(src.author) && typeof src.body === 'string' && src.body.trim() !== '') {
    if (src.redacted === true) redactedParts += 1;
    else {
      messages.push({
        id: `src:${conv.id}`,
        createdAt: conv.created_at,
        authorType: String(src.author!.type),
        authorName: src.author?.name ?? null,
        body: src.body,
        isSource: true,
      });
    }
  }

  for (const part of parts(conv)) {
    const type = part.part_type;
    if (type === 'unknown' || typeof type !== 'string') {
      unknownPartTypes.push(String(type));
      continue;
    }
    if (!MERCHANT_PART_TYPES.has(type)) continue;
    if (!isMerchantAuthor(part.author)) continue;
    if (typeof part.body !== 'string' || part.body.trim() === '') continue;
    if (part.redacted === true) {
      redactedParts += 1;
      continue;
    }
    messages.push({
      id: String(part.id),
      createdAt: Number(part.created_at ?? conv.created_at),
      authorType: String(part.author!.type),
      authorName: part.author?.name ?? null,
      body: part.body,
      isSource: false,
    });
  }
  messages.sort((a, b) => a.createdAt - b.createdAt || (a.isSource ? -1 : b.isSource ? 1 : 0));
  return { messages, unknownPartTypes, redactedParts };
}

export type Segment = 'fin_resolved' | 'fin_escalated' | 'fin_unresolved' | 'human_only' | 'no_reply';

const FIN_PREVIEW_SOURCES: ReadonlySet<string> = new Set(['fin_preview', 'workflow_preview']);
const FIN_RESOLVED: ReadonlySet<string> = new Set(['assumed_resolution', 'confirmed_resolution']);
const FIN_ESCALATED: ReadonlySet<string> = new Set(['escalated', 'negative_feedback', 'procedure_handoff']);

/** Fin took part in a live conversation (previews are excluded). */
export function finParticipatedLive(conv: ConversationDetail): boolean {
  if (conv.ai_agent_participated !== true) return false;
  const source = conv.ai_agent?.source_type;
  return !(typeof source === 'string' && FIN_PREVIEW_SOURCES.has(source));
}

export function deriveSegment(conv: ConversationDetail): Segment {
  const all = parts(conv);
  const humanReplies = all.filter((p) => p.part_type === 'comment' && isHumanAdmin(p.author));

  if (finParticipatedLive(conv)) {
    const state = conv.ai_agent?.resolution_state ?? null;
    const firstFin = all.find((p) => isFinAuthor(p.author));
    const finAt = Number(firstFin?.created_at ?? conv.created_at);
    const humanAfterFin = humanReplies.some((p) => Number(p.created_at ?? 0) >= finAt);
    if ((state && FIN_ESCALATED.has(state)) || humanAfterFin) return 'fin_escalated';
    if (state && FIN_RESOLVED.has(state)) return 'fin_resolved';
    return 'fin_unresolved';
  }
  return humanReplies.length > 0 ? 'human_only' : 'no_reply';
}
