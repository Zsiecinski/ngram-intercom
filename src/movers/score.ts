// Pure scoring for the "What's moving" feed. The formula is documented in docs/DECISIONS.md.
import { existsSync, readFileSync } from 'node:fs';

export interface MoversParams {
  /** Trailing weeks used as each gram's own history. */
  historyWeeks: number;
  /** Eligibility in the current week. */
  minConvs: number;
  minShops: number;
  /** Distinct shops divided by conversations must reach this, so one loud shop cannot carry a phrase. */
  minShopRatio: number;
  /** A gram above this share of all conversations over the trailing weeks is background language. */
  backgroundMaxShare: number;
  /** A gram whose share is this even across apps (coefficient of variation) is background language. */
  evenCv: number;
  evenMinShare: number;
  evenMinApps: number;
  evenMinAppVolume: number;
  /** Rising needs at least this robust z-score against its own history, and this smoothed lift. */
  zMin: number;
  /** Rising also needs the chance of seeing this many conversations, given its history, to be below this. */
  pMax: number;
  liftMin: number;
  /** Falling needs z below -zMin, lift below this, and enough history to fall from. */
  fallLiftMax: number;
  fallMinHistory: number;
  /** Falling needs the chance of a count this low, given its history, to be below this (exact Poisson). */
  fallPMax: number;
  /** A token in more than this share of a language's conversations is a function word. */
  functionWordShare: number;
  /** Conversations a language needs in an app over the trailing weeks before its phrases can rank. */
  langMinHistory: number;
  fallMinWeeks: number;
  /** New means at most this many conversations in the prior weeks. */
  newMaxPrior: number;
  /** Pseudo counts that keep tiny numbers from producing huge ratios. */
  liftPrior: number;
  basePriorConvs: number;
  basePriorVolume: number;
  /** Smallest spread allowed, as a share. */
  minSpread: number;
  /** When a longer gram keeps at least this share of a shorter gram's conversations, the shorter is dropped. */
  overlapRatio: number;
  listSize: number;
  hiddenSize: number;
  classifyTop: number;
}

export const DEFAULT_PARAMS: MoversParams = {
  historyWeeks: 12,
  minConvs: 5,
  minShops: 3,
  minShopRatio: 0.4,
  backgroundMaxShare: 0.05,
  evenCv: 0.25,
  evenMinShare: 0.01,
  evenMinApps: 3,
  evenMinAppVolume: 300,
  zMin: 3,
  pMax: 0.0001,
  liftMin: 1.5,
  fallLiftMax: 0.5,
  fallMinHistory: 20,
  fallPMax: 0.01,
  functionWordShare: 0.1,
  langMinHistory: 30,
  fallMinWeeks: 6,
  newMaxPrior: 1,
  liftPrior: 2,
  basePriorConvs: 0.5,
  basePriorVolume: 250,
  minSpread: 0.002,
  overlapRatio: 0.8,
  listSize: 40,
  hiddenSize: 200,
  classifyTop: 300,
};

/** Defaults, overridden by config/movers.json when present, then by explicit overrides. */
export function loadParams(path = 'config/movers.json', overrides: Partial<MoversParams> = {}): MoversParams {
  let file: Partial<MoversParams> = {};
  if (existsSync(path)) {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    file = Object.fromEntries(Object.entries(raw).filter(([k, v]) => k in DEFAULT_PARAMS && typeof v === 'number')) as Partial<MoversParams>;
  }
  return { ...DEFAULT_PARAMS, ...file, ...overrides };
}

