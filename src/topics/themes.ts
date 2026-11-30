// Themes: groups of related topics. With about 200 merchant requests a week, a single topic
// rarely has enough requests in one week to say anything. A theme collects the topics that are
// about the same area ("size chart not showing", in its many variants) so weekly numbers mean
// something. Also here: flagging topics that are not merchant requests at all.
import Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import { z } from 'zod';
import type { Db } from '../db/schema.js';
import type { Logger } from '../logger.js';
import { LABELS, type Label, sendable } from '../movers/classify.js';
import { dot, normalize, type Vec } from './cluster.js';
import { bufferToF32, f32ToBuffer } from './store.js';

export const NOISE_KINDS = ['request', 'vague', 'wants_human', 'outreach', 'automated'] as const;
export type NoiseKind = (typeof NOISE_KINDS)[number];

export interface ThemeParams {
  /** Groups stop merging when the closest pair of groups is less similar than this. */
  joinSim: number;
  maxThemes: number;
  /** A new topic joins the nearest theme when at least this similar, else it starts its own. */
  assignSim: number;
}

export const THEME_PARAMS: ThemeParams = { joinSim: 0.45, maxThemes: 40, assignSim: 0.4 };

interface Item {
  id: number;
  centroid: Vec;
  size: number;
}

function scale(v: Vec, k: number): Vec {
  const out = new Float32Array(v.length);
  for (let i = 0; i < v.length; i++) out[i] = v[i]! * k;
  return out;
}

function add(a: Vec, b: Vec): Vec {
  const out = new Float32Array(a.length);
  for (let i = 0; i < a.length; i++) out[i] = a[i]! + b[i]!;
  return out;
}

/**
 * Average-linkage grouping of topic centres, weighted by topic size. Unlike merging on the
 * closest pair, a group only grows when the newcomer is close to the group as a whole, which
 * avoids chaining unrelated topics together through a string of near neighbours.
 */
export function groupTopics(items: Item[], p: ThemeParams = THEME_PARAMS): number[][] {
  const n = items.length;
  const pair: number[][] = items.map((a) => items.map((b) => dot(a.centroid, b.centroid)));
  let groups: number[][] = items.map((_, i) => [i]);
  const sim = (a: number[], b: number[]) => {
    let total = 0;
    let weight = 0;
    for (const i of a) {
      for (const j of b) {
        const w = Math.max(1, items[i]!.size) * Math.max(1, items[j]!.size);
        total += w * pair[i]![j]!;
        weight += w;
      }
    }
    return weight ? total / weight : -1;
  };
  for (let guard = 0; guard < n; guard++) {
    let best = { a: -1, b: -1, s: -2 };
    for (let a = 0; a < groups.length; a++) {
      for (let b = a + 1; b < groups.length; b++) {
        const s = sim(groups[a]!, groups[b]!);
        if (s > best.s) best = { a, b, s };
      }
    }
    if (best.a < 0) break;
    // Below the join threshold, merging continues only while there are too many groups, and
    // never between groups that are plainly unrelated.
    if (best.s < p.joinSim && (groups.length <= p.maxThemes || best.s < p.joinSim - 0.2)) break;
    const merged = [...groups[best.a]!, ...groups[best.b]!];
    groups = groups.filter((_, i) => i !== best.a && i !== best.b);
    groups.push(merged);
  }
  return groups.map((g) => g.map((i) => items[i]!.id)).sort((x, y) => y.length - x.length);
}

function centre(items: Item[]): Vec {
  let sum: Vec = new Float32Array(items[0]!.centroid.length);
  for (const t of items) sum = add(sum, scale(t.centroid, Math.max(1, t.size)));
  return normalize(sum);
}

/** Topics that can be part of a theme: named, with a real subject, written by merchants. */
const ELIGIBLE = "status != 'retired' AND label IS NOT NULL AND label != 'filler' AND (noise IS NULL OR noise = 'request')";

function loadTopics(db: Db, where: string): Array<Item & { app: string }> {
  return (db.prepare(`SELECT id, app_key, centroid, size FROM topics WHERE ${ELIGIBLE} AND ${where}`).all() as Array<{ id: number; app_key: string; centroid: Buffer; size: number }>).map((t) => ({
    id: t.id, app: t.app_key, centroid: bufferToF32(t.centroid), size: t.size,
  }));
}

/**
 * Theme ids are never reused. Feedback, handled marks and alert history are keyed by theme id,
 * so a deleted theme's id must not come back as a different theme. `step` 0 only records the
 * highest id seen so far.
 */
