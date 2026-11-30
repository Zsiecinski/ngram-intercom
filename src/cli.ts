// Single entry point for the batch commands exposed as npm scripts.
// Each command is filled in by the phase that builds it.
const commands: Record<string, { phase: number; summary: string }> = {
  discover: { phase: 2, summary: 'sample real conversations and write docs/DISCOVERY.md' },
  'sync:backfill': { phase: 4, summary: 'backfill the last 12 months with checkpoints' },
  'sync:incremental': { phase: 5, summary: 'nightly incremental sync' },
  remap: { phase: 3, summary: 'reapply config/apps.json rules to stored conversations' },
  movers: { phase: 7, summary: 'score rising, new and falling phrases' },
  backup: { phase: 10, summary: 'VACUUM INTO a dated backup file' },
};

function main(argv: string[]): number {
  const name = argv[0];
  if (!name || !(name in commands)) {
    console.error('Usage: tsx src/cli.ts <command>\n');
    for (const [key, c] of Object.entries(commands)) console.error(`  ${key.padEnd(18)} ${c.summary}`);
    return 2;
  }
  const command = commands[name]!;
  console.error(`${name}: not implemented yet (arrives in Phase ${command.phase})`);
  return 1;
}

process.exitCode = main(process.argv.slice(2));
