// Acceptance checks on real data. Prints counts and yes/no results only: never message text.
import type { Db } from './db/schema.js';
import { CORPUS } from './ingest/aggregate.js';
import { bodyToText, isAutoReply, normalizeLine, stripQuotedReplies, stripSignature } from './ingest/clean.js';
import { extractMerchantMessages, isMerchantAuthor } from './ingest/merchant.js';
import { hasUnredactedPii, redact } from './ingest/redact.js';
import type { SyncDeps } from './sync/runner.js';
import { fetchFullConversation } from './sync/fetch.js';

type Row = Record<string, unknown>;

/** Checks that need only the database. */
export function verifyLocal(db: Db): Row {
  const all = (sql: string, ...args: unknown[]) => db.prepare(sql).all(...args) as Row[];
  const one = (sql: string, ...args: unknown[]) => db.prepare(sql).get(...args) as Row;

  // Redaction scan over every stored message and every stored gram.
  const pii = { messagesScanned: 0, email: 0, phone: 0, gramsScanned: 0, gramEmail: 0, gramPhone: 0 };
  for (const m of db.prepare('SELECT text FROM messages').iterate() as IterableIterator<{ text: string }>) {
    pii.messagesScanned += 1;
    const hit = hasUnredactedPii(m.text);
    if (hit === 'email') pii.email += 1;
    else if (hit === 'phone') pii.phone += 1;
  }
  for (const g of db.prepare('SELECT DISTINCT gram FROM ngram_weekly').iterate() as IterableIterator<{ gram: string }>) {
    pii.gramsScanned += 1;
    const hit = hasUnredactedPii(g.gram);
    if (hit === 'email') pii.gramEmail += 1;
    else if (hit === 'phone') pii.gramPhone += 1;
  }

  return {
    totals: one(`SELECT COUNT(*) AS stored, SUM(CASE WHEN ${CORPUS} THEN 1 ELSE 0 END) AS corpus, SUM(deleted) AS deleted,
                        SUM(CASE WHEN excluded IS NOT NULL THEN 1 ELSE 0 END) AS excluded,
                        SUM(CASE WHEN merchant_msg_count = 0 THEN 1 ELSE 0 END) AS noMerchantText,
                        SUM(parts_truncated) AS partsTruncated FROM conversations`),
    messages: one('SELECT COUNT(*) AS messages, COUNT(DISTINCT id) AS distinctIds, SUM(is_dup) AS duplicatesMarked FROM messages'),
    ftsRows: one('SELECT (SELECT COUNT(*) FROM messages_fts) AS exact, (SELECT COUNT(*) FROM messages_fts_stem) AS stem'),
    shops: one(`SELECT COUNT(DISTINCT shop_id) AS shops, SUM(CASE WHEN shop_id IS NOT NULL THEN 1 ELSE 0 END) AS withShop, COUNT(*) AS conversations,
                       SUM(CASE WHEN plan IS NOT NULL THEN 1 ELSE 0 END) AS withPlan, SUM(CASE WHEN app_plan IS NOT NULL THEN 1 ELSE 0 END) AS withAppPlan
                FROM conversations WHERE ${CORPUS}`),
    byMonth: all(`SELECT substr(day, 1, 7) AS month, COUNT(*) AS conversations, COUNT(DISTINCT shop_key) AS shops FROM conversations WHERE ${CORPUS} GROUP BY month ORDER BY month`),
    byApp: all(`SELECT app_key AS app, COUNT(*) AS conversations, COUNT(DISTINCT shop_key) AS shops, SUM(merchant_msg_count) AS messages FROM conversations WHERE ${CORPUS} GROUP BY app_key ORDER BY conversations DESC`),
    bySegment: all(`SELECT segment, COUNT(*) AS conversations FROM conversations WHERE ${CORPUS} GROUP BY segment ORDER BY conversations DESC`),
    byLanguage: all(`SELECT COALESCE(language, '(none)') AS language, COUNT(*) AS conversations FROM conversations WHERE ${CORPUS} GROUP BY language ORDER BY conversations DESC LIMIT 8`),
    rated: one(`SELECT SUM(CASE WHEN rating IS NOT NULL THEN 1 ELSE 0 END) AS rated, ROUND(AVG(rating), 2) AS average FROM conversations WHERE ${CORPUS}`),
    ngrams: one('SELECT COUNT(*) AS rows, COUNT(DISTINCT gram) AS grams, COUNT(DISTINCT week) AS weeks FROM ngram_weekly'),
    boilerplate: one('SELECT SUM(is_boilerplate) AS flagged, COUNT(*) AS tracked FROM boilerplate_lines'),
    queue: all('SELECT status, COUNT(*) AS n FROM fetch_queue GROUP BY status'),
    piiScan: pii,
  };
}

const AGENT_LINE_MIN = 40;

/**
 * Spot check against Intercom: for random stored conversations, refetch and confirm that the stored
 * merchant messages are present, that no line written by an admin, bot or Fin is in the index, and
 * that nothing unredacted slipped through.
 */
