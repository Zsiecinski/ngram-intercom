// INSIGHT_MODE=redacted_text: Claude reads redacted excerpts of the requests behind one insight,
// together with the text of the closest help articles, and writes what merchants are asking, the
// likely cause, and whether an article really answers it. Sent per insight: the counts already on
// the card, up to 30 excerpts of at most 600 characters (redacted at ingest), and public help
// article text. Never shop identifiers, contact hashes or unredacted text.
import { createHash } from 'node:crypto';
import Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import { z } from 'zod';
import type { Db } from '../db/schema.js';
import type { Logger } from '../logger.js';
import { ACTIONS, type ActionKey, type InsightData } from './build.js';

export const MAX_EXCERPTS = 30;
export const MAX_EXCERPT_CHARS = 600;
export const MAX_ARTICLE_CHARS = 3500;
export const MAX_RESOLUTIONS = 6;
/** Part of every cache key. Raise it whenever a prompt or an output check changes. */
export const PROMPT_VERSION = 3;

export const VERDICTS = ['answers', 'partly', 'does_not_answer', 'no_article'] as const;
export type Verdict = (typeof VERDICTS)[number];

const ACTION_KEYS = Object.keys(ACTIONS) as [ActionKey, ...ActionKey[]];

const Output = z.object({
  asking: z.string(),
  cause: z.string(),
  article_verdict: z.enum(VERDICTS),
  article_index: z.number().int(),
  article_note: z.string(),
  action: z.enum(ACTION_KEYS),
  next_step: z.string(),
  fin_gap: z.string(),
  draft_title: z.string(),
  draft_body: z.string(),
});

export interface Written {
  /** What merchants are asking, in plain words. */
  asking: string;
  /** The likely cause, or empty when the excerpts do not show one. */
  cause: string;
  article: { verdict: Verdict; title: string | null; url: string | null; note: string };
  action: ActionKey;
  nextStep: string;
  /** What Fin's answer lacked, when Fin and agent replies were available. */
  finGap: string;
  /** A draft help article or section, written from the agents' own answers. Needs a human check. */
  draft: { title: string; body: string } | null;
  /** Set once the draft was saved to Intercom as an unpublished article. */
  draftArticle?: { id: string; url: string | null };
  model: string;
  excerpts: number;
  /** Sentences removed because they failed the check. */
  dropped: number;
}

export interface WriteInput {
  app: string;
  title: string;
  tag: string;
  facts: string[];
  excerpts: Array<{ lang: string; outcome: string; text: string }>;
  articles: Array<{ title: string; url: string | null; body: string }>;
  /** For requests a person ended up answering: Fin's last answer and what the agent then said. */
  resolutions: Array<{ fin: string; agent: string }>;
  /** Comments merchants left with a low rating. */
  remarks: string[];
}

const SYSTEM = `You help a small support team for Shopify apps understand one change in their support inbox.

You get: the app, a working title, facts with counts (already computed, treat them as correct), excerpts from merchant requests (redacted: [EMAIL], [PHONE], [URL:host], [NAME], [TOKEN] stand for removed details), and the text of the help articles that look closest.

Write:
- asking: one or two plain sentences saying what these merchants are actually asking or reporting. Be specific about the feature and the situation. Describe only what several excerpts support. Do not use any numbers.
- cause: one sentence on the likely cause if the excerpts point to one (a theme, another app, a setting, a recent change, a language). Otherwise an empty string. Do not guess. Do not use any numbers.
- article_verdict: read the articles. "answers" if one of them would resolve most of these requests as written. "partly" if it covers the subject but misses what these merchants are stuck on. "does_not_answer" if the articles are about something else. "no_article" if no articles were given.
- article_index: the index of the most relevant article, or -1.
- article_note: one sentence. For "answers": what in the article answers it. For "partly" or "does_not_answer": what is missing that an article would need to say. Do not use any numbers.
- action: the single best next move from the allowed list.
- next_step: one concrete sentence the team could act on this week, consistent with the action. Do not use any numbers.
- fin_gap: if resolutions are given, one sentence on what the agents told merchants that Fin did not. Otherwise an empty string. Do not use any numbers.
- draft_title and draft_body: if the agents' answers show a repeatable answer that the help articles lack, write it as a short help article or section a merchant could follow: a title, then at most 220 words in Markdown (short paragraphs, numbered steps where there is an order). Use only what the agents' answers and the existing articles say. Do not invent settings, menu names or steps. If the answers differ case by case, or there are no resolutions, return empty strings.

Rules: never mention a shop, store, person or brand by name. Never quote an excerpt. Never use em dashes. Plain English. No filler: no openers, no emphasis words, nothing that restates the facts. Keep each sentence under 30 words.`;

