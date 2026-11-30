// Email: the Monday brief and an alert when a nightly job fails. Mail goes through SMTP_URL
// (default: the mail service on this machine). The brief holds counts and theme-level summaries,
// never merchant text. Addresses come from the environment, not from the repository.
import nodemailer from 'nodemailer';
import type { Db } from './db/schema.js';
import type { Brief, InsightData } from './insights/build.js';

export interface MailConfig {
  to: string;
  from: string;
  smtpUrl: string;
  publicUrl: string;
}

export function mailConfig(env: Record<string, string | undefined> = process.env): MailConfig | null {
  const to = env.MAIL_TO?.trim();
  if (!to) return null;
  return {
    to,
    from: env.MAIL_FROM?.trim() || 'ngram <ngram@localhost>',
    smtpUrl: env.SMTP_URL?.trim() || 'smtp://127.0.0.1:25',
    publicUrl: (env.PUBLIC_URL?.trim() || '').replace(/\/+$/, ''),
  };
}

export interface Mail {
  subject: string;
  text: string;
  html: string;
}

export type SendFn = (config: MailConfig, mail: Mail) => Promise<string>;

export const sendMail: SendFn = async (config, mail) => {
  const local = /^smtp:\/\/(127\.0\.0\.1|localhost)/.test(config.smtpUrl);
  // The local mail service has no certificate worth checking; a remote one must have a valid one.
  const url = new URL(config.smtpUrl);
  const transport = local ? nodemailer.createTransport({ host: url.hostname, port: Number(url.port || 25), secure: false, ignoreTLS: true }) : nodemailer.createTransport(config.smtpUrl);
  const info = await transport.sendMail({ from: config.from, to: config.to, subject: mail.subject, text: mail.text, html: mail.html });
  return String(info.response ?? info.messageId ?? 'sent');
};

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const day = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const weekEnd = (week: string) => new Date(Date.parse(`${week}T00:00:00Z`) + 6 * 86400_000).toISOString().slice(0, 10);

function shell(title: string, body: string): string {
  return `<div style="font-family:-apple-system,Segoe UI,Roboto,sans-serif;font-size:15px;line-height:1.5;color:#1c2422;max-width:640px"><h2 style="font-size:18px;margin:0 0 4px">${esc(title)}</h2>${body}</div>`;
}

