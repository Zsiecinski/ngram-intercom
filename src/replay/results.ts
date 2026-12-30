import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';

/**
 * Reads the Fin replay backtest outputs (the Python harness writes them) and turns them into the
 * numbers the results page shows. Only chat ids, labels, scorer reasons, counts and setup text are
 * read out: merchant and Fin message text in the result files is never returned.
 */

export interface Score {
  label: string;
  /** Resolved the way Intercom counts it. */
  ires: boolean;
  /** Turn of the first request for a person, if any. */
  ask: number | null;
  kept: boolean;
  harm: boolean;
  end: string | null;
  reason: string;
}

export interface Chat {
  id: string;
  date: string;
  week: string;
  topic: string;
  set: string;
  /** What it would take to close the chat without a person: fixable, billing, product or team. */
  group: string;
  /** For billing chats: lookup (seeing the account would do) or person. */
  needs: string;
  /** The sorter's short reason. Model-written, never chat text. */
  why: string;
}

export interface Rate {
  k: number;
  n: number;
  rate: number;
  lo: number;
  hi: number;
}

export interface Summary {
  n: number;
  intercom: Rate;
  real: Rate;
  labels: Record<string, number>;
  harm: number;
  asks: number;
  firstAsk: Record<'1' | '2' | '3' | '4+', number>;
  keptGoing: number;
  topics: Record<string, { n: number; real: number; intercom: number; asks: number }>;
}

export interface Flip {
  n: number;
  up: string[];
  down: string[];
  p: number;
}

export interface Run {
  key: string;
  version: string;
  run: number;
  lever: string;
  baseline: boolean;
  /** "A" is the tuning sample, "B" the holdout. */
  set: string;
  /** Day the run was made (UTC), from the run folder. Null for the real chats. */
  ranOn: string | null;
  summary: Summary;
  /** Scores for the chats a guidance fix can move. Every number on the page is built from these. */
  scores: Record<string, Score>;
  /** Scores for the chats set aside (billing, product change, needs a person). */
  outside: Record<string, Score>;
  /** True for a copy of a no-fix run or the real chats cut down to the chats an older, smaller fix test played. */
  scoped?: boolean;
}

export interface Change {
  key: string;
  title: string;
  before: string;
  after: string;
}

export interface Report {
  baseline: string | null;
  fixesTried: number;
  chats: Chat[];
  /** Chats set aside from the main score, with the reason. */
  others: Chat[];
  runs: Run[];
  versions: Array<{ version: string; lever: string; baseline: boolean; summary: string | null; changes: Change[] }>;
  comparisons: Array<{ a: string; b: string; kind: 'noise' | 'lever'; intercom: Flip; real: Flip; harm: Flip }>;
  noise: { intercom: number; real: number } | null;
  /** Chats moved from the held-back set into the practice set, if any. */
  topup: { added: number; on: string; heldBefore: number } | null;
  /** A close read of chats that were never solved: what settled the real chat and what the replay lacked. Written by a model, no message text. */
  dig: Record<string, { missing: string; detail: string; settledBy: string }>;
  /** No-fix runs on the closer test: sharper stand-in merchant and the article search by meaning. Fixable chats only. */
  search: Array<{ run: number; scores: Record<string, Score> }>;
  /** The last run of several fixes in a row: what was tested, kept and dropped. */
  chain: { chats: number; wobble: number; baseline: number[]; solvedWobble: number; baselineSolved: number[]; kept: string[]; finished: string | null; steps: Array<{ title: string; lever: string; closed: number | null; solved: number | null; n: number | null; kept: boolean; skipped: boolean; reason: string }> } | null;
}

const MIN_CHATS = 10;

