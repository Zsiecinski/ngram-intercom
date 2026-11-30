// Decides what kind of conversation this is. Only `merchant_request` counts in totals, phrase
// counts, the feed and outcome stats. The decision is a score built from several signals, never a
// single keyword: a merchant asking "how do I unsubscribe from your emails" stays a merchant request.
import { createHash } from 'node:crypto';

export type Kind = 'merchant_request' | 'bulk_email' | 'auto_reply' | 'notification' | 'other';
export const KINDS: Kind[] = ['merchant_request', 'bulk_email', 'auto_reply', 'notification', 'other'];

export interface KindInput {
  /** True when the conversation arrived by email. Only email can be bulk mail or a notification. */
  isEmail: boolean;
  /** Cleaned, redacted merchant messages in order. */
  messages: string[];
  subject?: string | null;
  segment: string;
  /** Merchant messages dropped by the auto-reply filter at ingest. */
  autoRepliesDropped: number;
  /** Distinct other contacts whose opening message has the same fingerprint. */
  sameBodyContacts: number;
}

export interface KindResult {
  kind: Kind;
  /** Bulk score (higher is more bulk-like). */
  score: number;
  notificationScore: number;
  signals: string[];
}

export const BULK_THRESHOLD = 5;
export const NOTIFICATION_THRESHOLD = 4;