/** The weekly brief for all apps, with each shown insight's next step. */
export function briefMail(db: Db, week: string, config: MailConfig): Mail | null {
  const row = db.prepare("SELECT data_json FROM briefs WHERE week = ? AND app_key = 'all'").get(week) as { data_json: string } | undefined;
  if (!row) return null;
  const brief = JSON.parse(row.data_json) as Brief;
  const bullets = brief.written ?? brief.bullets;
  const expected = new Set((db.prepare('SELECT key FROM insight_expected').all() as Array<{ key: string }>).map((r) => r.key));
  const names = new Map((db.prepare('SELECT key, name FROM apps').all() as Array<{ key: string; name: string }>).map((a) => [a.key, a.name]));
  // The same 12 weeks as on the page.
  const since = new Date(Date.parse(`${week}T00:00:00Z`) - 12 * 7 * 86400_000).toISOString().slice(0, 10);
  const handled = new Set((db.prepare('SELECT key FROM insight_handled WHERE week >= ?').all(since) as Array<{ key: string }>).map((r) => r.key));
  const insights = (db.prepare("SELECT app_key, key, title, shops, data_json FROM insights WHERE week = ? AND status = 'shown' AND shops >= 5 ORDER BY impact DESC LIMIT 12").all(week) as Array<{ app_key: string; key: string; title: string; shops: number; data_json: string }>)
    .filter((r) => !handled.has(r.key) && !expected.has(r.key))
    .map((r) => ({ r, d: JSON.parse(r.data_json) as InsightData }))
    // Volume changes and "no action" items are in the bullets already; this list is things to do.
    .filter(({ d }) => d.level !== 'app' && d.action.key !== 'no_action')
    .map(({ r, d }) => {
      return { app: names.get(r.app_key) ?? r.app_key, tag: d.tag, title: r.title, step: d.written?.nextStep || d.action.text };
    })
    .slice(0, 8);
  const range = `${day(week)} to ${day(weekEnd(week))}`;
  const link = config.publicUrl ? `${config.publicUrl}/?week=${week}` : '';
  const text = [
    `This week in support, ${range}`, '',
    ...bullets.map((b) => `- ${b}`), '',
    ...(insights.length ? ['What to do:', ...insights.map((i) => `- ${i.title} (${i.app}): ${i.step}`), ''] : []),
    ...(link ? [`Full page: ${link}`] : []),
  ].join('\n');
  const html = shell(
    'This week in support',
    `<div style="color:#66716d;font-size:13px;margin-bottom:10px">${esc(range)}, ${brief.conversations} merchant requests from ${brief.shops} shops</div>` +
      `<ul style="padding-left:20px;margin:0 0 14px">${bullets.map((b) => `<li style="margin:6px 0">${esc(b)}</li>`).join('')}</ul>` +
      (insights.length ? `<h3 style="font-size:15px;margin:0 0 6px">What to do</h3><table style="border-collapse:collapse;font-size:14px">${insights.map((i) => `<tr><td style="padding:6px 10px 6px 0;vertical-align:top;border-top:1px solid #ddd5c6"><b>${esc(i.title)}</b><br><span style="color:#66716d;font-size:12px">${esc(i.app)}, ${esc(i.tag)}</span></td><td style="padding:6px 0;vertical-align:top;border-top:1px solid #ddd5c6">${esc(i.step)}</td></tr>`).join('')}</table>` : '') +
      (link ? `<p style="margin-top:14px"><a href="${esc(link)}" style="color:#123b3a">Open the full page</a></p>` : ''),
  );
  return { subject: `Support brief: ${range}`, text, html };
}

/** What went wrong last night: the recent job records, never message text. */
export function failureMail(db: Db, unit: string, config: MailConfig): Mail {
  const runs = db.prepare('SELECT kind, status, started_at, finished_at, error, stats_json FROM sync_runs ORDER BY id DESC LIMIT 6').all() as Array<{ kind: string; status: string; started_at: number; finished_at: number | null; error: string | null; stats_json: string | null }>;
  const lines = runs.map((r) => {
    const stats = r.stats_json ? (JSON.parse(r.stats_json) as { failed?: number; steps?: Record<string, { ok: boolean; error?: string }> }) : {};
    const steps = stats.steps ? Object.entries(stats.steps).filter(([, s]) => !s.ok).map(([name, s]) => `${name} failed: ${s.error ?? 'unknown'}`).join('; ') : '';
    return `${new Date(r.started_at * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC  ${r.kind}  ${r.status}${stats.failed ? `  ${stats.failed} conversations failed` : ''}${r.error ? `  ${r.error}` : ''}${steps ? `  ${steps}` : ''}`;
  });
  const text = [`The job "${unit}" did not finish cleanly.`, '', 'Most recent job records, newest first:', ...lines.map((l) => `  ${l}`), '', `Details on the server: journalctl -u ${unit} -n 100`, ...(config.publicUrl ? [`Page: ${config.publicUrl}`] : [])].join('\n');
  const html = shell('A nightly job failed', `<p>The job <b>${esc(unit)}</b> did not finish cleanly.</p><pre style="font-size:12px;background:#f6f2ea;padding:10px;border-radius:6px;white-space:pre-wrap">${esc(lines.join('\n'))}</pre><p style="color:#66716d;font-size:13px">Details on the server: journalctl -u ${esc(unit)} -n 100</p>`);
  return { subject: `ngram: ${unit} failed`, text, html };
}
