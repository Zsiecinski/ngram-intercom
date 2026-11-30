import { detect } from 'tinyld';
import type { Db } from '../db/schema.js';
import type { ConversationDetail } from '../intercom/types.js';
import type { AppMatcher, AppRuleInput } from './apps.js';
import { bodyToText, isAutoReply, removeBoilerplate, stripFormMetadata, stripQuotedReplies, stripSignature, textHash } from './clean.js';
import { bodyFingerprint, decideKind, extractKindFeatures, HEAVY_CONTACT_MIN, type Kind } from './kind.js';
import { deriveSegment, extractMerchantMessages, finParticipatedLive, isFinAuthor, isHumanAdmin, type Segment } from './merchant.js';
import { buildNamePatterns, hashContactId, redact } from './redact.js';

/** What we keep from a contact fetch. The name is used for redaction only and is never stored. */
export interface ContactInfo {
  shopId: string | null;
  plan: string | null;
  appPlan: string | null;
  application: string | null;
  name?: string | null;
}

export interface IngestContext {
  matcher: AppMatcher;
  boilerplate: ReadonlySet<string>;
  hashSecret: string;
  /** Unix seconds. */
  now: number;
  /** Distinct other contacts whose opening message has this fingerprint. Used to spot bulk mail. */
  sameBodyContacts?: (fingerprint: string, contactHash: string | null) => number;
  /** Stored conversations from this contact. Used to spot internal testing. */
  contactConversations?: (contactHash: string) => number;
}

export interface ConversationRow {
  id: string;
  created_at: number;
  updated_at: number;
  first_merchant_at: number | null;
  week: string | null;
  day: string | null;
  app_key: string;
  shop_id: string | null;
  shop_key: string;
  brand_id: string | null;
  team_assignee_id: string | null;
  admin_assignee_id: string | null;
  state: string | null;
  source_type: string | null;
  channel: string | null;
  tags_json: string;
  plan: string | null;
  app_plan: string | null;
  language: string | null;
  ai_agent_participated: number;
  fin_source_type: string | null;
  fin_resolution_state: string | null;
  fin_last_answer_type: string | null;
  segment: Segment;
  rating: number | null;
  has_rating_remark: number;
  merchant_msg_count: number;
  contact_hash: string | null;
  parts_truncated: number;
  deleted: number;
  excluded: string | null;
  synced_at: number;
  source_url_host: string | null;
  fin_source_title: string | null;
  contact_app: string | null;
  kind: Kind;
  kind_score: number | null;
  kind_signals: string | null;
  kind_features: string | null;
  body_fp: string | null;
  auto_dropped: number;
}

export interface MessageRow {
  id: string;
  conversation_id: string;
  created_at: number;
  seq: number;
  author_type: string;
  text: string;
  text_hash: string;
  is_dup: number;
  lang: string | null;
}

export interface Processed {
  row: ConversationRow;
  messages: MessageRow[];
  unknownPartTypes: string[];
  dropped: { autoReplies: number; empty: number; redactedParts: number };
  /** What Fin and agents wrote back, redacted like merchant text. */
  replies: ReplyRow[];
  extra: { first_reply_secs: number | null; human_reply_secs: number | null; close_secs: number | null; rating_remark: string | null; cx_score: number | null; cx_reasons: string | null };
}

export interface ReplyRow {
  id: string;
  conversation_id: string;
  created_at: number;
  seq: number;
  author: 'fin' | 'admin';
  text: string;
}

export const MAX_REPLIES = 12;
export const MAX_REPLY_CHARS = 1500;

const SHOP_RE = /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/i;

export function asShopDomain(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const v = value.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  return SHOP_RE.test(v) ? v : null;
}

/** Monday (UTC) of the week containing the timestamp, as YYYY-MM-DD. */
export function weekOf(unixSeconds: number): string {
  const d = new Date(unixSeconds * 1000);
  const dow = (d.getUTCDay() + 6) % 7;
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - dow)).toISOString().slice(0, 10);
}

export function dayOf(unixSeconds: number): string {
  return new Date(unixSeconds * 1000).toISOString().slice(0, 10);
}

