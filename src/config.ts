import { INTERCOM_BASE_URLS, type IntercomRegion } from './intercom/constants.js';

export interface Config {
  intercomToken: string;
  intercomRegion: IntercomRegion;
  intercomBaseUrl: string;
  intercomAppId: string;
  hashSecret: string;
  anthropicApiKey: string | null;
  host: string;
  port: number;
  dataDir: string;
  logLevel: string;
  intercomRps: number;
  intercomConcurrency: number;
  retentionMonths: number;
  boilerplateMinConvs: number;
  boilerplateLongMinConvs: number;
  backgroundMaxShare: number;
  minDenominator: number;
  /** What may be sent to the Claude API: phrase strings only, or also capped redacted excerpts. */
  insightMode: 'phrases_only' | 'redacted_text';
  /** Fin replay backtest: harness folder, the redacted pull it replays, and the one login that may see results. */
  backtestDir: string;
  backtestDataDir: string;
  backtestUser: string;
}

type Env = Record<string, string | undefined>;

export class ConfigError extends Error {}

function num(env: Env, key: string, fallback: number, min: number, max: number): number {
  const raw = env[key];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new ConfigError(`${key} must be a number between ${min} and ${max}`);
  }
  return value;
}

function required(env: Env, key: string): string {
  const raw = env[key]?.trim();
  if (!raw || raw === 'changeme') throw new ConfigError(`${key} is not set`);
  return raw;
}

function region(env: Env): IntercomRegion {
  const raw = (env.INTERCOM_REGION ?? 'us').trim().toLowerCase();
  if (raw === 'us' || raw === 'eu' || raw === 'au') return raw;
  throw new ConfigError('INTERCOM_REGION must be one of us, eu, au');
}

function insightMode(env: Env): 'phrases_only' | 'redacted_text' {
  const raw = (env.INSIGHT_MODE ?? 'phrases_only').trim().toLowerCase();
  if (raw === 'phrases_only' || raw === 'redacted_text') return raw;
  throw new ConfigError('INSIGHT_MODE must be phrases_only or redacted_text');
}

/**
 * Reads all configuration from environment variables.
 * `requireSecrets: false` is for commands and tests that never call Intercom.
 */
export function loadConfig(env: Env = process.env, opts: { requireSecrets?: boolean } = {}): Config {
  const requireSecrets = opts.requireSecrets ?? true;
  const secret = (key: string): string => (requireSecrets ? required(env, key) : (env[key]?.trim() ?? ''));
  const intercomRegion = region(env);
  const anthropic = env.ANTHROPIC_API_KEY?.trim();
  return {
    intercomToken: secret('INTERCOM_TOKEN'),
    intercomRegion,
    intercomBaseUrl: INTERCOM_BASE_URLS[intercomRegion],
    intercomAppId: secret('INTERCOM_APP_ID'),
    hashSecret: secret('HASH_SECRET'),
    anthropicApiKey: anthropic ? anthropic : null,
    // Hard rule: the app only ever binds to loopback. HOST is not configurable beyond that.
    host: '127.0.0.1',
    port: num(env, 'PORT', 8791, 1, 65535),
    dataDir: env.DATA_DIR?.trim() || './data',
    logLevel: env.LOG_LEVEL?.trim() || 'info',
    intercomRps: num(env, 'INTERCOM_RPS', 8, 0.1, 100),
    intercomConcurrency: num(env, 'INTERCOM_CONCURRENCY', 4, 1, 32),
    retentionMonths: num(env, 'RETENTION_MONTHS', 13, 1, 60),
    boilerplateMinConvs: num(env, 'BOILERPLATE_MIN_CONVS', 25, 2, 100000),
    boilerplateLongMinConvs: num(env, 'BOILERPLATE_LONG_MIN_CONVS', 5, 2, 100000),
    backgroundMaxShare: num(env, 'BACKGROUND_MAX_SHARE', 0.05, 0.001, 1),
    minDenominator: num(env, 'MIN_DENOMINATOR', 20, 1, 100000),
    insightMode: insightMode(env),
    backtestDir: env.BACKTEST_DIR?.trim() || './data/backtest/harness',
    backtestDataDir: env.BACKTEST_DATA_DIR?.trim() || './data/backtest/data',
    backtestUser: env.BACKTEST_USER?.trim() || '',
  };
}
