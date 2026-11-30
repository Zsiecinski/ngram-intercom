import { createHmac } from 'node:crypto';

export const MARKER_RE = /\[(?:EMAIL|PHONE|TOKEN|NAME|URL:[^\]\s]*)\]/g;

const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9-]+(?:\.[A-Z0-9-]+)*\.[A-Z]{2,}/gi;
const URL_RE = /\b(?:https?:\/\/|ftp:\/\/)(?:[^\s/@]+@)?([^\s/?#"'<>()[\]]+)[^\s"'<>]*/gi;
const TLDS =
  'com|net|org|io|co|app|shop|store|dev|ai|me|us|uk|ca|au|de|fr|nl|es|it|se|no|dk|fi|be|ch|at|ie|nz|jp|br|mx|in|info|biz|online|site|xyz|tech|cloud|page|link';
const BARE_DOMAIN_RE = new RegExp(
  `(?<![\\w@.\\[:/-])((?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\\.)+(?:${TLDS}))(?![\\w-])((?:/|\\?)[^\\s"'<>]*)?`,
  'gi',
);
const LONG_DIGITS_RE = /(?<![\w.])\d{16,}(?![\w])/g;
const TOKEN_RE = /(?<![\w/+=-])[A-Za-z0-9_+/=-]{24,}(?![\w/+=-])/g;
const HEX_RE = /(?<![\w-])(?=[0-9a-f-]*[a-f])(?=[0-9a-f-]*\d)[0-9a-f]{8}(?:-?[0-9a-f]{4,}){2,}(?![\w-])|(?<![\w-])(?=[0-9a-f]*[a-f])(?=[0-9a-f]*\d)[0-9a-f]{16,}(?![\w-])/gi;
// Space and tab only, never a newline: a match must not run on into digits on the next line.
const PHONE_RE = /(?<![\w.#/-])\+?\(?\d[\d \t().-]{7,}\d(?![\w-])/g;
const DATE_LIKE_RE = /^\(?\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|^\(?\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}(?!\d)/;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function cleanHost(host: string): string {
  return host.toLowerCase().replace(/^www\./, '').replace(/[.,;:!?)]+$/, '').replace(/:\d+$/, '');
}

const HOSTNAME_RE = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/;
const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;

/**
 * The marker for a URL. Only a real hostname is kept. An auto-linked phone number or any other
 * "host" made of digits must not survive inside the marker.
 */
function urlMarker(rawHost: string): string {
  const host = cleanHost(rawHost);
  if (HOSTNAME_RE.test(host) && host.length <= 100) return `[URL:${host}]`;
  if (IPV4_RE.test(host)) return '[URL:ip-address]';
  if (host.replace(/\D/g, '').length >= 7) return '[PHONE]';
  return '[URL:unknown]';
}

export function hashContactId(secret: string, id: string): string {
  return createHmac('sha256', secret).update(id).digest('hex');
}

/** Words that must never be treated as a name even if they appear in a contact's display name. */
const NOT_NAMES = new Set([
  'the', 'and', 'for', 'you', 'your', 'our', 'from', 'with', 'team', 'support', 'store', 'shop', 'admin', 'info',
  'sales', 'help', 'customer', 'service', 'owner', 'manager', 'company', 'inc', 'llc', 'ltd', 'gmbh', 'app', 'apps',
  'size', 'chart', 'kiwi', 'evey', 'events', 'tickets', 'order', 'orders', 'online', 'official', 'user', 'guest',
  'hello', 'thanks', 'thank', 'will', 'may', 'can', 'not', 'yes', 'test', 'new', 'page', 'art', 'grace', 'hope',
]);

export interface NamePatterns {
  full: RegExp[];
  parts: RegExp[];
}

/** Builds matchers for the display names of a conversation's contacts. */
export function buildNamePatterns(names: Array<string | null | undefined>): NamePatterns {
  const full: RegExp[] = [];
  const parts: RegExp[] = [];
  const seen = new Set<string>();
  for (const raw of names) {
    const name = (raw ?? '').replace(/\s+/g, ' ').trim();
    if (name.length < 3 || name.includes('@') || /\d{3,}/.test(name)) continue;
    const words = name.split(' ').filter((w) => /^[\p{L}][\p{L}'.-]*$/u.test(w));
    if (words.length >= 2 && !seen.has(`f:${name.toLowerCase()}`)) {
      seen.add(`f:${name.toLowerCase()}`);
      full.push(new RegExp(`(?<![\\p{L}\\p{N}])${words.map(escapeRegExp).join('[\\s,]+')}(?![\\p{L}\\p{N}])`, 'giu'));
    }
    for (const word of words) {
      const bare = word.replace(/[.'-]+$/, '');
      const key = bare.toLowerCase();
      if (bare.length < 3 || NOT_NAMES.has(key) || seen.has(key)) continue;
      seen.add(key);
      // Case-sensitive on the capitalised form, so "Mark" is redacted but "mark as paid" is not.
      const cap = bare[0]!.toUpperCase() + bare.slice(1).toLowerCase();
      const forms = [...new Set([bare, cap, bare.toUpperCase()])].map(escapeRegExp).join('|');
      parts.push(new RegExp(`(?<![\\p{L}\\p{N}])(?:${forms})(?![\\p{L}\\p{N}])`, 'gu'));
    }
  }
  return { full, parts };
}

/**
 * Replaces PII with markers. Order matters: URLs, then emails, then bare domains, then tokens,
 * then phone numbers.
 */
export function redact(text: string, names?: NamePatterns): string {
  // Re-check markers written by an earlier version, so a reclean can tighten them.
  let out = text.replace(/\[URL:([^\]\s]*)\]/g, (_m, host: string) => (host === 'ip-address' || host === 'unknown' ? `[URL:${host}]` : urlMarker(host)));
  // URLs first, so an address inside a URL (userinfo, query string) goes away with the URL.
  out = out.replace(URL_RE, (m: string, host: string) => {
    const trailing = /[.,;:!?)]+$/.exec(m)?.[0] ?? '';
    return `${urlMarker(host)}${trailing}`;
  });
  out = out.replace(EMAIL_RE, '[EMAIL]');
  out = out.replace(BARE_DOMAIN_RE, (_m, host: string) => urlMarker(host));
  out = protect(out, (chunk) => {
    let t = chunk;
    t = t.replace(HEX_RE, '[TOKEN]');
    t = t.replace(TOKEN_RE, (m) => (/\d/.test(m) && /[A-Za-z]/.test(m) ? '[TOKEN]' : m));
    t = t.replace(LONG_DIGITS_RE, '[TOKEN]');
    t = t.replace(PHONE_RE, (m) => {
      const digits = m.replace(/\D/g, '').length;
      if (digits < 9 || DATE_LIKE_RE.test(m)) return m;
      // Too long for a phone number: still a long identifier, so it is masked rather than kept.
      return digits > 15 ? '[TOKEN]' : '[PHONE]';
    });
    if (names) {
      for (const re of names.full) t = t.replace(re, '[NAME]');
      for (const re of names.parts) t = t.replace(re, '[NAME]');
    }
    return t;
  });
  return out.replace(/\[NAME\](?:[\s,]+\[NAME\])+/g, '[NAME]');
}

/** Applies `fn` to the text between existing markers so a marker is never redacted twice. */
function protect(text: string, fn: (chunk: string) => string): string {
  let out = '';
  let last = 0;
  for (const match of text.matchAll(MARKER_RE)) {
    out += fn(text.slice(last, match.index)) + match[0];
    last = match.index + match[0].length;
  }
  return out + fn(text.slice(last));
}

/** Patterns used by the acceptance scan: any hit in stored text is a redaction failure. */
export const PII_SCAN = {
  email: /[A-Z0-9._%+-]+@[A-Z0-9-]+(?:\.[A-Z0-9-]+)*\.[A-Z]{2,}/i,
  phone: /(?<![\w.#/-])\+?\(?\d[\d \t().-]{7,}\d(?![\w-])/,
};

export function hasUnredactedPii(text: string): 'email' | 'phone' | null {
  if (PII_SCAN.email.test(text)) return 'email';
  for (const m of text.matchAll(new RegExp(PII_SCAN.phone, 'g'))) {
    const digits = m[0].replace(/\D/g, '').length;
    if (digits >= 9 && !DATE_LIKE_RE.test(m[0])) return 'phone';
  }
  return null;
}
