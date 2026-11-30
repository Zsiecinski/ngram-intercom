import { createHash } from 'node:crypto';
import { htmlToText } from './html.js';

const HTML_TAG_RE = /<\/?(?:p|br|div|a|b|i|u|em|strong|img|span|h[1-6]|ul|ol|li|table|tr|td|blockquote|pre|code)\b[^>]*>/i;

/** Bodies are requested with display_as=plaintext. The converter only runs if tags are still there. */
export function bodyToText(body: string | null | undefined): string {
  if (!body) return '';
  const text = HTML_TAG_RE.test(body) ? htmlToText(body) : htmlToText(body.replace(/</g, '&lt;'));
  return text;
}

// ---- quoted replies and signatures ----------------------------------------

const QUOTE_HEADERS: RegExp[] = [
  /^on\b.{4,200}\bwrote:?$/i,
  /^le\b.{4,200}\ba [ée]crit\s*:?$/i,
  /^am\b.{4,200}\bschrieb\b.{0,120}:?$/i,
  /^el\b.{4,200}\bescribi[óo]\s*:?$/i,
  /^op\b.{4,200}\bschreef\b.{0,120}:?$/i,
  /^il\b.{4,200}\bha scritto\s*:?$/i,
  /^em\b.{4,200}\bescreveu\s*:?$/i,
  /^-{2,}\s*(?:original message|forwarded message|ursprüngliche nachricht|mensaje original)\s*-{2,}$/i,
  /^_{10,}$/,
  /^(?:from|von|de|van)\s*:\s.+/i,
];

const SIGNATURE_STARTS: RegExp[] = [
  /^--\s?$/,
  /^sent from (?:my |the )?(?:iphone|ipad|android|galaxy|samsung|mobile|phone|outlook|mail|huawei|pixel)/i,
  /^sent (?:via|with|using) /i,
  /^get outlook for /i,
  /^envoy[ée] (?:de|depuis) mon /i,
  /^enviado desde mi /i,
  /^von meinem .{2,20} gesendet/i,
  /^verzonden vanaf mijn /i,
];

const SIGN_OFF_RE =
  /^(?:(?:kind|best|warm|warmest|many)\s+)?(?:regards|wishes)\b|^(?:thanks|thank you|thx|cheers|sincerely|yours (?:truly|sincerely|faithfully)|best|respectfully|cordially|take care|mit freundlichen gr[üu][ßs]en|cordialement|saludos|met vriendelijke groet(?:en)?|groet(?:en|jes)?|bien [àa] vous)\b/i;

function isFromHeaderBlock(lines: string[], index: number): boolean {
  // "From: x" only counts as a quote header when a Sent/Date/To/Subject line follows closely.
  for (let j = index + 1; j < Math.min(lines.length, index + 5); j++) {
    if (/^(?:sent|date|to|subject|cc|gesendet|an|betreff|envoy[ée]|objet|enviado|para|asunto|verzonden|aan|onderwerp)\s*:/i.test(lines[j]!.trim())) return true;
  }
  return false;
}

const SENT_HEADER_RE = /^\W*(?:sent|date|gesendet|datum|verzonden|enviado|envoy[ée]|inviato)\W*:\s*\S/i;
const TO_SUBJECT_RE = /^\W*(?:to|subject|cc|an|betreff|aan|onderwerp|para|asunto|objet|oggetto)\W*:/i;

const FORM_META_RE = /^\W*(?:remote ip|ip address|ip|user agent|browser|referr?er|page url|url|submitted (?:on|from|at)|form (?:name|id)|date|time|powered by)\W*:\s*\S/i;
const FORM_META_STRONG_RE = /^\W*(?:remote ip|ip address|user agent)\W*:/i;

/**
 * Removes the footer a website contact form adds to the mail it sends ("Date: ...", "Remote IP:
 * ...", "User Agent: ..."). Only when the block is clearly a form footer: at least two such lines,
 * one of them an IP or user agent line.
 */