export function median(values: number[]): number {
  if (values.length === 0) return 0;
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

export function quantile(values: number[], q: number): number {
  if (values.length === 0) return 0;
  const s = [...values].sort((a, b) => a - b);
  const pos = (s.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return s[lo]! + (s[hi]! - s[lo]!) * (pos - lo);
}

export interface GramInput {
  /** Conversations with the gram this week. */
  cur: number;
  /** Conversations in scope this week. */
  curTotal: number;
  /** Per trailing week, oldest first: conversations with the gram, and conversations in scope. */
  history: number[];
  historyTotals: number[];
}

export interface GramScore {
  curShare: number;
  baseShare: number;
  expected: number;
  lift: number;
  z: number;
  zDown: number;
  risingScore: number;
  fallingScore: number;
  historySum: number;
  historyWeeksPresent: number;
  /** Probability of at least `cur` conversations if the phrase were at its usual level (Poisson). */
  pValue: number;
}

const Z_CAP = 12;
const NORMAL_Q90 = 1.2816;

/**
 * Scores one gram against its own history.
 *
 * baseShare  pooled trailing share with a small prior
 * lift       (cur + k) / (expected + k), so 3 of 0 is not an infinite ratio
 * z          (curShare - median weekly share) / spread, where spread is the largest of the MAD,
 *            the gap from the median to the 90th percentile, and the binomial standard error at
 *            this week's volume. A gram that is routinely volatile has a wide spread and so a low z.
 */
export function scoreGram(input: GramInput, p: MoversParams): GramScore {
  const shares = input.history.map((c, i) => (input.historyTotals[i]! > 0 ? c / input.historyTotals[i]! : 0));
  const historySum = input.history.reduce((a, b) => a + b, 0);
  const volume = input.historyTotals.reduce((a, b) => a + b, 0);
  // The prior is capped at 5% of the real volume: a fixed 250 pseudo-conversations would swamp a
  // small language (72 German conversations in 12 weeks) and make every word look like a spike.
  const priorVolume = Math.min(p.basePriorVolume, volume * 0.05);
  const baseShare = (historySum + Math.min(p.basePriorConvs, priorVolume)) / (volume + priorVolume);
  const curShare = input.curTotal > 0 ? input.cur / input.curTotal : 0;
  const expected = baseShare * input.curTotal;
  const lift = (input.cur + p.liftPrior) / (expected + p.liftPrior);

  const med = median(shares);
  const mad = 1.4826 * median(shares.map((s) => Math.abs(s - med)));
  const se = input.curTotal > 0 ? Math.sqrt((baseShare * (1 - baseShare)) / input.curTotal) : 1;
  const up = Math.max(mad, (quantile(shares, 0.9) - med) / NORMAL_Q90, se, p.minSpread);
  const down = Math.max(mad, (med - quantile(shares, 0.1)) / NORMAL_Q90, se, p.minSpread);
  const z = (curShare - med) / up;
  const zDown = (curShare - med) / down;

  const gained = Math.max(0, input.cur - expected);
  const lost = Math.max(0, expected - input.cur);
  const risingScore = lift > 1 && z > 0 ? Math.min(z, Z_CAP) * Math.log2(lift) * Math.log(1 + gained) : 0;
  const fallingScore = lift < 1 && zDown < 0 ? Math.min(-zDown, Z_CAP) * Math.log2(1 / lift) * Math.log(1 + lost) : 0;
  return {
    curShare, baseShare, expected, lift, z, zDown, risingScore, fallingScore, historySum,
    pValue: poissonUpperTail(input.cur, expected),
    historyWeeksPresent: input.history.filter((c) => c > 0).length,
  };
}

/** Coefficient of variation of a gram's share across apps. Low means "the same everywhere". */
export function evenness(shares: number[]): number {
  if (shares.length === 0) return Infinity;
  const mean = shares.reduce((a, b) => a + b, 0) / shares.length;
  if (mean <= 0) return Infinity;
  const variance = shares.reduce((a, b) => a + (b - mean) ** 2, 0) / shares.length;
  return Math.sqrt(variance) / mean;
}

export function isSubGram(shorter: string, longer: string): boolean {
  if (shorter.length >= longer.length) return false;
  return ` ${longer} `.includes(` ${shorter} `);
}

export interface Collapsible {
  gram: string;
  cur: number;
  score: number;
}

/**
 * Overlap collapse. When a longer gram contains a shorter one:
 * - if the extra words are only stopwords ("the size chart" vs "size chart"), keep the shorter;
 * - else if their counts are nearly the same, keep the longer (it says more);
 * - otherwise keep both.
 */
export function collapseOverlaps<T extends Collapsible>(items: T[], stopwords: ReadonlySet<string>, ratio: number): { kept: T[]; dropped: Array<{ item: T; into: string }> } {
  const dropped = new Map<string, string>();
  const byLength = [...items].sort((a, b) => a.gram.length - b.gram.length);
  for (let i = 0; i < byLength.length; i++) {
    const shorter = byLength[i]!;
    for (let j = i + 1; j < byLength.length; j++) {
      const longer = byLength[j]!;
      if (dropped.has(longer.gram) || !isSubGram(shorter.gram, longer.gram)) continue;
      const shortTokens = shorter.gram.split(' ');
      const extra = longer.gram.split(' ').filter((t) => !shortTokens.includes(t));
      if (extra.length > 0 && extra.every((t) => stopwords.has(t))) {
        dropped.set(longer.gram, shorter.gram);
      } else if (!dropped.has(shorter.gram) && longer.cur >= ratio * shorter.cur) {
        dropped.set(shorter.gram, longer.gram);
      }
    }
  }
  return {
    kept: items.filter((it) => !dropped.has(it.gram)),
    dropped: items.filter((it) => dropped.has(it.gram)).map((item) => ({ item, into: dropped.get(item.gram)! })),
  };
}

/**
 * P(X >= k) for a Poisson variable with mean lambda. With tens of thousands of phrases tested each
 * week, a normal approximation lets too many small counts through: 5 conversations where 1 is
 * expected happens by chance about once in 200 phrases. The exact tail is strict where counts are small.
 */
export function poissonUpperTail(k: number, lambda: number): number {
  if (k <= 0) return 1;
  if (lambda <= 0) return 0;
  let term = Math.exp(-lambda);
  let below = term;
  for (let i = 1; i < k; i++) {
    term *= lambda / i;
    below += term;
  }
  return Math.max(0, 1 - below);
}

/** P(X <= k) for a Poisson variable with mean lambda: how likely a count this low is by chance. */
export function poissonLowerTail(k: number, lambda: number): number {
  if (lambda <= 0) return 1;
  let term = Math.exp(-lambda);
  let sum = term;
  for (let i = 1; i <= k; i++) {
    term *= lambda / i;
    sum += term;
  }
  return Math.min(1, sum);
}