const LANGUAGE_NAMES: Record<string, string> = {
  english: 'en', dutch: 'nl', spanish: 'es', french: 'fr', german: 'de', italian: 'it', portuguese: 'pt',
  'brazilian portuguese': 'pt', 'simplified chinese': 'zh', 'traditional chinese': 'zh', chinese: 'zh', japanese: 'ja',
  korean: 'ko', polish: 'pl', turkish: 'tr', swedish: 'sv', danish: 'da', norwegian: 'no', finnish: 'fi', russian: 'ru',
  arabic: 'ar', hebrew: 'he', hungarian: 'hu', czech: 'cs', greek: 'el', romanian: 'ro', vietnamese: 'vi', thai: 'th',
  indonesian: 'id', ukrainian: 'uk', bulgarian: 'bg', croatian: 'hr', slovak: 'sk', slovenian: 'sl', hindi: 'hi',
  catalan: 'ca', estonian: 'et', latvian: 'lv', lithuanian: 'lt', malay: 'ms', serbian: 'sr',
};

export function languageCode(name: unknown): string | null {
  if (typeof name !== 'string' || !name.trim()) return null;
  const key = name.trim().toLowerCase();
  return LANGUAGE_NAMES[key] ?? (/^[a-z]{2}$/.test(key) ? key : null);
}

function detectLanguage(text: string, fallback: string | null): string {
  if (text.length > 40) {
    const guess = detect(text);
    if (guess) return guess;
  }
  return fallback ?? 'und';
}

function str(value: unknown): string | null {
  if (value === null || value === undefined || value === '') return null;
  return String(value);
}

