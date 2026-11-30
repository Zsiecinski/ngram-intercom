import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MARKER_RE } from './redact.js';

export interface WordLists {
  stopwords: ReadonlySet<string>;
  politeness: ReadonlySet<string>;
  filler: ReadonlySet<string>;
  greetings: ReadonlySet<string>;
  signoffs: ReadonlySet<string>;
}

function readList(dir: string, file: string): Set<string> {
  const path = join(dir, file);
  if (!existsSync(path)) return new Set();
  const out = new Set<string>();
  for (const raw of readFileSync(path, 'utf8').split('\n')) {
    const line = raw.replace(/#.*$/, '').trim().toLowerCase();
    if (line) for (const token of tokenize(line)) out.add(token);
  }
  return out;
}

/** Word lists for one language, or a function that returns them per language. */
export type ListsFor = (lang: string) => WordLists;
export type AnyLists = WordLists | ListsFor;

export function resolveLists(lists: AnyLists, lang: string): WordLists {
  return typeof lists === 'function' ? lists(lang) : lists;
}

/**
 * Per-language lists: the shared lists plus `stopwords.<lang>.txt` when that file exists.
 * Results are cached, so this is cheap to call for every conversation.
 */
export function wordListsByLanguage(dir = 'config'): ListsFor {
  const base = loadWordLists(dir);
  const cache = new Map<string, WordLists>();
  return (lang: string) => {
    let lists = cache.get(lang);
    if (!lists) {
      const extra = /^[a-z]{2,3}$/.test(lang) ? readList(dir, `stopwords.${lang}.txt`) : new Set<string>();
      lists = extra.size ? { ...base, stopwords: new Set([...base.stopwords, ...extra]) } : base;
      cache.set(lang, lists);
    }
    return lists;
  };
}

/** Loads the editable lists in config/. One entry per line, "#" starts a comment. */
export function loadWordLists(dir = 'config'): WordLists {
  return {
    stopwords: readList(dir, 'stopwords.txt'),
    politeness: readList(dir, 'politeness.txt'),
    filler: readList(dir, 'filler.txt'),
    greetings: readList(dir, 'greetings.txt'),
    signoffs: readList(dir, 'signoffs.txt'),
  };
}

const BREAK = 'zzbreakzz';
const COMBINING_RE = /\p{M}+/gu;
const SPLIT_RE = /[^\p{L}\p{N}]+/u;

/**
 * Mirrors FTS5 `unicode61 remove_diacritics`: lower-case, strip diacritics, split on anything
 * that is not a letter or digit. Redaction markers become a break token.
 */
export function tokenize(text: string): string[] {
  return text
    .replace(MARKER_RE, ` ${BREAK} `)
    .normalize('NFD')
    .replace(COMBINING_RE, '')
    .toLowerCase()
    .split(SPLIT_RE)
    .filter(Boolean);
}

function lineTokens(line: string): string[] {
  return tokenize(line).filter((t) => t !== BREAK);
}

/** A greeting line: only greeting words, or a greeting word followed by at most two other words. */
export function isGreetingLine(line: string, lists: WordLists): boolean {
  const tokens = lineTokens(line);
  if (tokens.length === 0) return /\[NAME\]/.test(line) || line.trim() === '';
  if (tokens.length > 6) return false;
  if (tokens.every((t) => lists.greetings.has(t))) return true;
  return lists.greetings.has(tokens[0]!) && tokens.length <= 4 && tokens.filter((t) => !lists.greetings.has(t)).length <= 2;
}

/** A sign-off line: only sign-off words, or a short line that starts with one. Also bare name lines. */
export function isSignoffLine(line: string, lists: WordLists): boolean {
  const tokens = lineTokens(line);
  if (tokens.length === 0) return true; // empty, or only a redaction marker such as [NAME]
  if (tokens.length > 8) return false;
  if (tokens.every((t) => lists.signoffs.has(t))) return true;
  return lists.signoffs.has(tokens[0]!) && tokens.length <= 4 && tokens.filter((t) => !lists.signoffs.has(t)).length <= 1;
}

/** Drops greeting lines from the start and sign-off lines from the end of one message. */
export function stripGreetingsAndSignoffs(text: string, lists: WordLists): string {
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  let start = 0;
  let end = lines.length;
  while (start < end && isGreetingLine(lines[start]!, lists)) start++;
  // A greeting can also lead the first content line: "Hi team, the widget is broken".
  while (end > start && isSignoffLine(lines[end - 1]!, lists)) end--;
  const kept = lines.slice(start, end);
  if (kept.length > 0) kept[0] = stripLeadingGreeting(kept[0]!, lists);
  return kept.join('\n');
}

function stripLeadingGreeting(line: string, lists: WordLists): string {
  const m = /^([^,!:\n]{1,40})[,!:]\s+(.+)$/.exec(line);
  if (m && isGreetingLine(m[1]!, lists)) return m[2]!;
  return line;
}

const NUMERIC_RE = /^\d+$/;

/**
 * 1 to 3 grams for one conversation, each counted once. Works on cleaned, redacted text with
 * greetings and sign-offs removed. Drops grams made only of stopwords, grams touching a redaction
 * marker, single characters, and grams made only of numbers.
 */
export function conversationGrams(messages: string[], lists: WordLists, maxN = 3): Map<string, number> {
  const grams = new Map<string, number>();
  for (const message of messages) {
    const tokens = tokenize(stripGreetingsAndSignoffs(message, lists));
    for (let i = 0; i < tokens.length; i++) {
      for (let n = 1; n <= maxN && i + n <= tokens.length; n++) {
        const slice = tokens.slice(i, i + n);
        if (slice.includes(BREAK)) break;
        if (slice.every((t) => lists.stopwords.has(t))) continue;
        if (slice.every((t) => NUMERIC_RE.test(t))) continue;
        if (n === 1 && slice[0]!.length < 2) continue;
        if (slice.some((t) => t.length > 40)) continue;
        // Number-heavy grams are ids, amounts or pieces of a phone number, not topics.
        if (slice.reduce((digits, t) => digits + (NUMERIC_RE.test(t) ? t.length : 0), 0) >= 7) continue;
        const gram = slice.join(' ');
        if (!grams.has(gram)) grams.set(gram, n);
      }
    }
  }
  return grams;
}

/** Content rule used by the movers engine: at least one token outside all three lists. */
export function hasContentToken(gram: string, lists: WordLists): boolean {
  return gram.split(' ').some((t) => !lists.stopwords.has(t) && !lists.politeness.has(t) && !lists.filler.has(t));
}
