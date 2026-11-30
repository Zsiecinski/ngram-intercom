import { readFileSync } from 'node:fs';
import type { Db } from '../db/schema.js';

export interface AppRule {
  field: string;
  match: 'regex' | 'equals' | 'contains';
  pattern: string;
  app?: string;
  reason?: string;
}

export interface AppsConfig {
  apps: Array<{ key: string; name: string }>;
  exclude: AppRule[];
  rules: AppRule[];
}

/** The values app rules can look at. Kept on the conversation row so rules can be reapplied later. */
export interface AppRuleInput {
  brand: string | null;
  sourceUrl: string | null;
  tags: string[];
  finSourceTitle: string | null;
  contactApplication: string | null;
  teamAssigneeId: string | null;
  sourceSubject?: string | null;
}

const FIELDS: Record<string, (input: AppRuleInput) => string[]> = {
  'custom_attributes.Brand': (i) => (i.brand ? [i.brand] : []),
  'source.url': (i) => (i.sourceUrl ? [i.sourceUrl] : []),
  tags: (i) => i.tags,
  'ai_agent.source_title': (i) => (i.finSourceTitle ? [i.finSourceTitle] : []),
  'contact.Application': (i) => (i.contactApplication ? [i.contactApplication] : []),
  team_assignee_id: (i) => (i.teamAssigneeId && i.teamAssigneeId !== '0' ? [i.teamAssigneeId] : []),
  'source.subject': (i) => (i.sourceSubject ? [i.sourceSubject] : []),
};

interface Compiled {
  rule: AppRule;
  values: (input: AppRuleInput) => string[];
  test: (value: string) => boolean;
}

function compile(rule: AppRule): Compiled {
  const values = FIELDS[rule.field];
  if (!values) throw new Error(`apps.json: unknown field "${rule.field}" (known: ${Object.keys(FIELDS).join(', ')})`);
  let test: (value: string) => boolean;
  if (rule.match === 'regex') {
    const re = new RegExp(rule.pattern, 'i');
    test = (v) => re.test(v);
  } else if (rule.match === 'equals') {
    const want = rule.pattern.toLowerCase();
    test = (v) => v.toLowerCase() === want;
  } else if (rule.match === 'contains') {
    const want = rule.pattern.toLowerCase();
    test = (v) => v.toLowerCase().includes(want);
  } else {
    throw new Error(`apps.json: unknown match type "${String(rule.match)}"`);
  }
  return { rule, values, test };
}

export class AppMatcher {
  private readonly rules: Compiled[];
  private readonly excludes: Compiled[];
  readonly apps: Array<{ key: string; name: string }>;

  constructor(config: AppsConfig) {
    this.apps = config.apps;
    const keys = new Set(config.apps.map((a) => a.key));
    for (const rule of config.rules) {
      if (!rule.app || !keys.has(rule.app)) throw new Error(`apps.json: rule points at unknown app "${String(rule.app)}"`);
    }
    this.rules = config.rules.map(compile);
    this.excludes = (config.exclude ?? []).map(compile);
  }

  /** First matching rule wins. Falls back to "unknown". */
  match(input: AppRuleInput): string {
    for (const c of this.rules) {
      if (c.values(input).some(c.test)) return c.rule.app!;
    }
    return 'unknown';
  }

  /** Returns the reason a conversation is excluded from the corpus, or null. */
  excluded(input: AppRuleInput): string | null {
    for (const c of this.excludes) {
      if (c.values(input).some(c.test)) return c.rule.reason ?? `excluded by ${c.rule.field}`;
    }
    return null;
  }
}

export function loadAppsConfig(path = 'config/apps.json'): AppsConfig {
  const raw = JSON.parse(readFileSync(path, 'utf8')) as AppsConfig;
  return { apps: raw.apps ?? [], exclude: raw.exclude ?? [], rules: raw.rules ?? [] };
}

/** Mirrors config/apps.json into the apps and app_rules tables (the file is the source of truth). */
export function syncAppsToDb(db: Db, config: AppsConfig): void {
  db.transaction(() => {
    db.prepare('DELETE FROM apps').run();
    db.prepare('DELETE FROM app_rules').run();
    const app = db.prepare('INSERT INTO apps (key, name, sort) VALUES (?, ?, ?)');
    config.apps.forEach((a, i) => app.run(a.key, a.name, i));
    const rule = db.prepare('INSERT INTO app_rules (position, kind, field, match, pattern, app_key, reason) VALUES (?, ?, ?, ?, ?, ?, ?)');
    let position = 0;
    for (const r of config.exclude) rule.run(position++, 'exclude', r.field, r.match, r.pattern, null, r.reason ?? null);
    for (const r of config.rules) rule.run(position++, 'rule', r.field, r.match, r.pattern, r.app ?? null, null);
  })();
}
