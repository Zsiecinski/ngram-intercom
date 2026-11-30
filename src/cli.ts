// Single entry point for the batch commands exposed as npm scripts.
// Each command is filled in by the phase that builds it.
import { loadConfig } from './config.js';
import { IntercomClient } from './intercom/client.js';
import { createLogger } from './logger.js';

const planned: Record<string, { phase: number; summary: string }> = {
  discover: { phase: 2, summary: 'sample real conversations and write docs/DISCOVERY.md' },
  'sync:backfill': { phase: 4, summary: 'backfill the last 12 months with checkpoints' },
  'sync:incremental': { phase: 5, summary: 'nightly incremental sync' },
  remap: { phase: 3, summary: 'reapply config/apps.json rules to stored conversations' },
  movers: { phase: 7, summary: 'score rising, new and falling phrases' },
  backup: { phase: 10, summary: 'VACUUM INTO a dated backup file' },
};

/** Live connectivity check. Prints only non-sensitive facts: no names, emails or message text. */
async function check(): Promise<number> {
  const config = loadConfig();
  const client = new IntercomClient({
    baseUrl: config.intercomBaseUrl,
    token: config.intercomToken,
    rps: config.intercomRps,
    concurrency: config.intercomConcurrency,
    logger: createLogger(config.logLevel),
  });
  const me = await client.me();
  const appId = me.app?.id_code ?? null;
  const since = Math.floor(Date.now() / 1000) - 365 * 24 * 3600;
  const page = await client.searchConversations({
    query: { field: 'created_at', operator: '>', value: since },
    pagination: { per_page: 1 },
    sort: { field: 'created_at', order: 'ascending' },
  });
  const first = page.conversations[0];
  const report = {
    ok: true,
    me_type: me.type ?? null,
    app_id_code: appId,
    app_id_matches_env: appId === config.intercomAppId,
    app_region: me.app?.region ?? null,
    conversations_last_365d: page.total_count ?? null,
    search_has_next_cursor: Boolean(page.pages?.next?.starting_after),
    search_item_has_parts: first ? 'conversation_parts' in first : null,
    search_item_keys: first ? Object.keys(first).sort() : [],
    calls: client.calls,
  };
  console.log(JSON.stringify(report, null, 2));
  return report.app_id_matches_env ? 0 : 1;
}

async function main(argv: string[]): Promise<number> {
  const name = argv[0];
  if (name === 'check') return check();
  if (name === 'discover') {
    const { discoverAnalyze, discoverFetch } = await import('./discover.js');
    const sub = argv[1] ?? 'all';
    if (sub === 'fetch' || sub === 'all') {
      const config = loadConfig();
      await discoverFetch(config, createLogger(config.logLevel));
    }
    if (sub === 'analyze' || sub === 'all') console.log(JSON.stringify(discoverAnalyze()));
    return 0;
  }
  if (!name || !(name in planned)) {
    console.error('Usage: tsx src/cli.ts <command>\n');
    console.error(`  ${'check'.padEnd(18)} live Intercom connectivity check`);
    for (const [key, c] of Object.entries(planned)) console.error(`  ${key.padEnd(18)} ${c.summary}`);
    return 2;
  }
  console.error(`${name}: not implemented yet (arrives in Phase ${planned[name]!.phase})`);
  return 1;
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    // Error messages from this codebase never contain tokens or message bodies.
    console.error(err instanceof Error ? `${err.name}: ${err.message}` : 'unknown error');
    process.exitCode = 1;
  },
);