/** Wilson 95% range for k successes out of n. */
export function wilson(k: number, n: number): Rate {
  if (n === 0) return { k, n, rate: 0, lo: 0, hi: 0 };
  const z = 1.959964;
  const p = k / n;
  const denom = 1 + (z * z) / n;
  const mid = (p + (z * z) / (2 * n)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / denom;
  return { k, n, rate: p, lo: Math.max(0, mid - half), hi: Math.min(1, mid + half) };
}

/** Exact two-sided McNemar p-value from the two discordant counts. */
export function mcnemar(b: number, c: number): number {
  const n = b + c;
  if (n === 0) return 1;
  const k = Math.min(b, c);
  let term = 0.5 ** n;
  let sum = 0;
  for (let i = 0; i <= k; i++) {
    sum += term;
    term = (term * (n - i)) / (i + 1);
  }
  return Math.min(1, 2 * sum);
}

const isReal = (s: Score) => s.label === 'resolved';

export function summarize(scores: Record<string, Score>, topics: Record<string, string>): Summary {
  const ids = Object.keys(scores).sort();
  const all = ids.map((id) => scores[id]!);
  const labels: Record<string, number> = {};
  const firstAsk = { '1': 0, '2': 0, '3': 0, '4+': 0 };
  const byTopic: Summary['topics'] = {};
  let asks = 0;
  let keptGoing = 0;
  for (const id of ids) {
    const s = scores[id]!;
    labels[s.label] = (labels[s.label] ?? 0) + 1;
    const t = (byTopic[topics[id] ?? 'other'] ??= { n: 0, real: 0, intercom: 0, asks: 0 });
    t.n++;
    if (isReal(s)) t.real++;
    if (s.ires) t.intercom++;
    if (s.ask) {
      asks++;
      t.asks++;
      firstAsk[s.ask >= 4 ? '4+' : (String(s.ask) as '1' | '2' | '3')]++;
      if (s.kept) keptGoing++;
    }
  }
  return {
    n: ids.length,
    intercom: wilson(all.filter((s) => s.ires).length, ids.length),
    real: wilson(all.filter(isReal).length, ids.length),
    labels,
    harm: all.filter((s) => s.harm).length,
    asks,
    firstAsk,
    keptGoing,
    topics: byTopic,
  };
}

export function flips(a: Record<string, Score>, b: Record<string, Score>, good: (s: Score) => boolean): Flip {
  const common = Object.keys(a).filter((id) => id in b).sort();
  const up = common.filter((id) => !good(a[id]!) && good(b[id]!));
  const down = common.filter((id) => good(a[id]!) && !good(b[id]!));
  return { n: common.length, up, down, p: mcnemar(up.length, down.length) };
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : {});
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

function toScore(raw: unknown, end: unknown): Score | null {
  const s = obj(raw);
  if (typeof s.label !== 'string') return null;
  const ask = typeof s.first_human_ask_turn === 'number' && s.first_human_ask_turn > 0 ? s.first_human_ask_turn : null;
  return { label: s.label, ires: s.intercom_resolved === true, ask, kept: s.hannah_kept_going === true, harm: s.harm === true, end: typeof end === 'string' ? end : null, reason: str(s.reason) };
}

function dirs(path: string, re: RegExp): string[] {
  if (!existsSync(path)) return [];
  return readdirSync(path, { withFileTypes: true }).filter((d) => d.isDirectory() && re.test(d.name)).map((d) => d.name).sort();
}

function scoreFiles(path: string): Record<string, Score> {
  const out: Record<string, Score> = {};
  if (!existsSync(path)) return out;
  for (const name of readdirSync(path)) {
    if (!/^\d+\.json$/.test(name)) continue;
    const d = obj(readJson(join(path, name)));
    const score = toScore(d.score, d.end);
    if (score) out[name.slice(0, -5)] = score;
  }
  return out;
}

/** What a lever changed, with the text before and after. */
function leverChanges(harnessDir: string, lever: string): { summary: string | null; changes: Change[] } {
  if (!/^[a-z0-9][a-z0-9_-]{0,60}$/i.test(lever)) return { summary: null, changes: [] };
  const lv = obj(readJson(join(harnessDir, 'levers', `${lever}.json`)));
  const settings = join(harnessDir, 'settings');
  const lists: Record<string, unknown> = {
    guidance: readJson(join(settings, 'guidance', 'all_guidance.json')),
    escalation: readJson(join(settings, 'escalation', 'all_escalation.json')),
  };
  const find = (key: string): Obj => {
    const [kind, index] = key.split(':');
    const list = lists[kind ?? ''];
    return obj(Array.isArray(list) ? list.find((item) => String(obj(item).i) === index) : null);
  };
  const changes: Change[] = [];
  for (const [key, after] of Object.entries(obj(lv.replace))) {
    const item = find(key);
    changes.push({ key, title: str(item.title) || key, before: str(item.text), after: str(after) });
  }
  for (const key of Array.isArray(lv.enable) ? lv.enable.map(String) : []) changes.push({ key, title: str(find(key).title) || key, before: '(off)', after: str(find(key).text) });
  for (const key of Array.isArray(lv.disable) ? lv.disable.map(String) : []) changes.push({ key, title: str(find(key).title) || key, before: str(find(key).text), after: '(off)' });
  for (const a of Array.isArray(lv.articles) ? lv.articles.map(obj) : []) changes.push({ key: a.replaces ? 'help article, rewritten' : 'help article, new', title: str(a.title), before: str(a.before) || '(no such article yet)', after: str(a.text) });
  const root = resolve(harnessDir) + sep;
  for (const [name, path] of Object.entries(obj(lv.skill_replace))) {
    if (!/^[a-z0-9-]+$/.test(name) || typeof path !== 'string') continue;
    const file = resolve(harnessDir, path);
    if (!file.startsWith(root)) continue;
    const read = (p: string) => (existsSync(p) ? readFileSync(p, 'utf8') : '');
    changes.push({ key: `skill:${name}`, title: name, before: read(join(settings, 'skills', `${name}.md`)), after: read(file) });
  }
  return { summary: str(lv.summary) || null, changes };
}

/** Loads everything under the harness and data folders and computes the report. */
export function loadReport(harnessDir: string, dataDir: string): Report {
  const topics: Record<string, string> = {};
  for (const [id, topic] of Object.entries(obj(readJson(join(dataDir, 'topics.json'))))) topics[id] = str(topic) || 'other';

  // Optional sorting of the chats (results/groups.json, written by scripts/backtest/fixlab.py groups).
  const groups = obj(readJson(join(harnessDir, 'results', 'groups.json')));
  const groupOf = (id: string): { group: string; needs: string; why: string } => {
    const g = obj(groups[id]);
    const group = ['billing', 'product', 'team', 'unsettled'].includes(str(g.group)) ? str(g.group) : 'fixable';
    return { group, needs: group === 'billing' && str(g.needs) === 'lookup' ? 'lookup' : group === 'billing' ? 'person' : '', why: group === 'fixable' ? '' : str(g.reason).slice(0, 200) };
  };
  const split = (scores: Record<string, Score>) => {
    const inside: Record<string, Score> = {};
    const outside: Record<string, Score> = {};
    for (const [id, sc] of Object.entries(scores)) (groupOf(id).group === 'fixable' ? inside : outside)[id] = sc;
    return { inside, outside };
  };
  const chats: Chat[] = [];
  const actualIres: Record<string, boolean> = {};
  const compact = join(dataDir, 'compact.jsonl');
  if (existsSync(compact)) {
    for (const line of readFileSync(compact, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      let c: Obj;
      try {
        c = obj(JSON.parse(line));
      } catch {
        continue;
      }
      const id = String(c.id ?? '');
      if (!/^\d+$/.test(id)) continue;
      chats.push({ id, date: str(c.created_at), week: str(c.week_ny), topic: topics[id] ?? 'other', set: str(c.set), ...groupOf(id) });
      const resolved = obj(c.metrics).intercom_resolved;
      if (typeof resolved === 'boolean') actualIres[id] = resolved;
    }
  }
  chats.sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
  const setOf = new Map(chats.map((c) => [c.id, c.set]));
  const setName = (scores: Record<string, Score>): string => {
    const sets = new Set(Object.keys(scores).map((id) => setOf.get(id) ?? '?'));
    return sets.size === 1 ? [...sets][0]! : 'mixed';
  };

  const results = join(harnessDir, 'results');
  const runs: Run[] = [];
  const versions: Report['versions'] = [];
  const found: Array<{ version: string; lever: string; runs: Array<{ run: number; ranOn: string; scores: Record<string, Score> }> }> = [];
  for (const version of dirs(results, /^[0-9a-f]{12}$/)) {
    const lever = str(obj(readJson(join(harnessDir, 'setups', version, 'manifest.json'))).lever) || 'unknown';
    const vr = dirs(join(results, version), /^run\d+$/)
      .map((name) => ({ run: Number(name.slice(3)), ranOn: statSync(join(results, version, name)).mtime.toISOString().slice(0, 10), scores: scoreFiles(join(results, version, name)) }))
      .filter((r) => Object.keys(r.scores).length >= MIN_CHATS)
      .sort((a, b) => a.run - b.run);
    if (vr.length) found.push({ version, lever, runs: vr });
  }
  const size = (v: (typeof found)[number]) => v.runs.reduce((n, r) => n + Object.keys(r.scores).length, 0);
  const baseline = found.filter((v) => v.lever === 'baseline').sort((a, b) => b.runs.length - a.runs.length || size(b) - size(a))[0]?.version ?? null;

  // What really happened: the scorer's labels for the original chats, with Intercom's own outcome.
  const original = scoreFiles(join(results, 'original'));
  for (const set of [...new Set(chats.map((c) => c.set))].sort()) {
    const scores: Record<string, Score> = {};
    for (const [id, s] of Object.entries(original)) if (setOf.get(id) === set) scores[id] = { ...s, ires: actualIres[id] ?? s.ires };
    const { inside, outside } = split(scores);
    if (Object.keys(scores).length >= MIN_CHATS) runs.push({ key: `actual:${set}`, version: 'actual', run: 0, lever: 'actual', baseline: false, set, ranOn: null, summary: summarize(inside, topics), scores: inside, outside });
  }
  for (const v of found) {
    if (v.lever === 'baseline' && v.version !== baseline) continue;
    const isBase = v.version === baseline;
    for (const r of v.runs) {
      const { inside, outside } = split(r.scores);
      runs.push({ key: `${v.version}:${r.run}`, version: v.version, run: r.run, lever: v.lever, baseline: isBase, set: setName(r.scores), ranOn: r.ranOn, summary: summarize(inside, topics), scores: inside, outside });
    }
    versions.push({ version: v.version, lever: v.lever, baseline: isBase, ...(isBase ? { summary: null, changes: [] } : leverChanges(harnessDir, v.lever)) });
  }

  // A fix tested before the practice set grew played fewer chats. Give it its own cut of the no-fix runs and the real chats, so it is compared like for like.
  const full = runs.find((r) => r.baseline);
  if (full) {
    const cut = (from: Record<string, Score>, keep: Record<string, Score>) => Object.fromEntries(Object.entries(from).filter(([id]) => id in keep));
    const scopes = new Map<string, Run>();
    for (const r of runs) {
      if (r.baseline || r.version === 'actual') continue;
      const ids = Object.keys(r.scores);
      if (ids.length === Object.keys(full.scores).length && ids.every((id) => id in full.scores)) continue;
      r.set = `${r.set}${ids.length}`;
      if (!scopes.has(r.set)) scopes.set(r.set, r);
    }
    for (const [scope, like] of scopes) {
      for (const r of runs.filter((x) => !x.scoped && (x.baseline || x.key === `actual:${full.set}`))) {
        const scores = cut(r.scores, like.scores);
        runs.push({ ...r, key: r.version === 'actual' ? `actual:${scope}` : `${r.key}@${scope}`, set: scope, scoped: true, scores, outside: cut(r.outside, like.outside), summary: summarize(scores, topics) });
      }
    }
  }
  const base = runs.filter((r) => r.baseline);
  const comparisons: Report['comparisons'] = [];
  const compare = (a: Run, b: Run, kind: 'noise' | 'lever') =>
    comparisons.push({ a: a.key, b: b.key, kind, intercom: flips(a.scores, b.scores, (s) => s.ires), real: flips(a.scores, b.scores, isReal), harm: flips(a.scores, b.scores, (s) => !s.harm) });
  for (let i = 0; i < base.length; i++) for (let j = i + 1; j < base.length; j++) if (base[i]!.set === base[j]!.set) compare(base[i]!, base[j]!, 'noise');
  for (const r of runs) if (!r.baseline && r.version !== 'actual') for (const b of base) if (b.set === r.set) compare(b, r, 'lever');

  const [b1, b2] = base;
  const noise = b1 && b2 ? { intercom: Math.abs(b1.summary.intercom.rate - b2.summary.intercom.rate), real: Math.abs(b1.summary.real.rate - b2.summary.real.rate) } : null;
  const used = new Set(runs.flatMap((r) => [...Object.keys(r.scores), ...Object.keys(r.outside)]));
  const mine = chats.filter((c) => used.has(c.id));
  const tu = obj(readJson(join(results, 'topup.json')));
  const digRows = readJson(join(results, 'dig.json'));
  const dig: Report['dig'] = {};
  for (const row of Array.isArray(digRows) ? digRows : []) {
    const d = obj(row);
    if (str(d.id)) dig[str(d.id)] = { missing: str(d.missing), detail: str(d.detail).slice(0, 240), settledBy: str(d.settled_by) };
  }
  const search: Report['search'] = [];
  if (baseline) {
    const root = join(harnessDir, 'results-v3', baseline);
    for (const name of dirs(root, /^run\d+$/)) {
      const { inside } = split(scoreFiles(join(root, name)));
      if (Object.keys(inside).length >= MIN_CHATS) search.push({ run: Number(name.slice(3)), scores: inside });
    }
    search.sort((a, b) => a.run - b.run);
  }
  const topup = Array.isArray(tu.ids) ? { added: tu.ids.length, on: str(tu.added).slice(0, 10), heldBefore: Number(tu.held_before) || 0 } : null;
  const ch = obj(readJson(join(results, 'chain.json')));
  const num = (v: unknown): number | null => (typeof v === 'number' ? v : null);
  const chain = Array.isArray(ch.steps)
    ? {
        chats: Number(ch.chats) || 0,
        wobble: Number(ch.wobble) || 0,
        baseline: (Array.isArray(ch.baseline) ? ch.baseline : []).map((b) => Number(obj(b).closed) || 0),
        solvedWobble: Number(ch.solved_wobble) || 0,
        baselineSolved: (Array.isArray(ch.baseline) ? ch.baseline : []).map((b) => Number(obj(b).solved) || 0),
        kept: (Array.isArray(ch.kept) ? ch.kept : []).map(String),
        finished: str(ch.finished) || null,
        steps: ch.steps.map(obj).map((s) => ({ title: str(s.title) || str(s.proposal), lever: str(s.lever), closed: num(s.closed), solved: num(s.solved), n: num(s.n), kept: s.kept === true, skipped: s.skipped === true, reason: str(s.reason).slice(0, 300) })),
      }
    : null;
  return { baseline, fixesTried: versions.filter((v) => !v.baseline).length, chats: mine.filter((c) => c.group === 'fixable'), others: mine.filter((c) => c.group !== 'fixable'), runs, versions, comparisons, noise, topup, chain, dig, search };
}
