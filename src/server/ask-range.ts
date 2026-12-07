// How far back a question looks. The default is 90 days; the page can send another number, and a
// phrase in the question itself ("in the last 180 days", "past 6 months") wins over both.

export const ASK_DEFAULT_DAYS = 90;
export const ASK_MIN_DAYS = 7;
export const ASK_MAX_DAYS = 730;

const UNIT_DAYS: Record<string, number> = { day: 1, week: 7, month: 30, quarter: 91, year: 365 };
const WORDS: Record<string, number> = { a: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, twelve: 12 };
const RANGE_RE = /\b(?:(?:in|over|during|for|from|within)\s+)?(?:the\s+)?(?:last|past|previous)\s+(?:(\d{1,4}|a|one|two|three|four|five|six|seven|eight|nine|ten|twelve)\s+)?(day|week|month|quarter|year)s?\b[,:]?/i;

export function clampDays(days: number): number {
  return Math.min(ASK_MAX_DAYS, Math.max(ASK_MIN_DAYS, Math.round(days)));
}

export interface AskRange {
  /** Days to look back, already clamped. */
  days: number;
  /** The question without the time phrase, for matching by meaning. */
  topic: string;
  /** True when the question named the range itself. */
  fromQuestion: boolean;
}

export function askRange(question: string, requested: unknown): AskRange {
  const asked = Number(requested);
  const fallback = Number.isFinite(asked) && asked > 0 ? clampDays(asked) : ASK_DEFAULT_DAYS;
  const m = RANGE_RE.exec(question);
  if (!m) return { days: fallback, topic: question.trim(), fromQuestion: false };
  const count = m[1] === undefined ? 1 : /^\d+$/.test(m[1]) ? Number(m[1]) : (WORDS[m[1].toLowerCase()] ?? 1);
  const days = clampDays(count * UNIT_DAYS[m[2]!.toLowerCase()]!);
  const topic = (question.slice(0, m.index) + ' ' + question.slice(m.index + m[0].length)).replace(/\s+/g, ' ').trim();
  // "last 90 days" alone names no subject: match on the whole question then.
  return { days, topic: topic.length >= 3 ? topic : question.trim(), fromQuestion: true };
}

/**
 * Similarity a request needs to count as a match for a question. It follows the closest matches
 * rather than a fixed number, because a full sentence sits further from any one request than a
 * short phrase does. The anchor is the middle of the ten closest, not the single closest: a few
 * requests that nearly repeat the question (a one-word message for a one-word question) would
 * otherwise lift the cut-off above every other match.
 */
export function askFloor(scores: number[], margin = 0.12, min = 0.25, anchorSize = 10): number {
  const top = [...scores].sort((a, b) => b - a).slice(0, anchorSize);
  if (top.length === 0) return min;
  const mid = Math.floor(top.length / 2);
  const anchor = top.length % 2 ? top[mid]! : (top[mid - 1]! + top[mid]!) / 2;
  return Math.max(min, anchor - margin);
}
