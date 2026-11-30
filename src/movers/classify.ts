// Labels feed phrases with the Claude API. Only short phrase strings are ever sent: never message
// text, shop names, ids or counts. Each phrase is classified once and the label is cached.
import Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import { existsSync, readFileSync } from 'node:fs';
import { z } from 'zod';
import type { Db } from '../db/schema.js';
import { ALL } from '../ingest/aggregate.js';
import { MARKER_RE } from '../ingest/redact.js';
import type { Logger } from '../logger.js';

export const LABELS = ['issue', 'feature', 'billing', 'how_to', 'filler'] as const;
export type Label = (typeof LABELS)[number];

export interface ClassifierConfig {
  model: string;
  batchSize: number;
  context: string;
}

const DEFAULT_CONFIG: ClassifierConfig = {
  model: 'claude-opus-5-5',
  batchSize: 100,
  context: 'Shopify apps: a size chart and size recommender, an events and tickets app, a preorder app, automatic discounts, bundles, bulk discounts, and wholesale pricing.',
};

export function loadClassifierConfig(path = 'config/classifier.json'): ClassifierConfig {
  if (!existsSync(path)) return DEFAULT_CONFIG;
  const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<ClassifierConfig>;
  return {
    model: typeof raw.model === 'string' && raw.model ? raw.model : DEFAULT_CONFIG.model,
    batchSize: typeof raw.batchSize === 'number' && raw.batchSize >= 10 && raw.batchSize <= 300 ? raw.batchSize : DEFAULT_CONFIG.batchSize,
    context: typeof raw.context === 'string' && raw.context ? raw.context : DEFAULT_CONFIG.context,
  };
}

const Output = z.object({
  labels: z.array(z.object({ i: z.number().int(), label: z.enum(LABELS) })),
});

/** The classifier call, separated so tests can replace it. Receives phrases, returns one label each. */
export type ClassifyFn = (phrases: string[], config: ClassifierConfig) => Promise<Array<Label | null>>;

const SYSTEM = (context: string) => `You label short phrases (1 to 3 words) taken from merchant support messages for ${context}

Give each phrase exactly one label:
- issue: something broken, failing, missing, slow or behaving wrongly
- billing: charges, refunds, invoices, plans, pricing, subscriptions, cancellation
- feature: a product capability, setting, integration or request for one
- how_to: setup, configuration or usage questions, including installation and onboarding
- filler: carries no topic on its own, such as greetings, politeness, generic verbs, connective fragments, names, dates or vague words

When a phrase could be a real topic, prefer a topic label over filler. Return one entry per phrase, using the index given.`;

export const claudeClassify: ClassifyFn = async (phrases, config) => {
  const client = new Anthropic(); // reads ANTHROPIC_API_KEY from the environment
  const response = await client.messages.parse({
    model: config.model,
    max_tokens: 16000,
    system: SYSTEM(config.context),
    messages: [{ role: 'user', content: phrases.map((phrase, i) => `${i}\t${phrase}`).join('\n') }],
    output_config: { format: zodOutputFormat(Output) },
  });
  const out: Array<Label | null> = phrases.map(() => null);
  if (response.stop_reason === 'refusal' || !response.parsed_output) return out;
  for (const item of response.parsed_output.labels) {
    if (item.i >= 0 && item.i < out.length) out[item.i] = item.label;
  }
  return out;
};

/** A phrase is safe to send when it is only a few plain words: no markers, digits runs, or symbols. */
export function sendable(gram: string): boolean {
  MARKER_RE.lastIndex = 0;
  if (MARKER_RE.test(gram)) return false;
  if (gram.length > 60 || gram.split(' ').length > 3) return false;
  if (/\d{4,}/.test(gram)) return false;
  return /^[\p{L}\p{N} ]+$/u.test(gram);
}

export interface ClassifyResult {
  requested: number;
  alreadyLabelled: number;
  sent: number;
  labelled: number;
  skippedUnsafe: number;
  filler: number;
  model: string | null;
}

/** Labels the given grams that have no cached label yet and stores the result in phrase_state. */
export async function classifyGrams(db: Db, grams: string[], config: ClassifierConfig, classify: ClassifyFn, now: number, logger?: Logger): Promise<ClassifyResult> {
  const have = new Set((db.prepare("SELECT gram FROM phrase_state WHERE app_key = ? AND label IS NOT NULL").all(ALL) as Array<{ gram: string }>).map((r) => r.gram));
  const todo = grams.filter((g) => !have.has(g));
  const safe = todo.filter(sendable);
  const result: ClassifyResult = { requested: grams.length, alreadyLabelled: grams.length - todo.length, sent: 0, labelled: 0, skippedUnsafe: todo.length - safe.length, filler: 0, model: safe.length ? config.model : null };
  const save = db.prepare(
    `INSERT INTO phrase_state (gram, app_key, status, label, label_source, updated_at) VALUES (?, ?, 'none', ?, ?, ?)
     ON CONFLICT (gram, app_key) DO UPDATE SET label = excluded.label, label_source = excluded.label_source, updated_at = excluded.updated_at`,
  );
  for (let i = 0; i < safe.length; i += config.batchSize) {
    const batch = safe.slice(i, i + config.batchSize);
    const labels = await classify(batch, config);
    result.sent += batch.length;
    db.transaction(() => {
      batch.forEach((gram, j) => {
        const label = labels[j];
        if (!label) return;
        save.run(gram, ALL, label, `claude:${config.model}`, now);
        result.labelled += 1;
        if (label === 'filler') result.filler += 1;
      });
    })();
    logger?.info({ batch: batch.length, labelled: result.labelled }, 'classifier batch stored');
  }
  return result;
}
