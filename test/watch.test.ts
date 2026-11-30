import { describe, expect, it } from 'vitest';
import { markdownToHtml } from '../src/server/insights-routes.js';
import { findSpikes, markSent, spikeMail, unsentSpikes, WATCH_PARAMS } from '../src/watch.js';
import { DEMO_WEEK, seedDemo, seedDemoTopics } from './demo-seed.js';

describe('hourly watch', () => {
  it('flags an app whose last hours are far above the same hours of earlier weeks, once', () => {
    const db = seedDemo();
    seedDemoTopics(db);
    const quiet = Date.parse(`${DEMO_WEEK}T00:00:00Z`) / 1000 + 3 * 86400;
    // Pull 30 kiwi requests of the current week into the three hours before "now".
    const ids = (db.prepare("SELECT id FROM conversations WHERE app_key = 'kiwi' AND week = ? LIMIT 30").all(DEMO_WEEK) as Array<{ id: string }>).map((r) => r.id);
    const now = quiet + 86400;
    ids.forEach((id, i) => db.prepare('UPDATE conversations SET first_merchant_at = ? WHERE id = ?').run(now - 60 * (i + 1), id));
    const spikes = findSpikes(db, now, WATCH_PARAMS);
    const app = spikes.find((s) => s.key === 'app:kiwi')!;
    expect(app.n).toBeGreaterThanOrEqual(30);
    expect(app.usual).toBeLessThan(10);
    // Not marked until the mail went out: a failed send is retried the next hour.
    expect(unsentSpikes(db, spikes, now).length).toBe(spikes.length);
    expect(unsentSpikes(db, spikes, now + 3600).length).toBe(spikes.length);
    markSent(db, spikes, now);
    expect(unsentSpikes(db, spikes, now + 3600)).toEqual([]);
    expect(unsentSpikes(db, spikes, now + 13 * 3600).length).toBe(spikes.length);
    const mail = spikeMail([app], { to: 'a@example.com', from: 'b@example.com', smtpUrl: '', publicUrl: 'https://x.example' });
    expect(mail.subject).toContain('spike in');
    expect(mail.text).toContain('in the last 3 hours');
  });
});

describe('draft articles', () => {
  it('turns the draft Markdown into simple, escaped HTML', () => {
    expect(markdownToHtml('## Fix\nOpen the **theme editor**.\n\n1. Turn it on\n2. Save <now>\n\n- note')).toBe('<h2>Fix</h2><p>Open the <b>theme editor</b>.</p><ol><li>Turn it on</li><li>Save &lt;now&gt;</li></ol><ul><li>note</li></ul>');
  });
});