export function stripFormMetadata(text: string): string {
  const lines = text.split('\n');
  const meta = lines.map((l) => FORM_META_RE.test(l.trim()));
  if (meta.filter(Boolean).length < 2 || !lines.some((l) => FORM_META_STRONG_RE.test(l.trim()))) return text;
  return lines.filter((_, i) => !meta[i]).join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** Removes quoted earlier messages: everything from the first quote header, and any ">" lines. */
export function stripQuotedReplies(text: string): string {
  const lines = text.split('\n');
  let cut = lines.length;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (!line) continue;
    // "On <date> <person>" can wrap: join with the next line before testing.
    const joined = /^on\b/i.test(line) && !/wrote:?$/i.test(line) && lines[i + 1] ? `${line} ${lines[i + 1]!.trim()}` : line;
    // A mail header block that lost its "From:" line (or has it in another form): "Sent: ..."
    // or "Date: ..." directly followed by "To:" or "Subject:". Seen on real data as a topic
    // made of month names.
    if (SENT_HEADER_RE.test(line) && lines.slice(i + 1, i + 4).some((l) => TO_SUBJECT_RE.test(l.trim()))) {
      cut = i > 0 && /^\W*(?:from|von|de|van)\b/i.test(lines[i - 1]!.trim()) ? i - 1 : i;
      break;
    }
    const idx = QUOTE_HEADERS.findIndex((re) => re.test(line) || re.test(joined));
    if (idx === -1) continue;
    const isFrom = idx === QUOTE_HEADERS.length - 1;
    const isRule = idx === QUOTE_HEADERS.length - 2;
    if (isFrom && !isFromHeaderBlock(lines, i)) continue;
    if (isRule && !(lines[i + 1] && /^(?:from|von|de|van)\s*:/i.test(lines[i + 1]!.trim()))) continue;
    cut = i;
    break;
  }
  return lines
    .slice(0, cut)
    .filter((l) => !l.trim().startsWith('>'))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Removes signature blocks: everything from a "-- " or "Sent from my ..." line, and the short
 * name/company/phone lines that follow a sign-off near the end. The sign-off line itself stays.
 */
export function stripSignature(text: string): string {
  let lines = text.split('\n');
  const start = lines.findIndex((l) => SIGNATURE_STARTS.some((re) => re.test(l.trim())));
  if (start !== -1) lines = lines.slice(0, start);
  while (lines.length && !lines[lines.length - 1]!.trim()) lines.pop();
  for (let i = lines.length - 1; i >= Math.max(1, lines.length - 8); i--) {
    const line = lines[i]!.trim();
    if (!line || line.split(/\s+/).length > 5 || !SIGN_OFF_RE.test(line)) continue;
    const tail = lines.slice(i + 1).filter((l) => l.trim());
    if (tail.length <= 6 && tail.every((l) => l.trim().length <= 60 && l.trim().split(/\s+/).length <= 8)) {
      lines = lines.slice(0, i + 1);
    }
    break;
  }
  return lines.join('\n').trim();
}

// ---- auto responders -------------------------------------------------------

const AUTO_SUBJECT_RE =
  /^\s*(?:automatic reply|auto(?:matic)?[- ]?(?:response|reply)|autoreply|out of (?:the )?office|abwesenheit|abwesenheitsnotiz|r[ée]ponse automatique|respuesta autom[áa]tica|automatisch antwoord|undeliverable|delivery status notification|mail delivery)/i;

const AUTO_BODY_RES: RegExp[] = [
  /\bout of (?:the )?office\b/i,
  /\b(?:automatic|automated|auto)[- ]?(?:reply|response|responder|message)\b/i,
  /\bthis is an automated\b/i,
  /\b(?:do not|don't|please do not) reply to this (?:e-?mail|message)\b/i,
  /\bi(?: am|'m| will be) (?:currently )?(?:away|out|on (?:vacation|holiday|leave|annual leave|maternity leave|paternity leave))\b/i,
  /\b(?:limited|no) access to (?:my )?e-?mails?\b/i,
  /\bwe(?: have|'ve)? received your (?:message|e-?mail|request|inquiry|enquiry|ticket)\b/i,
  /\bthank(?:s| you) for (?:contacting|reaching out to|getting in touch with|your (?:e-?mail|message|inquiry|enquiry))\b[\s\S]{0,200}\b(?:get back to you|respond|reply|be in touch|within \d+)/i,
  /\byour (?:ticket|request|case) (?:number|id|#)\b/i,
];

/** True for email auto-responders. Only applied to email-channel messages. */
export function isAutoReply(text: string, subject?: string | null): boolean {
  if (subject && AUTO_SUBJECT_RE.test(subject.replace(/<[^>]+>/g, ''))) return true;
  if (text.length > 2500) return false;
  return AUTO_BODY_RES.some((re) => re.test(text));
}

// ---- boilerplate and duplicates -------------------------------------------

export function normalizeLine(line: string): string {
  return line.toLowerCase().replace(/\s+/g, ' ').replace(/\d/g, '0').trim();
}

export function lineHash(line: string): string {
  return createHash('sha256').update(normalizeLine(line)).digest('hex').slice(0, 24);
}

export const BOILERPLATE_MIN_LEN = 20;

/** Lines eligible for boilerplate detection: longer than 20 characters after normalisation. */
export function boilerplateCandidates(text: string): Array<{ hash: string; line: string }> {
  const out: Array<{ hash: string; line: string }> = [];
  const seen = new Set<string>();
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (normalizeLine(line).length <= BOILERPLATE_MIN_LEN) continue;
    const hash = lineHash(line);
    if (seen.has(hash)) continue;
    seen.add(hash);
    out.push({ hash, line });
  }
  return out;
}

/** Whole messages up to this length can be button echoes ("Proceed", "This was helpful"). */
export const ECHO_MAX_LEN = 60;

/** Key under which a whole short message is flagged as a button echo. */
export function echoKey(text: string): string | null {
  const norm = normalizeLine(text.replace(/\n+/g, ' '));
  return norm.length > 0 && norm.length <= ECHO_MAX_LEN ? `m:${lineHash(norm)}` : null;
}

export function removeBoilerplate(text: string, boilerplate: ReadonlySet<string>): string {
  if (boilerplate.size === 0) return text;
  // A whole message that is a known content-free button echo goes away entirely.
  const echo = echoKey(text);
  if (echo && boilerplate.has(echo)) return '';
  return text
    .split('\n')
    .filter((raw) => {
      const line = raw.trim();
      return normalizeLine(line).length <= BOILERPLATE_MIN_LEN || !boilerplate.has(lineHash(line));
    })
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function textHash(text: string): string {
  return createHash('sha256').update(text.toLowerCase().replace(/\s+/g, ' ').trim()).digest('hex').slice(0, 32);
}
