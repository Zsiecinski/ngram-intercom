import Database from 'better-sqlite3';
import { chmodSync, mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import type { Db } from './db/schema.js';

export interface BackupResult {
  file: string;
  bytes: number;
  integrity: string;
  conversations: number;
  removed: string[];
}

const NAME_RE = /^ngram-\d{8}-\d{6}\.db$/;

/**
 * Writes a compact, consistent copy of the database with VACUUM INTO, verifies it, and removes
 * backups older than `keepDays`. Files are readable by the owner only.
 */
export function runBackup(db: Db, dir: string, keepDays = 14, now = new Date()): BackupResult {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stamp = now.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  const file = join(dir, `ngram-${stamp}.db`);
  db.prepare('VACUUM INTO ?').run(file);
  chmodSync(file, 0o600);

  const copy = new Database(file, { readonly: true });
  let integrity: string;
  let conversations: number;
  try {
    integrity = (copy.pragma('integrity_check', { simple: true }) as string) ?? 'unknown';
    conversations = (copy.prepare('SELECT COUNT(*) AS n FROM conversations').get() as { n: number }).n;
  } finally {
    copy.close();
  }
  if (integrity !== 'ok') throw new Error(`backup failed its integrity check: ${String(integrity).slice(0, 200)}`);

  const cutoff = now.getTime() - keepDays * 86400_000;
  const removed: string[] = [];
  for (const name of readdirSync(dir)) {
    if (!NAME_RE.test(name)) continue; // never touch files this job did not create
    const path = join(dir, name);
    if (path !== file && statSync(path).mtimeMs < cutoff) {
      unlinkSync(path);
      removed.push(name);
    }
  }
  return { file, bytes: statSync(file).size, integrity, conversations, removed };
}