export function nextThemeId(db: Db, step = 1): number {
  const stored = db.prepare("SELECT value FROM sync_state WHERE key = 'theme_seq'").get() as { value: string } | undefined;
  const max = (db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM themes').get() as { m: number }).m;
  const id = Math.max(stored ? Number(JSON.parse(stored.value)) : 0, max) + step;
  db.prepare("INSERT INTO sync_state (key, value, updated_at) VALUES ('theme_seq', ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at").run(JSON.stringify(id), Math.floor(Date.now() / 1000));
  return id;
}

/** Rebuilds every theme from the current topics. Theme ids change: use for a first fit or a reset. */
export function fitThemes(db: Db, now: number, p: ThemeParams = THEME_PARAMS): { themes: number; topics: number; byApp: Record<string, number> } {
  const all = loadTopics(db, '1 = 1');
  const byApp: Record<string, number> = {};
  let themes = 0;
  db.transaction(() => {
    nextThemeId(db, 0);
    db.prepare('DELETE FROM themes').run();
    db.prepare('UPDATE topics SET theme_id = NULL').run();
    const insert = db.prepare('INSERT INTO themes (id, app_key, centroid, created_at, updated_at) VALUES (?, ?, ?, ?, ?)');
    const set = db.prepare('UPDATE topics SET theme_id = ? WHERE id = ?');
    for (const app of [...new Set(all.map((t) => t.app))]) {
      const items = all.filter((t) => t.app === app);
      const groups = groupTopics(items, p);
      for (const ids of groups) {
        const members = items.filter((t) => ids.includes(t.id));
        const id = nextThemeId(db);
        insert.run(id, app, f32ToBuffer(centre(members)), now, now);
        for (const t of members) set.run(id, t.id);
      }
      byApp[app] = groups.length;
      themes += groups.length;
    }
  })();
  return { themes, topics: all.length, byApp };
}

/** Nightly: gives topics without a theme the nearest one of their app, or a theme of their own. */
export function assignThemes(db: Db, now: number, p: ThemeParams = THEME_PARAMS): { assigned: number; created: number } {
  const open = loadTopics(db, 'theme_id IS NULL');
  const themes = (db.prepare('SELECT id, app_key, centroid FROM themes').all() as Array<{ id: number; app_key: string; centroid: Buffer }>).map((t) => ({ id: t.id, app: t.app_key, centroid: bufferToF32(t.centroid) }));
  let assigned = 0;
  let created = 0;
  db.transaction(() => {
    const set = db.prepare('UPDATE topics SET theme_id = ? WHERE id = ?');
    for (const t of open) {
      let best = { id: -1, s: -2 };
      for (const th of themes) {
        if (th.app !== t.app) continue;
        const s = dot(th.centroid, t.centroid);
        if (s > best.s) best = { id: th.id, s };
      }
      if (best.id >= 0 && best.s >= p.assignSim) {
        set.run(best.id, t.id);
        assigned += 1;
      } else {
        const id = nextThemeId(db);
        db.prepare('INSERT INTO themes (id, app_key, centroid, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(id, t.app, f32ToBuffer(t.centroid), now, now);
        set.run(id, t.id);
        themes.push({ id, app: t.app, centroid: t.centroid });
        created += 1;
      }
    }
    // A topic flagged as noise after it joined a theme leaves it.
    db.prepare(`UPDATE topics SET theme_id = NULL WHERE theme_id IS NOT NULL AND NOT (${ELIGIBLE})`).run();
    db.prepare('DELETE FROM themes WHERE id NOT IN (SELECT theme_id FROM topics WHERE theme_id IS NOT NULL)').run();
  })();
  return { assigned, created };
}

// ---- naming and noise flags: only topic titles and counts are sent ----------

const SYSTEM_THEMES = `You name groups of support topics for Shopify apps. Each group lists the titles of the topics in it with the number of merchant requests in each.

Write for each group:
- title: plain English, at most 8 words, naming the area the topics share (the feature or the problem). Weigh topics by their request counts. Ignore the word "Unclear" in topic titles. Do not write "various", "general" or "miscellaneous" unless the topics truly share nothing.
- label: issue (something broken or behaving wrongly), billing (charges, refunds, plans, pricing, cancellation), feature (a capability, setting, integration, or a request for one), how_to (setup, configuration or usage questions), filler (no real subject).

Return one entry per group, using the index given.`;

const SYSTEM_NOISE = `You sort support topics for Shopify apps by who is writing and why. Each line is a topic title, followed by the phrases that are typical for it.

Give each topic one kind:
- request: a merchant asking about the app, even if the title is vague about which part
- vague: the topic has no identifiable subject at all (generic "messages about the app", image-only messages, bare follow-ups, disclaimers)
- wants_human: merchants asking to talk to a person or agent, with no other subject
- outreach: unsolicited mail from non-customers: guest post and link pitches, partnership or marketing proposals, service or agency sales pitches, newsletters and promotional mailings
- automated: machine-sent mail: auto-replies, out-of-office and business-hours replies, acknowledgements, notifications, verification, password reset or security emails, surveys and rating requests, app review notices

When in doubt between request and anything else, choose request. Return one entry per topic, using the index given.`;

const ThemeOut = z.object({ groups: z.array(z.object({ i: z.number().int(), title: z.string(), label: z.enum(LABELS) })) });
const NoiseOut = z.object({ topics: z.array(z.object({ i: z.number().int(), kind: z.enum(NOISE_KINDS) })) });

export interface ThemeToName {
  app: string;
  topics: Array<{ title: string; size: number }>;
}
export type ThemeNameFn = (groups: ThemeToName[], model: string) => Promise<Array<{ title: string; label: Label } | null>>;
export type NoiseFn = (titles: string[], model: string) => Promise<Array<NoiseKind | null>>;

/** The exact text sent to name themes: app names, topic titles and counts. */
export function themePayload(groups: ThemeToName[]): string {
  return groups.map((g, i) => `${i}\tapp: ${g.app}\ttopics: ${g.topics.slice(0, 14).map((t) => `${t.title} (${t.size})`).join('; ')}`).join('\n');
}

export const claudeNameThemes: ThemeNameFn = async (groups, model) => {
  const client = new Anthropic();
  const response = await client.messages.parse({ model, max_tokens: 16000, system: SYSTEM_THEMES, messages: [{ role: 'user', content: themePayload(groups) }], output_config: { format: zodOutputFormat(ThemeOut) } });
  const out: Array<{ title: string; label: Label } | null> = groups.map(() => null);
  if (response.stop_reason === 'refusal' || !response.parsed_output) return out;
  for (const g of response.parsed_output.groups) if (g.i >= 0 && g.i < out.length) out[g.i] = { title: g.title.replace(/\s+/g, ' ').trim().slice(0, 120), label: g.label };
  return out;
};

export const claudeNoise: NoiseFn = async (titles, model) => {
  const client = new Anthropic();
  const response = await client.messages.parse({ model, max_tokens: 16000, system: SYSTEM_NOISE, messages: [{ role: 'user', content: titles.map((t, i) => `${i}\t${t}`).join('\n') }], output_config: { format: zodOutputFormat(NoiseOut) } });
  const out: Array<NoiseKind | null> = titles.map(() => null);
  if (response.stop_reason === 'refusal' || !response.parsed_output) return out;
  for (const t of response.parsed_output.topics) if (t.i >= 0 && t.i < out.length) out[t.i] = t.kind;
  return out;
};

const OUTREACH_RE = /\b(guest post|pitch|pitches|outreach|partnership|collaboration|co-marketing|newsletter|promotional|marketing email|unsolicited|brand deal)/i;
const AUTOMATED_RE = /\b(auto-?repl|automated|acknowledg|business hours|notification|notices?\b|verification|password reset|security email|survey|rating and feedback|feedback request|disclaimer)/i;
const HUMAN_RE = /\b(speak|talk|connect|reach)\b.{0,30}\b(person|human|agent|support)\b|live agent/i;

/** The flag used when the API cannot be used: obvious titles only, everything else stays a request. */
export function noiseFromTitle(title: string, label: string | null): NoiseKind {
  if (AUTOMATED_RE.test(title)) return 'automated';
  if (OUTREACH_RE.test(title)) return 'outreach';
  if (HUMAN_RE.test(title)) return 'wants_human';
  return label === 'filler' ? 'vague' : 'request';
}

/** The line sent for one topic: its title and its typical phrases (phrase strings only). */
export function noiseLine(title: string, phrasesJson: string): string {
  const phrases = (JSON.parse(phrasesJson) as Array<{ phrase: string }>).map((x) => x.phrase).filter(sendable).slice(0, 6);
  return phrases.length ? `${title} | phrases: ${phrases.join('; ')}` : title;
}

/** Flags topics by what they are. Only topics labelled filler (or unlabelled) can be anything but a request. */
export async function flagNoise(db: Db, opts: { classify?: NoiseFn; model: string; redo?: boolean; logger?: Logger }, now: number): Promise<{ flagged: Record<string, number>; sent: number }> {
  const rows = db.prepare(`SELECT id, title, label, phrases_json FROM topics WHERE status != 'retired' AND title IS NOT NULL ${opts.redo ? '' : opts.classify ? "AND (noise IS NULL OR noise_source = 'title')" : 'AND noise IS NULL'}`).all() as Array<{ id: number; title: string; label: string | null; phrases_json: string }>;
  const save = db.prepare('UPDATE topics SET noise = ?, noise_source = ?, updated_at = ? WHERE id = ?');
  const unsure = rows.filter((r) => r.label === 'filler' || r.label === null);
  db.transaction(() => {
    for (const r of rows) if (r.label !== 'filler' && r.label !== null) save.run('request', 'label', now, r.id);
    for (const r of unsure) save.run(noiseFromTitle(r.title, r.label), 'title', now, r.id);
  })();
  let sent = 0;
  if (opts.classify) {
    for (let i = 0; i < unsure.length; i += 100) {
      const batch = unsure.slice(i, i + 100);
      const kinds = await opts.classify(batch.map((r) => noiseLine(r.title, r.phrases_json)), opts.model);
      sent += batch.length;
      db.transaction(() => {
        batch.forEach((r, j) => {
          if (kinds[j]) save.run(kinds[j], `claude:${opts.model}`, now, r.id);
        });
      })();
    }
  }
  const flagged: Record<string, number> = {};
  for (const r of db.prepare("SELECT COALESCE(noise, 'unset') AS k, COUNT(*) AS n FROM topics WHERE status != 'retired' GROUP BY k").all() as Array<{ k: string; n: number }>) flagged[r.k] = r.n;
  return { flagged, sent };
}

/** Names themes without a title from their topics' titles. Falls back to the largest topic's title. */
export async function nameThemes(db: Db, appNames: Map<string, string>, opts: { name?: ThemeNameFn; model: string; rename?: boolean; logger?: Logger }, now: number): Promise<{ named: number; fallback: number; sent: number }> {
  const themes = db.prepare(`SELECT id, app_key, title_source FROM themes ${opts.rename ? '' : "WHERE title IS NULL OR title_source IN ('topic', 'phrases')"}`).all() as Array<{ id: number; app_key: string; title_source: string | null }>;
  const members = db.prepare('SELECT title, size, label, title_source FROM topics WHERE theme_id = ? AND title IS NOT NULL ORDER BY size DESC');
  const save = db.prepare('UPDATE themes SET title = ?, label = ?, title_source = ?, updated_at = ? WHERE id = ?');
  const result = { named: 0, fallback: 0, sent: 0 };
  const prepared = themes.map((t) => ({ ...t, topics: members.all(t.id) as Array<{ title: string; size: number; label: string | null; title_source: string | null }> })).filter((t) => t.topics.length > 0);
  db.transaction(() => {
    for (const t of prepared) {
      if (t.title_source !== null && !opts.rename) continue;
      save.run(t.topics[0]!.title.replace(/^Unclear:\s*/i, '').replace(/^./, (c) => c.toUpperCase()), t.topics[0]!.label, t.topics[0]!.title_source === 'phrases' ? 'phrases' : 'topic', now, t.id);
      result.fallback += 1;
    }
  })();
  if (!opts.name) return result;
  // A theme of one clearly named topic keeps that topic's title.
  const toName = prepared.filter((t) => t.topics.length > 1 || /^Unclear/i.test(t.topics[0]!.title));
  for (let i = 0; i < toName.length; i += 40) {
    const batch = toName.slice(i, i + 40);
    const names = await opts.name(batch.map((t) => ({ app: appNames.get(t.app_key) ?? t.app_key, topics: t.topics })), opts.model);
    result.sent += batch.length;
    db.transaction(() => {
      batch.forEach((t, j) => {
        const n = names[j];
        if (!n?.title) return;
        save.run(n.title, n.label, `claude:${opts.model}`, now, t.id);
        result.named += 1;
      });
    })();
    opts.logger?.info({ batch: batch.length, named: result.named }, 'themes named');
  }
  return result;
}

/**
 * Conversations in topics that are outreach or machine-sent mail are not merchant requests.
 * Their kind is changed so every total, the chart and the feed leave them out the same way.
 * Returns the weeks whose totals need rebuilding.
 */
export function applyTopicKinds(db: Db): { changed: number; weeks: string[] } {
  const rows = db.prepare(
    `SELECT c.id, c.week, t.noise FROM conversations c JOIN topics t ON t.id = c.topic_id
     WHERE c.deleted = 0 AND c.kind = 'merchant_request' AND t.noise IN ('outreach', 'automated')`,
  ).all() as Array<{ id: string; week: string | null; noise: string }>;
  const set = db.prepare("UPDATE conversations SET kind = ?, kind_signals = json_insert(COALESCE(kind_signals, '[]'), '$[#]', ?) WHERE id = ?");
  db.transaction(() => {
    for (const r of rows) set.run(r.noise === 'outreach' ? 'bulk_email' : 'notification', `topic flagged as ${r.noise}`, r.id);
  })();
  return { changed: rows.length, weeks: [...new Set(rows.map((r) => r.week).filter((w): w is string => !!w))].sort() };
}