const FOOTER: Array<[string, RegExp]> = [
  ['unsubscribe', /\bunsubscribe\b|\bdesuscribir|\babmelden\b|\bse désabonner|\buitschrijven\b/i],
  ['manage preferences', /\b(?:manage|update|change|edit)\s+(?:your\s+)?(?:e-?mail\s+|subscription\s+|notification\s+)?preferences\b|\be-?mail preferences\b/i],
  ['view in browser', /\bview\s+(?:this\s+)?(?:e-?mail\s+|message\s+|it\s+)?(?:in|on)\s+(?:your\s+|a\s+|the\s+)?(?:web\s+)?browser\b|\bview\s+(?:as\s+a\s+)?web\s?page\b|\bview online\b/i],
  ['no longer wish to receive', /\bno longer (?:wish|want|would like) to receive\b|\bstop receiving (?:these|our)\b|\bopt[- ]out\b/i],
  ['receiving this because', /\byou(?: are|'re| have been)? receiv(?:ing|ed) this (?:e-?mail|message|newsletter)\b|\bwhy did i get this\b|\bthis e-?mail was sent to\b|\bsent to \[EMAIL\]/i],
  ['legal footer', /\ball rights reserved\b|©|\(c\)\s*20\d\d|\bcopyright 20\d\d\b|\badd us to your address book\b|\bforward (?:this )?to a friend\b/i],
];

const PROMO: Array<[string, RegExp]> = [
  ['percent off', /\b\d{1,3}\s?%\s?(?:off|discount|rabatt)\b|\bup to \d{1,3}\s?%|\bsave (?:up to )?\d{1,3}\s?%|\b\d{2}\s?%\b.{0,20}\boff\b/i],
  ['sitewide', /\bsite-?wide\b|\bstorewide\b|\beverything (?:is )?on sale\b/i],
  ['sale ends', /\b(?:sale|offer|deal|discount)s?\s+ends?\b|\bends\s+(?:tonight|today|soon|at midnight|monday|sunday|friday)\b|\blast chance\b|\bfinal (?:hours|day)\b|\bhurry\b/i],
  ['shop now', /\bshop (?:now|the|our|black friday|cyber monday|today)\b|\bbuy now\b|\border now\b/i],
  ['seasonal sale', /\bblack friday\b|\bcyber monday\b|\bbfcm\b|\bflash sale\b|\bholiday sale\b|\bclearance\b/i],
  ['discount code', /\b(?:use|with|enter)\s+(?:the\s+)?(?:promo\s+|coupon\s+|discount\s+)?code\b|\bno code needed\b|\bapplied automatically at checkout\b|\bpromo code\b|\bcoupon code\b/i],
  ['free shipping', /\bfree (?:shipping|delivery|returns)\b/i],
  ['limited time', /\blimited[- ]time\b|\bexclusive (?:offer|deal|access|discount)s?\b|\bdon'?t miss\b|\bnew arrivals?\b|\bback in stock\b|\bjust dropped\b|\bbest ?sellers?\b/i],
];

const NOTIFICATION: Array<[string, RegExp]> = [
  ['automated message', /\bthis is an? (?:automated|automatic|system[- ]generated)\b|\bautomatically generated\b|\bdo not reply\b|\bdon'?t reply to this\b|\bno-?reply\b|\bthis mailbox is not monitored\b/i],
  ['status update', /\byour (?:order|payment|invoice|receipt|subscription|payout|refund|shipment|package|booking|ticket|request|case|account) (?:has been|was|is now|is being|will be)\b/i],
  ['transaction document', /\b(?:invoice|receipt|order|payment|transaction) (?:#|no\.?|number|id)\s*[:#]?\s*\w+|\border confirmation\b|\bpayment (?:received|confirmation|failed|due)\b/i],
  ['account security', /\bverify your (?:e-?mail|account)\b|\bsecurity alert\b|\bnew (?:login|sign[- ]in)\b|\bpassword (?:reset|was changed)\b|\bverification code\b|\bone[- ]time (?:password|code)\b/i],
  ['delivery failure', /\bdelivery status notification\b|\bmail delivery (?:failed|subsystem)\b|\bundeliverable\b|\bmessage (?:could not|couldn'?t) be delivered\b|\baddress (?:not found|couldn'?t be found)\b/i],
  ['system notice', /\bnotification\b.{0,40}\b(?:settings|preferences)\b|\bhas been (?:shipped|delivered|processed|scheduled|created|updated|approved|declined|cancell?ed)\b/i],
];

/** Signs that a person is writing to us about their own store or problem. */
const REQUEST_RE = /\b(?:how (?:do|can|to) (?:i|we)|can (?:you|i|we)|could you|would you|please (?:help|fix|check|advise|let me know)|i (?:need|can'?t|cannot|tried|installed|uninstalled)|we (?:need|can'?t|cannot|tried|installed)|my (?:store|shop|app|account|theme|size chart|events?|tickets?|products?|customers?)|our (?:store|shop|app|account|theme)|help me|not working|doesn'?t work|is there a way)\b/i;
const FIRST_PERSON_RE = /(?<![\p{L}\p{N}'])(?:i|i'm|i've|my|me|we|our|us)(?![\p{L}\p{N}])/giu;
const URL_MARKER_RE = /\[URL:[^\]\s]*\]/g;

function hits(text: string, patterns: Array<[string, RegExp]>): string[] {
  return patterns.filter(([, re]) => re.test(text)).map(([name]) => name);
}

/**
 * Fingerprint of an opening message: the first 400 characters, lower-cased, with digits and
 * redaction markers flattened. Identical newsletters sent to different recipients share it.
 */
export function bodyFingerprint(text: string): string | null {
  const norm = text.toLowerCase().replace(/\[[a-z]+(?::[^\]\s]*)?\]/gi, '[m]').replace(/\d/g, '0').replace(/[^\p{L}\p{N}[\]]+/gu, ' ').trim();
  if (norm.length < 160) return null; // too short to tell a template from a common sentence
  return createHash('sha256').update(norm.slice(0, 400)).digest('hex').slice(0, 20);
}

/**
 * Everything the decision needs from the message text, as plain numbers and labels. Stored on the
 * conversation so the kind can be recomputed later (when more senders of the same body arrive, or
 * when weights change) without the original text, which is not kept.
 */
export interface KindFeatures {
  email: boolean;
  messages: number;
  autoDropped: number;
  footer: string[];
  promo: string[];
  notice: string[];
  urls: number;
  firstLen: number;
  asksUs: boolean;
  laterAsks: boolean;
  firstPerson: number;
}

export function extractKindFeatures(input: Pick<KindInput, 'isEmail' | 'messages' | 'subject' | 'autoRepliesDropped'>): KindFeatures {
  const text = input.messages.join('\n');
  const first = input.messages[0] ?? '';
  return {
    email: input.isEmail,
    messages: input.messages.length,
    autoDropped: input.autoRepliesDropped,
    footer: hits(text, FOOTER),
    promo: hits(text, PROMO),
    notice: hits(`${input.subject ?? ''}\n${text}`, NOTIFICATION),
    urls: (first.match(URL_MARKER_RE) ?? []).length,
    firstLen: first.length,
    asksUs: REQUEST_RE.test(first.slice(0, 1200)),
    laterAsks: input.messages.slice(1).some((m) => REQUEST_RE.test(m)),
    firstPerson: (first.slice(0, 800).match(FIRST_PERSON_RE) ?? []).length,
  };
}

/**
 * Recomputes the "is this a person asking us something" signals from stored text. Those sentences
 * survive boilerplate removal, so they can follow a change to the request pattern without a refetch.
 * Footer, promotional and link counts stay as measured at ingest.
 */
export function refreshRequestSignals(f: KindFeatures, messages: string[]): KindFeatures {
  if (messages.length === 0) return f;
  const first = messages[0] ?? '';
  return {
    ...f,
    asksUs: REQUEST_RE.test(first.slice(0, 1200)),
    laterAsks: messages.slice(1).some((m) => REQUEST_RE.test(m)),
    firstPerson: (first.slice(0, 800).match(FIRST_PERSON_RE) ?? []).length,
  };
}

/** Facts about the conversation that are not in the text. */
export interface KindContext {
  /** No shop and no app could be identified. */
  unattributed?: boolean;
  /** Conversations from this same contact when it has no shop and is over the limit, else 0. */
  heavyContact?: number;
}

/** A contact with no shop and more conversations than this is internal testing, not a merchant. */
export const HEAVY_CONTACT_MIN = 50;

export function decideKind(f: KindFeatures, segment: string, sameBodyContacts: number, extra: KindContext = {}): KindResult {
  const signals: string[] = [];
  if (f.messages === 0) {
    const kind: Kind = f.autoDropped > 0 ? 'auto_reply' : 'other';
    return { kind, score: 0, notificationScore: 0, signals: [kind === 'auto_reply' ? 'every merchant message was an auto-reply' : 'no merchant text'] };
  }
  if (extra.heavyContact) {
    return { kind: 'other', score: 0, notificationScore: 0, signals: [`internal testing: one contact with ${extra.heavyContact} conversations and no shop`] };
  }
  if (!f.email) return { kind: 'merchant_request', score: 0, notificationScore: 0, signals: ['chat'] };

  let score = 0;
  if (f.footer.length) {
    score += Math.min(4, f.footer.length * 2);
    signals.push(...f.footer.map((x) => `footer: ${x}`));
  }
  if (f.promo.length) {
    score += Math.min(3, f.promo.length);
    signals.push(...f.promo.map((x) => `promo: ${x}`));
  }
  if (f.urls >= 4) {
    score += f.urls >= 10 ? 2 : 1;
    signals.push(`${f.urls} links`);
  }
  if (f.firstLen >= 1500) {
    score += f.firstLen >= 4000 ? 2 : 1;
    signals.push(`long body (${f.firstLen} chars)`);
  }
  if (sameBodyContacts >= 2) {
    // The same long opening from several different senders is a template by definition.
    score += sameBodyContacts >= 4 ? 5 : 3;
    signals.push(`same body from ${sameBodyContacts} other contacts`);
  }
  const unanswered = segment === 'no_reply' || segment === 'fin_unresolved';
  // A teammate wrote back: whatever it looked like, it was support work.
  const humanHandled = segment === 'human_only' || segment === 'fin_escalated';
  if (unanswered) {
    score += 1;
    signals.push('nobody replied');
  }
  if (humanHandled) {
    score -= 3;
    signals.push('a teammate handled it');
  }
  if (f.messages >= 3) {
    score -= 2;
    signals.push('back and forth');
  }
  // A later message that asks us something means a person followed up: mailers never do.
  if (f.laterAsks) {
    score -= 3;
    signals.push('follow-up asks us something');
  }
  if (f.firstLen < 300) {
    score -= 2;
    signals.push('short message');
  }
  if (f.asksUs) {
    score -= 1;
    signals.push('asks us something');
  }

  const strongEvidence = f.footer.length >= 1 || f.promo.length >= 2 || sameBodyContacts >= 2;
  if (score >= BULK_THRESHOLD && strongEvidence && !humanHandled) return { kind: 'bulk_email', score, notificationScore: 0, signals };

  let notificationScore = Math.min(4, f.notice.length * 2);
  if (unanswered) notificationScore += 1;
  if (f.messages === 1) notificationScore += 1;
  if (f.asksUs) notificationScore -= 3;
  // Notifications are written by systems: they do not say "I", "my" or "we".
  if (f.firstPerson >= 2) notificationScore -= 2;
  if (f.notice.length >= 1 && notificationScore >= NOTIFICATION_THRESHOLD && !humanHandled) {
    return { kind: 'notification', score, notificationScore, signals: [...signals, ...f.notice.map((n) => `notice: ${n}`)] };
  }
  // Mail to the general inbox from a sender with no install, that nobody answered and that asks
  // nothing: not a merchant request. It stays searchable behind the chart toggle.
  if (extra.unattributed && unanswered && !f.asksUs && !f.laterAsks) {
    return { kind: 'other', score, notificationScore, signals: [...signals, 'unattributed inbound email: no shop, no app, no reply, asks nothing'] };
  }
  return { kind: 'merchant_request', score, notificationScore, signals };
}

export function classifyKind(input: KindInput): KindResult {
  return decideKind(extractKindFeatures(input), input.segment, input.sameBodyContacts);
}