/**
 * Last pass over anything that leaves for the model. Stored text may keep a shop's address
 * (a store, not a person) and the host of a link; neither is sent. Long digit runs (order,
 * ticket and account numbers) are not sent either.
 */
export function forModel(text: string): string {
  return text
    .replace(/\[URL:[^\]]*\]/g, '[URL]')
    .replace(/\b[a-z0-9][a-z0-9-]*\.myshopify\.com\b/gi, '[SHOP]')
    .replace(/\d{7,}/g, '[NUMBER]');
}

/** The exact text sent for one insight. Exposed so tests and reviews can inspect it. */
export function writePayload(input: WriteInput): string {
  return forModel(rawWritePayload(input));
}

function rawWritePayload(input: WriteInput): string {
  const actions = Object.entries(ACTIONS).map(([key, text]) => `${key}: ${text}`).join('\n');
  const excerpts = input.excerpts.slice(0, MAX_EXCERPTS).map((e, i) => `[${i + 1}] (${e.lang}, ${e.outcome}) ${e.text.replace(/\s+/g, ' ').slice(0, MAX_EXCERPT_CHARS)}`).join('\n');
  const articles = input.articles.length
    ? input.articles.map((a, i) => `--- article ${i}: ${a.title}\n${a.body.slice(0, MAX_ARTICLE_CHARS)}`).join('\n')
    : '(no help articles were found close to these requests)';
  const resolutions = input.resolutions.length
    ? input.resolutions.slice(0, MAX_RESOLUTIONS).map((r, i) => `--- resolution ${i + 1}\nFin said: ${r.fin ? r.fin.replace(/\s+/g, ' ').slice(0, 500) : '(nothing)'}\nAgent said: ${r.agent.replace(/\s+/g, ' ').slice(0, 900)}`).join('\n')
    : '(none available)';
  const remarks = input.remarks.length ? `\n\nComments left with low ratings:\n${input.remarks.slice(0, 5).map((r) => `- ${r.replace(/\s+/g, ' ').slice(0, 300)}`).join('\n')}` : '';
  return `App: ${input.app}\nWorking title: ${input.title}\nKind of change: ${input.tag}\n\nFacts:\n${input.facts.map((f) => `- ${f}`).join('\n')}\n\nAllowed actions:\n${actions}\n\nExcerpts:\n${excerpts}\n\nResolutions (what Fin answered, then what an agent answered):\n${resolutions}${remarks}\n\nHelp articles:\n${articles}`;
}