function hostOf(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

export function ruleInputFor(conv: ConversationDetail, contact: ContactInfo | null): AppRuleInput {
  const attrs = conv.custom_attributes ?? {};
  return {
    brand: str(attrs.Brand),
    sourceUrl: str(conv.source?.url),
    tags: (conv.tags?.tags ?? []).map((t) => String(t.name ?? '')).filter(Boolean),
    finSourceTitle: str(conv.ai_agent?.source_title),
    contactApplication: contact?.application ?? null,
    teamAssigneeId: str(conv.team_assignee_id),
    sourceSubject: str(conv.source?.subject),
  };
}

/**
 * Turns one Intercom conversation into rows. Pure: no I/O. Nothing in the output contains names,
 * emails, raw contact ids or unredacted message text.
 */
export function processConversation(
  conv: ConversationDetail,
  contact: ContactInfo | null,
  ctx: IngestContext,
  opts: { partsTruncated?: boolean } = {},
): Processed {
  const attrs = conv.custom_attributes ?? {};
  const input = ruleInputFor(conv, contact);
  const excluded = ctx.matcher.excluded(input);
  const extracted = excluded ? { messages: [], unknownPartTypes: [], redactedParts: 0 } : extractMerchantMessages(conv);

  const firstContactId = conv.contacts?.contacts?.[0]?.id;
  const contactHash = firstContactId ? hashContactId(ctx.hashSecret, String(firstContactId)) : null;
  const names = buildNamePatterns([contact?.name, ...extracted.messages.map((m) => m.authorName)]);

  const channel = conv.channel as { initial?: string; current?: string } | string | null | undefined;
  const channelInitial = typeof channel === 'string' ? channel : (channel?.initial ?? null);
  const channelCurrent = typeof channel === 'string' ? channel : (channel?.current ?? null);
  const isEmail = conv.source?.type === 'email' || channelInitial === 'email' || channelCurrent === 'email';
  const convLanguage = languageCode(attrs.Language);

  const messages: MessageRow[] = [];
  const kindTexts: string[] = [];
  const seenHashes = new Set<string>();
  const dropped = { autoReplies: 0, empty: 0, redactedParts: extracted.redactedParts };
  for (const raw of extracted.messages) {
    let text = bodyToText(raw.body);
    text = stripFormMetadata(stripQuotedReplies(text));
    if (isEmail) {
      text = stripSignature(text);
      if (isAutoReply(text, raw.isSource ? conv.source?.subject : null)) {
        dropped.autoReplies += 1;
        continue;
      }
    }
    // Redaction runs before boilerplate hashing so stored line hashes never depend on raw PII.
    text = redact(text, names);
    // The kind detector reads the message before boilerplate removal: unsubscribe footers and
    // other template lines are exactly what the boilerplate pass strips. Never stored.
    if (/[\p{L}\p{N}]/u.test(text)) kindTexts.push(text);
    // Redact again after lines were removed: removing a line can bring two fragments together.
    text = redact(removeBoilerplate(text, ctx.boilerplate), names);
    if (!/[\p{L}\p{N}]/u.test(text)) {
      dropped.empty += 1;
      continue;
    }
    const hash = textHash(text);
    const isDup = seenHashes.has(hash) ? 1 : 0;
    seenHashes.add(hash);
    messages.push({
      id: raw.id,
      conversation_id: String(conv.id),
      created_at: raw.createdAt,
      seq: messages.length,
      author_type: raw.authorType,
      text,
      text_hash: hash,
      is_dup: isDup,
      lang: detectLanguage(text, convLanguage),
    });
  }

  const firstMerchantAt = messages.length ? Math.min(...messages.map((m) => m.created_at)) : null;
  const shopId =
    asShopDomain(contact?.shopId) ??
    asShopDomain(conv.contacts?.contacts?.[0]?.external_id) ??
    asShopDomain(attrs['Shopify Domain (confirmed)']) ??
    asShopDomain(attrs['Shopify Domain']) ??
    asShopDomain(attrs['MyShopify URL']);
  const tags = input.tags;
  const ratingRaw = conv.conversation_rating?.rating;
  const ignoreCsat = tags.includes('ignore_csat');
  const rating = !ignoreCsat && typeof ratingRaw === 'number' && ratingRaw >= 1 && ratingRaw <= 5 ? Math.round(ratingRaw) : null;
  const finLive = finParticipatedLive(conv);
  const appKey = ctx.matcher.match(input);
  const segment = deriveSegment(conv);
  const bodyFp = kindTexts[0] ? bodyFingerprint(kindTexts[0]) : null;
  const features = excluded ? null : extractKindFeatures({ isEmail, messages: kindTexts, subject: conv.source?.subject ?? null, autoRepliesDropped: dropped.autoReplies });
  const kind = features
    ? decideKind(features, segment, bodyFp && ctx.sameBodyContacts ? ctx.sameBodyContacts(bodyFp, contactHash) : 0, {
        unattributed: appKey === 'unknown' && !shopId,
        heavyContact: !shopId && contactHash && ctx.contactConversations && ctx.contactConversations(contactHash) > HEAVY_CONTACT_MIN ? ctx.contactConversations(contactHash) : 0,
      })
    : { kind: 'other' as Kind, score: 0, notificationScore: 0, signals: ['excluded'] };

  const row: ConversationRow = {
    id: String(conv.id),
    created_at: conv.created_at,
    updated_at: conv.updated_at,
    first_merchant_at: firstMerchantAt,
    week: firstMerchantAt === null ? null : weekOf(firstMerchantAt),
    day: firstMerchantAt === null ? null : dayOf(firstMerchantAt),
    app_key: appKey,
    shop_id: shopId,
    shop_key: shopId ?? (contactHash ? `c:${contactHash.slice(0, 24)}` : `v:${conv.id}`),
    brand_id: input.brand,
    team_assignee_id: input.teamAssigneeId === '0' ? null : input.teamAssigneeId,
    admin_assignee_id: str(conv.admin_assignee_id) === '0' ? null : str(conv.admin_assignee_id),
    state: str(conv.state),
    source_type: str(conv.source?.type),
    channel: channelInitial,
    tags_json: JSON.stringify(tags),
    plan: contact?.plan ?? str(attrs['Shopify Plan']),
    app_plan: contact?.appPlan ?? null,
    language: convLanguage ?? (messages[0]?.lang ?? null),
    ai_agent_participated: finLive ? 1 : 0,
    fin_source_type: str(conv.ai_agent?.source_type),
    fin_resolution_state: str(conv.ai_agent?.resolution_state),
    fin_last_answer_type: str(conv.ai_agent?.last_answer_type),
    segment,
    rating,
    has_rating_remark: conv.conversation_rating?.remark ? 1 : 0,
    merchant_msg_count: messages.length,
    contact_hash: contactHash,
    parts_truncated: opts.partsTruncated ? 1 : 0,
    deleted: 0,
    excluded,
    synced_at: ctx.now,
    source_url_host: hostOf(conv.source?.url),
    fin_source_title: input.finSourceTitle,
    contact_app: contact?.application ?? null,
    kind: kind.kind,
    kind_score: kind.score,
    kind_signals: JSON.stringify(kind.signals),
    kind_features: features ? JSON.stringify(features) : null,
    body_fp: bodyFp,
    auto_dropped: dropped.autoReplies,
  };
  // Replies from Fin and from agents: the answer Fin gave and the one that resolved it.
  // Agents sign their replies. Their names are removed like a merchant's.
  const replyNames = buildNamePatterns([contact?.name, ...extracted.messages.map((m) => m.authorName), ...(conv.conversation_parts?.conversation_parts ?? []).filter((x) => isHumanAdmin(x.author)).map((x) => x.author?.name)]);
  const replies: ReplyRow[] = [];
  let firstReplyAt: number | null = null;
  let humanReplyAt: number | null = null;
  if (!excluded) {
    for (const part of conv.conversation_parts?.conversation_parts ?? []) {
      if (part.part_type !== 'comment' || part.redacted === true || typeof part.body !== 'string') continue;
      const author = isFinAuthor(part.author) ? 'fin' : isHumanAdmin(part.author) ? 'admin' : null;
      if (!author) continue;
      const at = Number(part.created_at ?? conv.created_at);
      if (firstMerchantAt !== null && at >= firstMerchantAt) {
        firstReplyAt ??= at;
        if (author === 'admin') humanReplyAt ??= at;
      }
      if (replies.length >= MAX_REPLIES) continue;
      const text = redact(stripQuotedReplies(bodyToText(part.body)), replyNames).slice(0, MAX_REPLY_CHARS).trim();
      if (!/[\p{L}\p{N}]/u.test(text)) continue;
      replies.push({ id: String(part.id), conversation_id: String(conv.id), created_at: at, seq: replies.length, author, text });
    }
  }
  const closeRaw = (conv.statistics as Record<string, unknown> | null | undefined)?.time_to_first_close;
  const remark = !ignoreCsat && typeof conv.conversation_rating?.remark === 'string' ? redact(conv.conversation_rating.remark, names).slice(0, 600).trim() : '';
  // Intercom's own score for the conversation. The explanation text that comes with it is not kept.
  const cxRaw = attrs['CX Score rating'];
  const cxScore = !excluded && typeof cxRaw === 'number' && cxRaw >= 1 && cxRaw <= 5 ? Math.round(cxRaw) : null;
  const cxReasons = cxReasonsOf(attrs['CX Score reasons']);
  const extra = {
    first_reply_secs: firstReplyAt !== null && firstMerchantAt !== null ? firstReplyAt - firstMerchantAt : null,
    human_reply_secs: humanReplyAt !== null && firstMerchantAt !== null ? humanReplyAt - firstMerchantAt : null,
    close_secs: typeof closeRaw === 'number' && closeRaw >= 0 ? Math.round(closeRaw) : null,
    rating_remark: remark || null,
    cx_score: cxScore,
    cx_reasons: cxScore !== null && cxReasons.length ? JSON.stringify(cxReasons) : null,
  };
  return { row, messages, unknownPartTypes: extracted.unknownPartTypes, dropped, replies, extra };
}

/**
 * Reason labels Intercom attaches to a CX Score, as "name:value" ("user_effort:high"). Only short
 * lower-case identifiers are kept, so nothing free-form can come through this field.
 */
export function cxReasonsOf(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const ident = /^[a-z][a-z_]{0,39}$/;
  const out: string[] = [];
  for (const item of raw) {
    const r = item as { name?: unknown; value?: unknown } | null;
    if (r && typeof r.name === 'string' && typeof r.value === 'string' && ident.test(r.name) && ident.test(r.value)) out.push(`${r.name}:${r.value}`);
  }
  return [...new Set(out)].slice(0, 8);
}

const CONV_COLUMNS: Array<keyof ConversationRow> = [
  'id', 'created_at', 'updated_at', 'first_merchant_at', 'week', 'day', 'app_key', 'shop_id', 'shop_key', 'brand_id',
  'team_assignee_id', 'admin_assignee_id', 'state', 'source_type', 'channel', 'tags_json', 'plan', 'app_plan', 'language',
  'ai_agent_participated', 'fin_source_type', 'fin_resolution_state', 'fin_last_answer_type', 'segment', 'rating',
  'has_rating_remark', 'merchant_msg_count', 'contact_hash', 'parts_truncated', 'deleted', 'excluded', 'synced_at',
  'source_url_host', 'fin_source_title', 'contact_app', 'kind', 'kind_score', 'kind_signals', 'kind_features', 'body_fp', 'auto_dropped',
];

export interface UpsertResult {
  /** Weeks whose aggregates are now stale (the old and the new week of the conversation). */
  weeks: string[];
  changed: boolean;
}

/**
 * Idempotent: replaces the conversation row and all of its messages in one transaction.
 * Returns changed=false when the stored content is already identical.
 */
export function upsertConversation(db: Db, processed: Processed): UpsertResult {
  const { row, messages } = processed;
  return db.transaction((): UpsertResult => {
    const old = db.prepare('SELECT * FROM conversations WHERE id = ?').get(row.id) as ConversationRow | undefined;
    const oldMessages = db
      .prepare('SELECT id, text_hash, is_dup, created_at FROM messages WHERE conversation_id = ? ORDER BY seq')
      .all(row.id) as Array<{ id: string; text_hash: string; is_dup: number; created_at: number }>;
    const sameMessages =
      oldMessages.length === messages.length &&
      oldMessages.every((m, i) => m.id === messages[i]!.id && m.text_hash === messages[i]!.text_hash && m.is_dup === messages[i]!.is_dup);
    const sameRow = !!old && CONV_COLUMNS.every((c) => c === 'synced_at' || old[c] === row[c]);

    const cols = CONV_COLUMNS.join(', ');
    const updates = CONV_COLUMNS.filter((c) => c !== 'id').map((c) => `${c} = excluded.${c}`).join(', ');
    db.prepare(
      `INSERT INTO conversations (${cols}) VALUES (${CONV_COLUMNS.map((c) => `@${c}`).join(', ')})
       ON CONFLICT (id) DO UPDATE SET ${updates}`,
    ).run(row);

    if (!sameMessages) {
      db.prepare('DELETE FROM messages WHERE conversation_id = ?').run(row.id);
      const insert = db.prepare(
        `INSERT INTO messages (id, conversation_id, created_at, seq, author_type, text, text_hash, is_dup, lang)
         VALUES (@id, @conversation_id, @created_at, @seq, @author_type, @text, @text_hash, @is_dup, @lang)
         ON CONFLICT (id) DO NOTHING`,
      );
      for (const m of messages) insert.run(m);
    }
    // Replies and timings are replaced every time. They feed no weekly aggregate.
    db.prepare('DELETE FROM replies WHERE conversation_id = ?').run(row.id);
    const addReply = db.prepare('INSERT INTO replies (id, conversation_id, created_at, seq, author, text) VALUES (@id, @conversation_id, @created_at, @seq, @author, @text) ON CONFLICT (id) DO NOTHING');
    for (const r of processed.replies ?? []) addReply.run(r);
    if (processed.extra) {
      db.prepare('INSERT INTO conv_extra (conversation_id, first_reply_secs, human_reply_secs, close_secs, rating_remark, cx_score, cx_reasons) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (conversation_id) DO UPDATE SET first_reply_secs = excluded.first_reply_secs, human_reply_secs = excluded.human_reply_secs, close_secs = excluded.close_secs, rating_remark = excluded.rating_remark, cx_score = excluded.cx_score, cx_reasons = excluded.cx_reasons').run(row.id, processed.extra.first_reply_secs, processed.extra.human_reply_secs, processed.extra.close_secs, processed.extra.rating_remark, processed.extra.cx_score, processed.extra.cx_reasons);
    }
    const weeks = [...new Set([old?.week, row.week].filter((w): w is string => typeof w === 'string'))];
    return { weeks: sameRow && sameMessages ? [] : weeks, changed: !(sameRow && sameMessages) };
  })();
}

/** Marks a conversation deleted and removes its text. Returns the week that became stale. */
export function purgeConversation(db: Db, id: string, now: number): string | null {
  return db.transaction(() => {
    const old = db.prepare('SELECT week, deleted FROM conversations WHERE id = ?').get(id) as { week: string | null; deleted: number } | undefined;
    if (!old) return null;
    db.prepare('DELETE FROM messages WHERE conversation_id = ?').run(id);
    db.prepare('DELETE FROM replies WHERE conversation_id = ?').run(id);
    db.prepare('DELETE FROM conv_extra WHERE conversation_id = ?').run(id);
    db.prepare('UPDATE conversations SET deleted = 1, merchant_msg_count = 0, synced_at = ? WHERE id = ?').run(now, id);
    return old.deleted ? null : old.week;
  })();
}