export async function verifySpotCheck(deps: SyncDeps, sample = 20): Promise<Row> {
  const { db, client } = deps;
  const ids = (db.prepare(`SELECT id FROM conversations WHERE ${CORPUS} ORDER BY random() LIMIT ?`).all(sample) as Array<{ id: string }>).map((r) => r.id);
  const results: Row[] = [];
  for (const id of ids) {
    const { conv } = await fetchFullConversation(client, id);
    const stored = (db.prepare('SELECT text FROM messages WHERE conversation_id = ?').all(id) as Array<{ text: string }>).map((m) => m.text);
    const storedLines = new Set(stored.flatMap((t) => t.split('\n')).map((l) => normalizeLine(l)).filter((l) => l.length >= AGENT_LINE_MIN));
    const merchantLines = new Set(extractMerchantMessages(conv).messages.flatMap((m) => bodyToText(m.body).split('\n')).map((l) => normalizeLine(redact(l))).filter((l) => l.length >= AGENT_LINE_MIN));

    // Every line written by someone who is not the merchant.
    const agentLines = new Set<string>();
    const add = (body: string | null | undefined) => {
      for (const l of bodyToText(body).split('\n')) {
        const n = normalizeLine(redact(l));
        if (n.length >= AGENT_LINE_MIN) agentLines.add(n);
      }
    };
    if (!isMerchantAuthor(conv.source?.author)) add(conv.source?.body);
    let agentParts = 0;
    for (const part of conv.conversation_parts?.conversation_parts ?? []) {
      if (isMerchantAuthor(part.author) && (part.part_type === 'comment' || part.part_type === 'open')) continue;
      if (part.body) {
        agentParts += 1;
        add(part.body);
      }
    }
    // A leak is an agent line in the index that the merchant did not also write (for example by quoting it).
    let leaked = 0;
    let quotedByMerchant = 0;
    for (const line of agentLines) {
      if (!storedLines.has(line)) continue;
      if (merchantLines.has(line)) quotedByMerchant += 1;
      else leaked += 1;
    }
    results.push({
      storedMessages: stored.length,
      merchantTextPresent: stored.length > 0,
      agentPartsWithText: agentParts,
      agentLinesChecked: agentLines.size,
      agentLinesLeaked: leaked,
      agentLinesQuotedByMerchant: quotedByMerchant,
      unredacted: stored.map((t) => hasUnredactedPii(t)).find((x) => x !== null) ?? null,
    });
  }
  return {
    sampled: results.length,
    withMerchantText: results.filter((r) => r.merchantTextPresent).length,
    withAgentTextLeak: results.filter((r) => (r.agentLinesLeaked as number) > 0).length,
    withQuotedAgentLines: results.filter((r) => (r.agentLinesQuotedByMerchant as number) > 0).length,
    withUnredactedPii: results.filter((r) => r.unredacted !== null).length,
    agentLinesChecked: results.reduce((a, r) => a + (r.agentLinesChecked as number), 0),
    perConversation: results,
  };
}

/** Audits the auto-reply filter on live email conversations: how often it fires and on what shape of message. */
export async function verifyAutoReplies(deps: SyncDeps, sample = 150): Promise<Row> {
  const { db, client } = deps;
  const ids = (db.prepare("SELECT id FROM conversations WHERE deleted = 0 AND excluded IS NULL AND (source_type = 'email' OR channel = 'email') ORDER BY random() LIMIT ?").all(sample) as Array<{ id: string }>).map((r) => r.id);
  const stats = { conversations: ids.length, merchantMessages: 0, dropped: 0, droppedBySubject: 0, droppedIsSource: 0, droppedShort: 0, droppedLong: 0, conversationsLosingAllText: 0 };
  const length: Record<string, number> = { 'under 200': 0, '200 to 600': 0, '600 to 1500': 0, 'over 1500': 0 };
  const firstLineKinds: Record<string, number> = {};
  for (const id of ids) {
    const { conv } = await fetchFullConversation(client, id);
    const msgs = extractMerchantMessages(conv).messages;
    let kept = 0;
    for (const m of msgs) {
      stats.merchantMessages += 1;
      const text = stripSignature(stripQuotedReplies(bodyToText(m.body)));
      const subject = m.isSource ? conv.source?.subject : null;
      if (!isAutoReply(text, subject)) {
        kept += 1;
        continue;
      }
      stats.dropped += 1;
      if (isAutoReply('', subject)) stats.droppedBySubject += 1;
      if (m.isSource) stats.droppedIsSource += 1;
      const n = text.length;
      length[n < 200 ? 'under 200' : n < 600 ? '200 to 600' : n < 1500 ? '600 to 1500' : 'over 1500'] = (length[n < 200 ? 'under 200' : n < 600 ? '200 to 600' : n < 1500 ? '600 to 1500' : 'over 1500'] ?? 0) + 1;
      // Which rule family fired, by a coarse label (never the text itself).
      const kind = /out of (the )?office|on (vacation|holiday|leave)|away/i.test(text) ? 'out of office'
        : /received your|get back to you|within \d+|be in touch/i.test(text) ? 'we received your message'
        : /automat|do not reply|don't reply/i.test(text) ? 'automated notice'
        : /ticket|request|case/i.test(text) ? 'ticket acknowledgement'
        : 'subject or other';
      firstLineKinds[kind] = (firstLineKinds[kind] ?? 0) + 1;
    }
    if (msgs.length > 0 && kept === 0) stats.conversationsLosingAllText += 1;
  }
  return { ...stats, droppedShare: stats.merchantMessages ? Number((stats.dropped / stats.merchantMessages).toFixed(4)) : 0, droppedLength: length, droppedKind: firstLineKinds };
}
