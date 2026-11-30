import Database from 'better-sqlite3';
import { mkdtempSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { runBackup } from '../src/backup.js';
import { openDb } from '../src/db/schema.js';
import { processConversation, upsertConversation } from '../src/ingest/pipeline.js';
import { conv, ctx } from './fixtures.js';

const dir = mkdtempSync(join(tmpdir(), 'ngram-backup-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('backup', () => {
  it('writes a verified copy, restores cleanly, and rotates old backups only', () => {
    const live = join(dir, 'live.db');
    const db = openDb(live);
    upsertConversation(db, processConversation(conv({ sourceBody: 'please refund my last invoice' }), null, ctx()));
    const backups = join(dir, 'backups');

    const first = runBackup(db, backups, 14, new Date('2026-11-01T03:30:00Z'));
    expect(first.integrity).toBe('ok');
    expect(first.conversations).toBe(1);
    expect(first.file.endsWith('ngram-20261101-033000.db')).toBe(true);
    if (process.platform !== 'win32') expect(statSync(first.file).mode & 0o777).toBe(0o600);

    // Restore test: the copy opens on its own and full text search works.
    const restored = new Database(first.file, { readonly: true });
    expect(restored.pragma('integrity_check', { simple: true })).toBe('ok');
    expect(restored.prepare("SELECT COUNT(*) AS n FROM messages_fts WHERE messages_fts MATCH 'refund'").get()).toEqual({ n: 1 });
    restored.close();

    // An old backup and an unrelated file: only the old backup is rotated away.
    const old = join(backups, 'ngram-20261001-033000.db');
    writeFileSync(old, 'old');
    utimesSync(old, new Date('2026-10-01T03:30:00Z'), new Date('2026-10-01T03:30:00Z'));
    const other = join(backups, 'notes.txt');
    writeFileSync(other, 'keep me');
    utimesSync(other, new Date('2026-01-01T00:00:00Z'), new Date('2026-01-01T00:00:00Z'));
    const second = runBackup(db, backups, 14, new Date('2026-11-02T03:30:00Z'));
    expect(second.removed).toEqual(['ngram-20261001-033000.db']);
    expect(readdirSync(backups).sort()).toEqual(['ngram-20261101-033000.db', 'ngram-20261102-033000.db', 'notes.txt']);
    db.close();
  });
});
