// Names topics with the Claude API. In phrases_only mode (the default) the only things sent are
// short phrase strings, the app's public name, language codes and counts. Never message text,
// shop identifiers or contact hashes.
import Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import { z } from 'zod';
import type { Db } from '../db/schema.js';
import type { Logger } from '../logger.js';
import { LABELS, type Label, sendable } from '../movers/classify.js';

export interface TopicToName {
  id: number;
  app: string;
  size: number;
  languages: string;
  phrases: Array<{ phrase: string; share: number }>;
}

export interface TopicName {
  title: string;
  label: Label;
}

export type NameFn = (topics: TopicToName[], model: string) => Promise<Array<TopicName | null>>;

const Output = z.object({
  topics: z.array(z.object({ i: z.number().int(), title: z.string(), label: z.enum(LABELS) })),
});

const SYSTEM = `You name groups of merchant support requests for Shopify apps (size charts, events and tickets, preorders, discounts, bundles, wholesale pricing).

For each group you get the app, how many requests are in it, the languages, and the phrases that set the group apart from the app's other requests, each with the share of the group's requests that contain it.

Write for each group:
- title: plain English, at most 9 words, saying what merchants are asking about or what is going wrong. Name the feature or problem, not the fact that they are asking. Do not add details the phrases do not support. If the phrases are too vague to tell, start the title with "Unclear:" and give your best reading.
- label: issue (something broken or behaving wrongly), billing (charges, refunds, plans, pricing, cancellation), feature (a capability, setting, integration, or a request for one), how_to (setup, configuration or usage questions), filler (no real subject: greetings, thanks, generic chatter).

Return one entry per group, using the index given.`;

/** The exact text sent for one batch. Exposed so the outbound payload can be inspected and tested. */
export function namingPayload(topics: TopicToName[]): string {
  return topics
    .map((t, i) => `${i}\tapp: ${t.app}\trequests: ${t.size}\tlanguages: ${t.languages}\tphrases: ${t.phrases.map((p) => `${p.phrase} (${Math.round(p.share * 100)}%)`).join('; ')}`)
    .join('\n');
}

export const claudeNameTopics: NameFn = async (topics, model) => {
  const client = new Anthropic(); // reads ANTHROPIC_API_KEY from the environment
  const response = await client.messages.parse({
    model,
    max_tokens: 16000,
    system: SYSTEM,
    messages: [{ role: 'user', content: namingPayload(topics) }],
    output_config: { format: zodOutputFormat(Output) },
  });
  const out: Array<TopicName | null> = topics.map(() => null);
  if (response.stop_reason === 'refusal' || !response.parsed_output) return out;
  for (const item of response.parsed_output.topics) {
    if (item.i >= 0 && item.i < out.length) out[item.i] = { title: item.title.replace(/\s+/g, ' ').trim().slice(0, 120), label: item.label };
  }
  return out;
};

/** The title used when the API cannot be used: the two most distinctive phrases. */
export function fallbackTitle(phrases: Array<{ phrase: string }>): string {
  const top = phrases.slice(0, 2).map((p) => p.phrase);
  return top.length ? top.join(' / ') : 'Unnamed topic';
}

export interface NamingResult {
  named: number;
  fallback: number;
  sentTopics: number;
  sentCharacters: number;
  skipped: string | null;
}

/**
 * Gives every topic without a title one. With `name` set, topics are named by the API in batches
 * and anything it does not return keeps a phrase-based title. Without it, every title is phrase-based.
 */
export async function nameTopics(
  db: Db,
  appNames: Map<string, string>,
  opts: { name?: NameFn; model: string; batchSize?: number; rename?: boolean; minSize?: number; skipped?: string | null; logger?: Logger },
  now: number,
): Promise<NamingResult> {
  const rows = db
    .prepare(`SELECT id, app_key, size, phrases_json, title_source FROM topics WHERE status != 'retired' ${opts.rename ? '' : "AND (title IS NULL OR title_source = 'phrases')"} ORDER BY size DESC`)
    .all() as Array<{ id: number; app_key: string; size: number; phrases_json: string; title_source: string | null }>;
  const langs = db.prepare("SELECT COALESCE(language, 'und') AS l, COUNT(*) AS n FROM conversations WHERE topic_id = ? AND deleted = 0 AND kind = 'merchant_request' GROUP BY l ORDER BY n DESC LIMIT 3");
  const save = db.prepare('UPDATE topics SET title = ?, label = ?, title_source = ?, updated_at = ? WHERE id = ?');
  const result: NamingResult = { named: 0, fallback: 0, sentTopics: 0, sentCharacters: 0, skipped: opts.skipped ?? null };

  const prepared = rows.map((r) => {
    const phrases = (JSON.parse(r.phrases_json) as Array<{ phrase: string; share: number }>).filter((p) => sendable(p.phrase));
    const mix = (langs.all(r.id) as Array<{ l: string; n: number }>).map((x) => `${x.l} ${Math.round((100 * x.n) / Math.max(1, r.size))}%`).join(', ');
    return { id: r.id, app: appNames.get(r.app_key) ?? r.app_key, size: r.size, languages: mix, phrases, source: r.title_source };
  });
  // Phrase-based titles first, so every topic has something readable even if the API step fails.
  db.transaction(() => {
    for (const t of prepared) {
      if (t.source === null) {
        save.run(fallbackTitle(t.phrases), null, 'phrases', now, t.id);
        result.fallback += 1;
      }
    }
  })();
  if (!opts.name) return result;

  const eligible = prepared.filter((t) => t.phrases.length >= 2 && t.size >= (opts.minSize ?? 5));
  const batchSize = opts.batchSize ?? 40;
  for (let i = 0; i < eligible.length; i += batchSize) {
    const batch = eligible.slice(i, i + batchSize);
    result.sentTopics += batch.length;
    result.sentCharacters += namingPayload(batch).length;
    const names = await opts.name(batch, opts.model);
    db.transaction(() => {
      batch.forEach((t, j) => {
        const n = names[j];
        if (!n || !n.title) return;
        save.run(n.title, n.label, `claude:${opts.model}`, now, t.id);
        result.named += 1;
      });
    })();
    opts.logger?.info({ batch: batch.length, named: result.named }, 'topics named');
  }
  return result;
}
