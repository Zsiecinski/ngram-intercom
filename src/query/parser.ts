// Query language for the chart view.
//   charged twice + double charge, refund      two series; "+" merges phrases into one series (OR)
//   multi ticket & recurring                   AND: a conversation counts only if it matches both sides,
//                                              in the same message or in different messages
//   #billing                                   a saved term group
//   refund*                                    prefix match
//   NEAR(refund charge, 8)                     passed through to FTS5 (sanitised)
//   refund / cancel                            ratio of two series
//   size chart:kiwi                            restrict a series to one app

export class QueryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'QueryError';
  }
}

export interface TermExpr {
  /**
   * Every entry is a safe FTS5 MATCH expression, and a conversation counts only when each one matches
   * at least one of its messages. One entry for a plain series; one per side of "&".
   */
  all: string[];
  /** Safe FTS5 MATCH expression for any side, used to find and highlight snippets. */
  fts: string;
  /** App restriction for this expression, or null. */
  app: string | null;
  /** Human readable pieces, after group expansion. */
  terms: string[];
}

export type Series =
  | { kind: 'terms'; label: string; expr: TermExpr }
  | { kind: 'ratio'; label: string; num: TermExpr; den: TermExpr };

export interface ParsedQuery {
  series: Series[];
  /** Canonical form, used as a cache key. */
  normalized: string;
}

export interface ParseContext {
  apps: ReadonlySet<string>;
  groups: ReadonlyMap<string, string[]>;
}

export const MAX_SERIES = 12;
const MAX_TERMS = 40;
const TOKEN_RE = /[\p{L}\p{N}]+/gu;

/** Splits on a separator at the top level only: never inside quotes or parentheses. */
export function splitTopLevel(input: string, isSeparator: (input: string, index: number) => number): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote = false;
  let start = 0;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (ch === '"') quote = !quote;
    else if (!quote && ch === '(') depth += 1;
    else if (!quote && ch === ')') {
      depth -= 1;
      if (depth < 0) throw new QueryError('Unbalanced parentheses: found ")" without a matching "(".');
    } else if (!quote && depth === 0) {
      const len = isSeparator(input, i);
      if (len > 0) {
        parts.push(input.slice(start, i));
        start = i + len;
        i += len - 1;
      }
    }
  }
  if (quote) throw new QueryError('Unbalanced quotes: a double quote is never closed.');
  if (depth !== 0) throw new QueryError('Unbalanced parentheses: a "(" is never closed.');
  parts.push(input.slice(start));
  return parts;
}

const char = (c: string) => (input: string, i: number) => (input[i] === c ? 1 : 0);
/** A ratio slash must have a space on both sides, so "and/or" stays a phrase. */
const ratioSlash = (input: string, i: number) => (input[i] === '/' && /\s/.test(input[i - 1] ?? '') && /\s/.test(input[i + 1] ?? '') ? 1 : 0);
/** "&" between two letters or digits, as in Q&A or R&D, stays part of a phrase. Anywhere else it is AND. */
const WORD_CHAR = /[\p{L}\p{N}]/u;
const ampersand = (input: string, i: number) => (input[i] === '&' && !(WORD_CHAR.test(input[i - 1] ?? '') && WORD_CHAR.test(input[i + 1] ?? '')) ? 1 : 0);
export const MAX_AND_SIDES = 4;

function tokens(text: string): string[] {
  return text.match(TOKEN_RE) ?? [];
}

/** Builds one quoted FTS5 phrase from free text. Only letters and digits survive. */
function phrase(text: string, what: string): { fts: string; shown: string } {
  let body = text.trim();
  let prefix = false;
  if (body.endsWith('*')) {
    prefix = true;
    body = body.slice(0, -1).trim();
  }
  if (body.startsWith('"') && body.endsWith('"') && body.length >= 2) body = body.slice(1, -1);
  if (body.includes('"')) throw new QueryError(`Stray double quote in ${what}. Put quotes around a whole phrase, like "charged twice".`);
  const toks = tokens(body);
  if (toks.length === 0) throw new QueryError(`Empty term in ${what}. Each term needs at least one letter or digit.`);
  if (toks.length > 12) throw new QueryError(`A phrase can have at most 12 words (${what}).`);
  const joined = toks.join(' ').toLowerCase();
  return { fts: `"${joined}"${prefix ? ' *' : ''}`, shown: `${joined}${prefix ? '*' : ''}` };
}

function near(text: string): { fts: string; shown: string } {
  const m = /^NEAR\s*\(([\s\S]*)\)$/i.exec(text.trim());
  if (!m) throw new QueryError('NEAR must look like NEAR(word another, 10).');
  const inner = m[1]!;
  const comma = inner.lastIndexOf(',');
  let distance = 10;
  let body = inner;
  if (comma !== -1) {
    const d = inner.slice(comma + 1).trim();
    if (!/^\d{1,3}$/.test(d)) throw new QueryError('The distance in NEAR(…, N) must be a number, for example NEAR(refund charge, 8).');
    distance = Number(d);
    body = inner.slice(0, comma);
  }
  const items = body.match(/"[^"]*"|[^\s"]+/g) ?? [];
  const phrases = items.map((item) => phrase(item, 'NEAR(…)'));
  if (phrases.length < 2) throw new QueryError('NEAR needs at least two terms, for example NEAR(refund charge, 8).');
  return { fts: `NEAR(${phrases.map((p) => p.fts).join(' ')}, ${distance})`, shown: `NEAR(${phrases.map((p) => p.shown).join(' ')}, ${distance})` };
}