/** The start of any redaction marker, closed or not. */
const MARKER_START_RE = /\[(?:EMAIL|PHONE|NAME|TOKEN|SHOP|NUMBER|URL)\b/i;
/** Numbers written as words are numbers too. */
const NUMBER_WORD_RE = /\b(?:two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|dozens?|hundreds?|thousands?)\b/i;
/** Single-quoted spans, opening curly quotes, guillemets and backticks: ways to quote a merchant. */
const QUOTED_RE = /[\u2018\u00ab\u00bb`]|(?:^|\s)'[^']{3,}'/;
const MARKER_RE = /\[(?:EMAIL|PHONE|NAME|TOKEN|SHOP|NUMBER|URL(?::[^\]]*)?)\]/;

/**
 * Keeps only sentences that can stand: no digits (the numbers on a card come from the counts,
 * not from the model), no redaction markers, no quotation of excerpts. Returns the text that
 * survives and how many sentences were dropped.
 */
export function checkSentences(text: string, maxSentences = 2): { text: string; dropped: number } {
  const clean = text.replace(/\s*[\u2014\u2013]\s*/g, ', ').replace(/\s+/g, ' ').trim();
  if (!clean) return { text: '', dropped: 0 };
  // A marker is tested on the whole text: splitting into sentences can cut one in half.
  if (MARKER_START_RE.test(clean)) return { text: '', dropped: 1 };
  const sentences = clean.match(/[^.!?]+[.!?]+|[^.!?]+$/g) ?? [];
  const kept: string[] = [];
  let dropped = 0;
  for (const raw of sentences) {
    const s = raw.trim();
    if (!s) continue;
    if (/\d/.test(s) || NUMBER_WORD_RE.test(s) || QUOTED_RE.test(s) || MARKER_RE.test(s) || /["\u201c\u201d]/.test(s) || s.length > 320 || kept.length >= maxSentences) {
      dropped += 1;
      continue;
    }
    kept.push(/[.!?]$/.test(s) ? s : `${s}.`);
  }
  return { text: kept.join(' '), dropped };
}

export type WriteFn = (input: WriteInput, model: string) => Promise<z.infer<typeof Output> | null>;

export const claudeWrite: WriteFn = async (input, model) => {
  const client = new Anthropic(); // reads ANTHROPIC_API_KEY from the environment
  const response = await client.messages.parse({
    model,
    max_tokens: 6000,
    system: SYSTEM,
    messages: [{ role: 'user', content: writePayload(input) }],
    output_config: { format: zodOutputFormat(Output) },
  });
  if (response.stop_reason === 'refusal' || !response.parsed_output) return null;
  return response.parsed_output;
};

/** Turns the model's answer into what is stored: checked sentences, a real article, a listed action. */
export function finish(raw: z.infer<typeof Output>, input: WriteInput, model: string): Written | null {
  const asking = checkSentences(raw.asking, 2);
  if (!asking.text) return null; // nothing usable: the card keeps its template text
  const cause = checkSentences(raw.cause, 1);
  const note = checkSentences(raw.article_note, 1);
  const step = checkSentences(raw.next_step, 1);
  const gap = checkSentences(raw.fin_gap ?? '', 1);
  // A draft is kept only when it is clean: no redaction markers, a real title, some substance.
  const body = (raw.draft_body ?? '').replace(/[\u2014\u2013]/g, ', ').trim().slice(0, 3000);
  const title = (raw.draft_title ?? '').replace(/[\u2014\u2013]/g, ', ').replace(/\s+/g, ' ').trim().slice(0, 120);
  const draft = input.resolutions.length > 0 && title.length >= 8 && body.length >= 120 && !MARKER_START_RE.test(body) && !MARKER_START_RE.test(title) ? { title, body } : null;
  const article = input.articles[raw.article_index];
  const verdict: Verdict = input.articles.length === 0 ? 'no_article' : !article && raw.article_verdict !== 'no_article' ? 'does_not_answer' : raw.article_verdict;
  return {
    asking: asking.text, cause: cause.text,
    article: { verdict, title: article?.title ?? null, url: article?.url ?? null, note: note.text },
    action: raw.action, nextStep: step.text, finGap: gap.text, draft, model, excerpts: Math.min(input.excerpts.length, MAX_EXCERPTS),
    dropped: asking.dropped + cause.dropped + note.dropped + step.dropped,
  };
}

const OUTCOMES: Record<string, string> = { fin_resolved: 'Fin resolved', fin_escalated: 'Fin handed to a person', fin_unresolved: 'Fin, unresolved', human_only: 'person only', no_reply: 'no reply' };

export interface EnrichResult {
  considered: number;
  written: number;
  cached: number;
  failed: number;
  sentencesDropped: number;
  excerptsSent: number;
}

/**
 * Writes text for the shown theme and language insights of one week, strongest first. Results
 * are cached by the exact set of conversations and articles, so re-scoring a week costs nothing.
 */
export async function enrichInsights(db: Db, week: string, opts: { write: WriteFn; model: string; max?: number; logger?: Logger }, now: number): Promise<EnrichResult> {
  const rows = db.prepare("SELECT id, app_key, key, title, data_json FROM insights WHERE week = ? AND status = 'shown' ORDER BY impact DESC").all(week) as Array<{ id: number; app_key: string; key: string; title: string; data_json: string }>;
  const appNames = new Map((db.prepare('SELECT key, name FROM apps').all() as Array<{ key: string; name: string }>).map((a) => [a.key, a.name]));
  const firstText = db.prepare('SELECT text FROM messages WHERE conversation_id = ? AND is_dup = 0 ORDER BY seq LIMIT 1');
  const conv = db.prepare("SELECT COALESCE(language, 'und') AS lang, segment, topic_sim AS sim FROM conversations WHERE id = ?");
  const body = db.prepare('SELECT body FROM articles WHERE url = ?');
  const replies = db.prepare('SELECT author, text FROM replies WHERE conversation_id = ? ORDER BY seq');
  const remark = db.prepare('SELECT x.rating_remark AS remark FROM conv_extra x JOIN conversations c ON c.id = x.conversation_id WHERE c.id = ? AND c.rating <= 3 AND x.rating_remark IS NOT NULL');
  const cacheGet = db.prepare('SELECT data_json FROM insight_texts WHERE cache_key = ?');
  const cachePut = db.prepare('INSERT INTO insight_texts (cache_key, data_json, created_at) VALUES (?, ?, ?) ON CONFLICT (cache_key) DO UPDATE SET data_json = excluded.data_json, created_at = excluded.created_at');
  const save = db.prepare('UPDATE insights SET data_json = ?, action = ? WHERE id = ?');
  const result: EnrichResult = { considered: 0, written: 0, cached: 0, failed: 0, sentencesDropped: 0, excerptsSent: 0 };

  for (const row of rows) {
    const d = JSON.parse(row.data_json) as InsightData & { written?: Written };
    if (d.level === 'app') continue;
    if (result.considered >= (opts.max ?? 15)) break;
    result.considered += 1;
    const handlingLed = d.kind === 'fin_escalation' || d.kind === 'low_csat' || d.kind === 'low_cx' || d.kind === 'repeat_contact';
    const ids = handlingLed || d.level === 'language' ? d.windowIds : d.weekIds.length >= 5 ? d.weekIds : d.windowIds;
    const excerpts = ids
      .map((id) => ({ id, meta: conv.get(id) as { lang: string; segment: string; sim: number | null } | undefined, text: (firstText.get(id) as { text: string } | undefined)?.text ?? '' }))
      .filter((x) => x.meta && x.text.trim().length >= 15)
      .sort((a, b) => (b.meta!.sim ?? 0) - (a.meta!.sim ?? 0))
      .slice(0, MAX_EXCERPTS)
      .map((x) => ({ lang: x.meta!.lang, outcome: OUTCOMES[x.meta!.segment] ?? x.meta!.segment, text: x.text }));
    if (excerpts.length < 2) continue;
    const articles = d.gap.articles
      .map((a) => ({ title: a.title, url: a.url, body: ((a.url ? (body.get(a.url) as { body: string | null } | undefined)?.body : null) ?? '').trim() }))
      .filter((a) => a.body.length > 40);
    // What Fin said last and what the agent then said, for requests a person answered.
    const resolutions: WriteInput['resolutions'] = [];
    const remarks: string[] = [];
    for (const id of [...ids].reverse()) {
      const r = remark.get(id) as { remark: string } | undefined;
      if (r && remarks.length < 5) remarks.push(r.remark);
      if (resolutions.length >= MAX_RESOLUTIONS) continue;
      const list = replies.all(id) as Array<{ author: string; text: string }>;
      const firstAgent = list.findIndex((x) => x.author === 'admin');
      if (firstAgent < 0) continue;
      const agent = list.filter((x) => x.author === 'admin').map((x) => x.text).join(' / ');
      if (agent.length < 60) continue;
      resolutions.push({ fin: [...list.slice(0, firstAgent)].reverse().find((x) => x.author === 'fin')?.text ?? '', agent });
    }
    const input: WriteInput = { app: appNames.get(row.app_key) ?? row.app_key, title: row.title, tag: d.tag, facts: [d.what, d.handling.text, ...d.why], excerpts, articles, resolutions, remarks };
    const payload = writePayload(input);
    const key = createHash('sha256').update(`v${PROMPT_VERSION}\n${opts.model}\n${payload}`).digest('hex');
    let written: Written | null = null;
    const hit = cacheGet.get(key) as { data_json: string } | undefined;
    if (hit) {
      written = JSON.parse(hit.data_json) as Written;
      result.cached += 1;
    } else {
      try {
        const raw = await opts.write(input, opts.model);
        written = raw ? finish(raw, input, opts.model) : null;
      } catch (err) {
        opts.logger?.warn({ err: err instanceof Error ? err.name : 'error' }, 'insight text failed');
      }
      if (!written) {
        result.failed += 1;
        continue;
      }
      cachePut.run(key, JSON.stringify(written), now);
      result.written += 1;
      result.excerptsSent += written.excerpts;
      result.sentencesDropped += written.dropped;
    }
    // The article verdict comes from reading the article, so it replaces the similarity guess.
    const v = written.article;
    d.written = written;
    d.gap.status = v.verdict === 'answers' ? 'covered' : v.verdict === 'partly' ? 'partial' : 'none';
    const localeNote = / The [^.]* help center has no [^.]* articles[^.]*\.$/.exec(d.gap.text)?.[0] ?? '';
    d.gap.text =
      (v.verdict === 'answers' ? `A help article answers this: "${v.title}".`
        : v.verdict === 'partly' ? `The help article "${v.title}" covers this only in part.`
          : v.verdict === 'does_not_answer' ? 'No help article answers this.' + (v.title ? ` The closest, "${v.title}", does not.` : '')
            : 'No help article is close to this.') + (v.note ? ` ${v.note}` : '') + localeNote;
    // The model picks from the same fixed list. Two rule-based choices stay: they rest on counts.
    const keep = d.action.key === 'contact_shops' || (d.action.key === 'watch' && d.confidence.level === 'low');
    if (!keep) d.action = { key: written.action, text: ACTIONS[written.action] };
    save.run(JSON.stringify(d), d.action.key, row.id);
  }
  return result;
}

// ---- weekly brief ---------------------------------------------------------------

const BriefOut = z.object({ bullets: z.array(z.string()) });

const BRIEF_SYSTEM = `You write "This week in support" for a small support team for Shopify apps: 3 to 6 short bullets.

You get the computed facts for the week and the insights found, each with what merchants are asking and a next step.

Rules:
- Lead with what matters most to act on, not with the totals. One bullet may give the overall volume.
- Each bullet is one sentence of at most 30 words, plain English, and says what happened and, where there is one, what to do.
- Use only numbers that appear in the facts, exactly as given. Do not compute new numbers.
- When a count covers several weeks, say so in the bullet (for example "over 4 weeks"). Never present a multi-week total as this week's number.
- No filler: no openers, no adjectives for emphasis, no restating the obvious. Every word carries information.
- Never mention a shop, store or person by name. Never use em dashes. No headings, no bold.`;

export interface BriefInput {
  scope: string;
  facts: string[];
  insights: Array<{ app: string; tag: string; title: string; what: string; asking: string; nextStep: string }>;
}

export function briefPayload(input: BriefInput): string {
  const insights = input.insights.map((i, n) => `${n + 1}. [${i.tag}] ${i.app}: ${i.title}\n   Numbers: ${i.what}${i.asking ? `\n   Asking: ${i.asking}` : ''}${i.nextStep ? `\n   Next step: ${i.nextStep}` : ''}`).join('\n');
  return `Scope: ${input.scope}\n\nFacts:\n${input.facts.map((f) => `- ${f}`).join('\n')}\n\nInsights, strongest first:\n${insights || '(none)'}`;
}

/** Keeps a bullet only if every number in it appears in the source facts. */
export function checkBullets(bullets: string[], source: string): { bullets: string[]; dropped: number } {
  const numbers = (text: string) => (text.match(/\d[\d,]*(?:\.\d+)?/g) ?? []).map((n) => n.replace(/,/g, '').replace(/\.0+$/, ''));
  const allowed = new Set(numbers(source));
  const kept: string[] = [];
  let dropped = 0;
  for (const raw of bullets) {
    const b = raw.replace(/\s*[\u2014\u2013]\s*/g, ', ').replace(/^[-*\s]+/, '').replace(/\s+/g, ' ').trim();
    if (!b || b.length > 320 || MARKER_START_RE.test(b) || numbers(b).some((n) => !allowed.has(n))) {
      dropped += 1;
      continue;
    }
    kept.push(b);
  }
  return { bullets: kept.slice(0, 6), dropped };
}

export type BriefFn = (input: BriefInput, model: string) => Promise<string[] | null>;

export const claudeBrief: BriefFn = async (input, model) => {
  const client = new Anthropic();
  const response = await client.messages.parse({ model, max_tokens: 3000, system: BRIEF_SYSTEM, messages: [{ role: 'user', content: briefPayload(input) }], output_config: { format: zodOutputFormat(BriefOut) } });
  if (response.stop_reason === 'refusal' || !response.parsed_output) return null;
  return response.parsed_output.bullets;
};

/** Rewrites the stored briefs of one week. A brief keeps its template bullets if fewer than 3 written ones pass the check. */
export async function enrichBriefs(db: Db, week: string, opts: { write: BriefFn; model: string; logger?: Logger }, now: number): Promise<{ written: number; cached: number; kept: number; bulletsDropped: number }> {
  const briefs = db.prepare('SELECT app_key, data_json FROM briefs WHERE week = ?').all(week) as Array<{ app_key: string; data_json: string }>;
  const expected = new Set((db.prepare('SELECT key FROM insight_expected').all() as Array<{ key: string }>).map((x) => x.key));
  const rows = (db.prepare("SELECT key, app_key, shops, title, data_json FROM insights WHERE week = ? AND status = 'shown' ORDER BY impact DESC").all(week) as Array<{ key: string; app_key: string; shops: number; title: string; data_json: string }>).filter((r) => !expected.has(r.key));
  const appNames = new Map((db.prepare('SELECT key, name FROM apps').all() as Array<{ key: string; name: string }>).map((a) => [a.key, a.name]));
  const cacheGet = db.prepare('SELECT data_json FROM insight_texts WHERE cache_key = ?');
  const cachePut = db.prepare('INSERT INTO insight_texts (cache_key, data_json, created_at) VALUES (?, ?, ?) ON CONFLICT (cache_key) DO UPDATE SET data_json = excluded.data_json, created_at = excluded.created_at');
  const save = db.prepare('UPDATE briefs SET data_json = ? WHERE week = ? AND app_key = ?');
  const result = { written: 0, cached: 0, kept: 0, bulletsDropped: 0 };
  for (const b of briefs) {
    const brief = JSON.parse(b.data_json) as { conversations: number; bullets: string[]; written?: string[] };
    if (b.app_key !== 'all' && brief.conversations < 10) continue;
    const mine = rows.filter((r) => (b.app_key === 'all' ? r.shops >= 5 : r.app_key === b.app_key)).slice(0, 6);
    const input: BriefInput = {
      scope: b.app_key === 'all' ? 'all apps' : (appNames.get(b.app_key) ?? b.app_key),
      facts: brief.bullets,
      insights: mine.map((r) => {
        const d = JSON.parse(r.data_json) as InsightData;
        return { app: appNames.get(r.app_key) ?? r.app_key, tag: d.tag, title: r.title, what: d.what, asking: d.written?.asking ?? '', nextStep: d.written?.nextStep ?? '' };
      }),
    };
    const payload = briefPayload(input);
    const key = createHash('sha256').update(`brief v${PROMPT_VERSION}\n${opts.model}\n${payload}`).digest('hex');
    let bullets: string[] | null = null;
    const hit = cacheGet.get(key) as { data_json: string } | undefined;
    if (hit) {
      bullets = JSON.parse(hit.data_json) as string[];
      result.cached += 1;
    } else {
      try {
        const raw = await opts.write(input, opts.model);
        if (raw) {
          // Numbers may only come from the counted facts, not from list numbering or titles.
          const checked = checkBullets(raw, [...input.facts, ...input.insights.map((x) => x.what)].join('\n'));
          result.bulletsDropped += checked.dropped;
          if (checked.bullets.length >= 3) bullets = checked.bullets;
        }
      } catch (err) {
        opts.logger?.warn({ err: err instanceof Error ? err.name : 'error' }, 'brief text failed');
      }
      if (bullets) {
        cachePut.run(key, JSON.stringify(bullets), now);
        result.written += 1;
      }
    }
    if (!bullets) {
      result.kept += 1;
      continue;
    }
    brief.written = bullets;
    save.run(JSON.stringify(brief), week, b.app_key);
  }
  return result;
}

// ---- ask a question ---------------------------------------------------------------

const AskOut = z.object({ answer: z.string(), used: z.array(z.number().int()) });

const ASK_SYSTEM = `You answer a question about a support inbox for Shopify apps, using only the facts and the redacted request excerpts given.

Rules:
- Answer in at most 5 short sentences. Say what merchants are asking or reporting, grouped if there are distinct kinds.
- Use only numbers that appear in the facts, exactly as given.
- If the excerpts do not answer the question, say so in one sentence.
- used: the indices of the excerpts your answer rests on, most relevant first, at most 8.
- Never mention a shop, store or person by name. Never quote an excerpt. Never use em dashes. No filler.`;

export interface AskInput {
  question: string;
  facts: string[];
  excerpts: Array<{ app: string; date: string; lang: string; outcome: string; text: string }>;
}

export function askPayload(input: AskInput): string {
  return forModel(rawAskPayload(input));
}

function rawAskPayload(input: AskInput): string {
  return `Question: ${input.question}\n\nFacts:\n${input.facts.map((f) => `- ${f}`).join('\n')}\n\nExcerpts:\n${input.excerpts.slice(0, MAX_EXCERPTS).map((e, i) => `[${i}] (${e.app}, ${e.date}, ${e.lang}, ${e.outcome}) ${e.text.replace(/\s+/g, ' ').slice(0, MAX_EXCERPT_CHARS)}`).join('\n')}`;
}

export type AskFn = (input: AskInput, model: string) => Promise<{ answer: string; used: number[] } | null>;

export const claudeAsk: AskFn = async (input, model) => {
  const client = new Anthropic();
  const response = await client.messages.parse({ model, max_tokens: 2000, system: ASK_SYSTEM, messages: [{ role: 'user', content: askPayload(input) }], output_config: { format: zodOutputFormat(AskOut) } });
  if (response.stop_reason === 'refusal' || !response.parsed_output) return null;
  return response.parsed_output;
};

/** The answer with any sentence removed whose numbers are not in the facts. */
export function checkAnswer(answer: string, input: AskInput): string {
  const sentences = answer.replace(/\s+/g, ' ').match(/[^.!?]+[.!?]+|[^.!?]+$/g) ?? [];
  if (MARKER_START_RE.test(answer)) return '';
  return checkBullets(sentences, input.facts.join('\n')).bullets.join(' ');
}

export const OUTCOME_NAMES = OUTCOMES;
