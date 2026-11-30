// Hourly watch: is something spiking right now? Compares the last hours with the same hours of
// the week over the previous 8 weeks. Counts only, so it is cheap enough to run every hour.
import type { Db } from './db/schema.js';
import { CORPUS } from './ingest/aggregate.js';
import { poissonUpperTail } from './movers/score.js';
import type { Mail, MailConfig } from './notify.js';

export interface WatchParams {
  /** Hours looked at for an app-wide spike. */
  appHours: number;
  appMin: number;
  appRatio: number;
  /** Hours looked at for one theme. */
  themeHours: number;
  themeMin: number;
  themeMinShops: number;
  themeRatio: number;
  p: number;
  /** The same spike is not mailed again within this many hours. */
  quietHours: number;
  baselineWeeks: number;
}

export const WATCH_PARAMS: WatchParams = { appHours: 3, appMin: 8, appRatio: 3, themeHours: 24, themeMin: 5, themeMinShops: 4, themeRatio: 4, p: 0.001, quietHours: 12, baselineWeeks: 8 };

export interface Spike {
  key: string;
  app: string;
  appName: string;
  title: string;
  hours: number;
  n: number;
  shops: number;
  usual: number;
}

const C = CORPUS.replace(/\b(deleted|excluded|merchant_msg_count|week|kind)\b/g, 'c.$1');

export function findSpikes(db: Db, now: number, p: WatchParams = WATCH_PARAMS): Spike[] {
  const names = new Map((db.prepare('SELECT key, name FROM apps').all() as Array<{ key: string; name: string }>).map((a) => [a.key, a.name]));
  const out: Spike[] = [];
  const WEEK = 7 * 86400;
  const between = (sql: string, from: number, to: number, ...args: unknown[]) => db.prepare(sql).all(...args, from, to) as Array<{ k: string; n: number; shops: number }>;

  // ---- whole app: the last few hours against the same hours of the previous weeks ----
  const appSql = `SELECT c.app_key AS k, COUNT(*) AS n, COUNT(DISTINCT c.shop_key) AS shops FROM conversations c WHERE ${C} AND c.first_merchant_at > ? AND c.first_merchant_at <= ? GROUP BY c.app_key`;
  const appNow = between(appSql, now - p.appHours * 3600, now);
  const appPast = new Map<string, number>();
  for (let w = 1; w <= p.baselineWeeks; w++) for (const r of between(appSql, now - w * WEEK - p.appHours * 3600, now - w * WEEK)) appPast.set(r.k, (appPast.get(r.k) ?? 0) + r.n);
  for (const r of appNow) {
    const usual = (appPast.get(r.k) ?? 0) / p.baselineWeeks;
    if (r.n >= p.appMin && r.n >= p.appRatio * Math.max(usual, 1) && poissonUpperTail(r.n, Math.max(usual, 0.5)) <= p.p) {
      out.push({ key: `app:${r.k}`, app: r.k, appName: names.get(r.k) ?? r.k, title: 'All requests', hours: p.appHours, n: r.n, shops: r.shops, usual: Number(usual.toFixed(1)) });
    }
  }

  // ---- one theme: the last day against its daily average over the previous weeks ----
  const themeSql = `SELECT t.theme_id AS k, COUNT(*) AS n, COUNT(DISTINCT c.shop_key) AS shops FROM conversations c JOIN topics t ON t.id = c.topic_id WHERE ${C} AND t.theme_id IS NOT NULL AND c.first_merchant_at > ? AND c.first_merchant_at <= ? GROUP BY t.theme_id`;
  const themeNow = between(themeSql, now - p.themeHours * 3600, now);
  const past = new Map(between(themeSql, now - p.baselineWeeks * WEEK - p.themeHours * 3600, now - p.themeHours * 3600).map((r) => [String(r.k), r.n]));
  const theme = db.prepare('SELECT app_key AS app, title FROM themes WHERE id = ?');
  for (const r of themeNow) {
    const usual = ((past.get(String(r.k)) ?? 0) / (p.baselineWeeks * 7 * 24)) * p.themeHours;
    if (r.n < p.themeMin || r.shops < p.themeMinShops || r.n < p.themeRatio * Math.max(usual, 0.5) || poissonUpperTail(r.n, Math.max(usual, 0.25)) > p.p) continue;
    const meta = theme.get(Number(r.k)) as { app: string; title: string | null } | undefined;
    if (!meta?.title) continue;
    out.push({ key: `theme:${r.k}`, app: meta.app, appName: names.get(meta.app) ?? meta.app, title: meta.title, hours: p.themeHours, n: r.n, shops: r.shops, usual: Number(usual.toFixed(1)) });
  }
  return out;
}

/** Spikes that were not already mailed within the quiet period. */
export function unsentSpikes(db: Db, spikes: Spike[], now: number, p: WatchParams = WATCH_PARAMS): Spike[] {
  const recent = db.prepare('SELECT 1 FROM alerts_sent WHERE key = ? AND sent_at > ?');
  return spikes.filter((s) => !recent.get(s.key, now - p.quietHours * 3600));
}

/** Call only after the mail really went out, so a failed send is retried the next hour. */
export function markSent(db: Db, spikes: Spike[], now: number): void {
  const mark = db.prepare('INSERT OR IGNORE INTO alerts_sent (key, sent_at, detail) VALUES (?, ?, ?)');
  for (const s of spikes) mark.run(s.key, now, `${s.n} in ${s.hours}h, usual ${s.usual}`);
}

export function spikeMail(spikes: Spike[], config: MailConfig): Mail {
  const line = (s: Spike) => `${s.appName}, ${s.title}: ${s.n} requests from ${s.shops} shops in the last ${s.hours} hours. Usual for these hours: about ${s.usual}.`;
  const esc = (t: string) => t.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
  const first = spikes[0]!;
  return {
    subject: `ngram: spike in ${first.appName}${first.key.startsWith('theme') ? `, ${first.title}` : ''}${spikes.length > 1 ? ` and ${spikes.length - 1} more` : ''}`,
    text: [...spikes.map((s) => `- ${line(s)}`), '', ...(config.publicUrl ? [`Page: ${config.publicUrl}`] : [])].join('\n'),
    html: `<div style="font-family:-apple-system,Segoe UI,Roboto,sans-serif;font-size:15px;line-height:1.5;color:#1c2422"><h2 style="font-size:18px;margin:0 0 8px">More requests than usual right now</h2><ul style="padding-left:20px">${spikes.map((s) => `<li style="margin:6px 0">${esc(line(s))}</li>`).join('')}</ul>${config.publicUrl ? `<p><a href="${esc(config.publicUrl)}" style="color:#123b3a">Open the page</a></p>` : ''}</div>`,
  };
}