function termExpr(input: string, ctx: ParseContext, where: string): TermExpr {
  let text = input.trim();
  if (!text) throw new QueryError(`Empty series ${where}. Remove the extra comma or type a term.`);
  let app: string | null = null;
  // An app restriction is a trailing ":appkey" outside quotes and parentheses.
  const suffix = /:([A-Za-z0-9_-]+)\s*$/.exec(text);
  if (suffix && !/["()]/.test(text.slice(suffix.index))) {
    const before = text.slice(0, suffix.index);
    const balanced = (before.split('"').length - 1) % 2 === 0;
    if (balanced) {
      const key = suffix[1]!.toLowerCase();
      if (!ctx.apps.has(key)) {
        throw new QueryError(`Unknown app "${suffix[1]}" after the colon. Known apps: ${[...ctx.apps].sort().join(', ')}. To search for text with a colon, put it in quotes.`);
      }
      app = key;
      text = before.trim();
    }
  }
  const sides = splitTopLevel(text, ampersand);
  if (sides.length > MAX_AND_SIDES) throw new QueryError(`An AND can join at most ${MAX_AND_SIDES} parts with "&" (${where}).`);
  const parts = sides.map((side) => {
    if (!side.trim()) throw new QueryError(`Empty term next to a "&" ${where}. Put a word or phrase on both sides, like refund & cancel.`);
    return orExpr(side, ctx, where);
  });
  if (parts.reduce((a, b) => a + b.count, 0) > MAX_TERMS) throw new QueryError(`Too many terms in one series (max ${MAX_TERMS}).`);
  const all = [...new Set(parts.map((x) => x.fts))];
  const terms = parts.flatMap((x, k) => (k === 0 ? x.terms : ['&', ...x.terms]));
  const fts = all.length === 1 ? all[0]! : all.map((x) => `(${x})`).join(' OR ');
  return { all, fts, app, terms };
}

/** One side of "&": phrases, NEAR(...) and groups joined with "+" (OR). */
function orExpr(text: string, ctx: ParseContext, where: string): { fts: string; terms: string[]; count: number } {
  const pieces = splitTopLevel(text, char('+'));
  const fts: string[] = [];
  const terms: string[] = [];
  for (const raw of pieces) {
    const piece = raw.trim();
    if (!piece) throw new QueryError(`Empty term next to a "+" ${where}.`);
    if (piece.startsWith('#')) {
      const name = piece.slice(1).trim().toLowerCase();
      const group = ctx.groups.get(name);
      if (!group) {
        const known = [...ctx.groups.keys()].sort();
        throw new QueryError(`Unknown term group "#${name}". ${known.length ? `Saved groups: ${known.map((k) => `#${k}`).join(', ')}.` : 'No term groups are saved yet.'}`);
      }
      if (group.length === 0) throw new QueryError(`Term group "#${name}" is empty.`);
      for (const member of group) {
        const p = /^NEAR\s*\(/i.test(member) ? near(member) : phrase(member, `group #${name}`);
        fts.push(p.fts);
        terms.push(p.shown);
      }
    } else if (/^NEAR\s*\(/i.test(piece)) {
      const p = near(piece);
      fts.push(p.fts);
      terms.push(p.shown);
    } else {
      if (/[()]/.test(piece.replace(/"[^"]*"/g, ''))) throw new QueryError(`Parentheses are only allowed in NEAR(…) (${where}).`);
      const p = phrase(piece, where);
      fts.push(p.fts);
      terms.push(p.shown);
    }
  }
  return { fts: [...new Set(fts)].join(' OR '), terms: [...new Set(terms)], count: fts.length };
}

function exprKey(e: TermExpr): string {
  return `${[...e.all].sort().join(' & ')}${e.app ? `:${e.app}` : ''}`;
}

export function parseQuery(input: string, ctx: ParseContext): ParsedQuery {
  const text = (input ?? '').trim();
  if (!text) throw new QueryError('Type a word or phrase. Separate several series with commas.');
  if (text.length > 2000) throw new QueryError('The query is too long (max 2000 characters).');
  const parts = splitTopLevel(text, char(','));
  if (parts.length > MAX_SERIES) throw new QueryError(`Too many series (max ${MAX_SERIES}).`);
  const series: Series[] = parts.map((raw, i) => {
    const where = `in series ${i + 1}`;
    const label = raw.trim().replace(/\s+/g, ' ');
    const sides = splitTopLevel(raw, ratioSlash);
    if (sides.length > 2) throw new QueryError(`A ratio can have only one "/" (${where}).`);
    if (sides.length === 2) {
      return { kind: 'ratio', label, num: termExpr(sides[0]!, ctx, where), den: termExpr(sides[1]!, ctx, where) };
    }
    return { kind: 'terms', label, expr: termExpr(raw, ctx, where) };
  });
  const normalized = series.map((s) => (s.kind === 'ratio' ? `${exprKey(s.num)} / ${exprKey(s.den)}` : exprKey(s.expr))).join(' , ');
  return { series, normalized };
}

/** A single gram from the feed, as a one-series query string. */
export function gramToQuery(gram: string): string {
  return `"${gram.replace(/"/g, '')}"`;
}
