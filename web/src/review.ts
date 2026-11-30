import type { Shell } from './main';
import { clear, h, LANGUAGE_NAMES, num, SEGMENT_NAMES, shortDate } from './ui';

interface Sample {
  id: string;
  date: string | null;
  app: string;
  segment: string;
  source: string | null;
  score: number | null;
  signals: string[];
  messages: number;
  length: number;
  snippet: string;
  intercomUrl: string;
}

interface TopicReview {
  coverage: { conversations: number; withTopic: number };
  topicCount: number;
  topics: Array<{
    id: number; app: string; size: number; cohesion: number | null; title: string | null; label: string | null; titleSource: string | null; firstWeek: string | null; lastWeek: string | null;
    phrases: Array<{ phrase: string; share: number }>;
    examples: Array<{ date: string; lang: string; closeness: number; picked: string; snippet: string; intercomUrl: string }>;
  }>;
}

interface Review {
  counts: Array<{ kind: string; n: number }>;
  weeks: Array<{ week: string; merchant_request: number; bulk_email: number; notification: number }>;
  bulk: Sample[];
  borderline: Sample[];
  notification: Sample[];
  unclear: Sample[];
  languages: Array<{ messageLang: string | null; conversationLang: string | null; length: number; snippet: string }>;
  unclearTotal: number;
}

const KIND_NAMES: Record<string, string> = {
  merchant_request: 'Merchant request',
  bulk_email: 'Bulk or marketing email',
  auto_reply: 'Auto-reply',
  notification: 'System notification',
  other: 'No merchant text',
};

/** A private page for checking the conversation kind detector against real, redacted examples. */
export async function renderReview(shell: Shell): Promise<void> {
  const { main, meta } = shell;
  const appName = (key: string) => meta.apps.find((a) => a.key === key)?.name ?? key;
  const body = h('div', {}, h('div', { class: 'muted' }, 'Loading samples...'));
  main.append(body);
  const res = await fetch('/api/review/kinds');
  const data = (await res.json()) as Review;
  clear(body);

  const again = h('button', { class: 'btn' }, 'Show 20 different ones');
  again.addEventListener('click', () => shell.go('/review', true));
  body.append(
    h('div', { class: 'pagehead' }, h('h1', {}, 'Review: what counts as a merchant request'), h('span', { class: 'sub' }, 'Random samples from the stored, redacted text. Nothing here has changed the feed yet.')),
    h('div', { class: 'bar' }, again),
  );

  // ---- topics: is the grouping coherent? ----
  const topicsRes = (await (await fetch('/api/review/topics')).json()) as TopicReview;
  if (topicsRes.topicCount > 0) {
    const card = h('section', { class: 'section', 'data-review': 'topics' }, h('header', {}, h('h2', {}, 'Topics: do these groups mean one thing?'), h('span', { class: 'count' }, `${topicsRes.topics.length} of ${num(topicsRes.topicCount)}`), h('span', { class: 'muted small' }, `${num(topicsRes.coverage.withTopic)} of ${num(topicsRes.coverage.conversations)} merchant requests have a topic. The 5 largest, then 10 at random. Each shows the 2 requests closest to the centre and 3 random members.`)));
    for (const t of topicsRes.topics) {
      const box = h('div', { class: 'topic' },
        h('div', { class: 'topic-title' }, t.title ?? '(no title)', t.label ? h('span', { class: `tag ${t.label}` }, t.label) : null),
        h('div', { class: 'topic-facts' }, h('span', {}, appName(t.app)), h('span', {}, `${num(t.size)} requests`), h('span', {}, `${t.firstWeek ?? ''} to ${t.lastWeek ?? ''}`), h('span', {}, `tightness ${(t.cohesion ?? 0).toFixed(2)}`)),
        h('div', { class: 'topic-phrases' }, ...t.phrases.map((p) => h('span', {}, `${p.phrase} ${Math.round(p.share * 100)}%`))),
      );
      for (const e of t.examples) {
        box.append(h('div', { class: 'match' }, h('div', { class: 'snippet' }, e.snippet), h('div', { class: 'meta' }, h('span', {}, e.date), h('span', {}, LANGUAGE_NAMES[e.lang] ?? e.lang), h('span', {}, e.picked), h('a', { href: e.intercomUrl, target: '_blank', rel: 'noopener noreferrer' }, 'Open in Intercom'))));
      }
      card.append(box);
    }
    body.append(card);
  }

  const counts = h('div', { class: 'card', style: 'margin-bottom:16px' }, h('h2', {}, 'All 12 months'));
  for (const c of data.counts) counts.append(h('div', { class: 'list-row' }, h('span', { class: 'grow' }, KIND_NAMES[c.kind] ?? c.kind), h('span', { class: 'num' }, num(c.n))));
  const weeks = h('table', { class: 'feed', style: 'margin-top:10px' }, h('thead', {}, h('tr', {}, h('th', {}, 'Week of'), h('th', { class: 'r' }, 'Merchant requests'), h('th', { class: 'r' }, 'Bulk email'), h('th', { class: 'r' }, 'Notifications'), h('th', { class: 'r' }, 'Bulk share'))));
  const tb = h('tbody');
  for (const w of data.weeks) {
    const total = w.merchant_request + w.bulk_email + w.notification;
    tb.append(h('tr', {}, h('td', {}, shortDate(w.week)), h('td', { class: 'r num' }, num(w.merchant_request)), h('td', { class: 'r num' }, num(w.bulk_email)), h('td', { class: 'r num' }, num(w.notification)), h('td', { class: 'r num' }, total ? `${((100 * w.bulk_email) / total).toFixed(0)}%` : '')));
  }
  weeks.append(tb);
  counts.append(h('details', {}, h('summary', { class: 'muted', style: 'cursor:pointer;margin-top:8px' }, 'Week by week'), h('div', { class: 'scroll' }, weeks)));

  const languageCheck = (rows: Review['languages']) => {
    const card = h('section', { class: 'section' }, h('header', {}, h('h2', {}, 'Language check'), h('span', { class: 'count' }, String(rows.length)), h('span', { class: 'muted small' }, 'Random messages, non-English first. Is the stored language right? Short messages inherit the conversation language.')));
    const table = h('table', { class: 'feed' }, h('thead', {}, h('tr', {}, h('th', {}, 'Message'), h('th', { style: 'width:90px' }, 'Message'), h('th', { style: 'width:110px' }, 'Conversation'), h('th', { class: 'r', style: 'width:70px' }, 'Chars'))));
    const tb = h('tbody');
    for (const r of rows) tb.append(h('tr', {}, h('td', {}, r.snippet), h('td', {}, LANGUAGE_NAMES[r.messageLang ?? ''] ?? r.messageLang ?? ''), h('td', {}, LANGUAGE_NAMES[r.conversationLang ?? ''] ?? r.conversationLang ?? ''), h('td', { class: 'r num' }, num(r.length))));
    table.append(tb);
    card.append(h('div', { class: 'scroll' }, table));
    return card;
  };
  body.append(counts);

  const section = (title: string, blurb: string, rows: Sample[]) => {
    const card = h('section', { class: 'section', 'data-review': title }, h('header', {}, h('h2', {}, title), h('span', { class: 'count' }, String(rows.length)), h('span', { class: 'muted small' }, blurb)));
    if (rows.length === 0) card.append(h('div', { class: 'empty' }, 'None.'));
    for (const r of rows) {
      card.append(
        h(
          'div',
          { class: 'match', style: 'padding:10px 14px' },
          h('div', { class: 'meta' }, h('span', {}, r.date ?? ''), h('span', {}, appName(r.app)), h('span', {}, SEGMENT_NAMES[r.segment] ?? r.segment), h('span', {}, `${num(r.messages)} merchant messages`), h('span', {}, `${num(r.length)} characters`), h('b', {}, `score ${r.score ?? 0}`)),
          h('div', { class: 'snippet' }, r.snippet, r.length > 420 ? ' ...' : ''),
          h('div', { class: 'muted small' }, r.signals.join(' · ')),
          h('a', { href: r.intercomUrl, target: '_blank', rel: 'noopener noreferrer' }, 'Open in Intercom'),
        ),
      );
    }
    return card;
  };
  body.append(
    section('Classified as bulk email', 'These would be removed from the feed, totals and outcome stats. They stay searchable behind a toggle.', data.bulk),
    section('Borderline, kept as merchant requests', 'Email that scored close to the threshold (5) but was kept.', data.borderline),
    section('Classified as system notifications', 'Also removed from the feed and totals.', data.notification),
    languageCheck(data.languages),
    section('Unclear: one unanswered email that asks us nothing', `${num(data.unclearTotal)} conversations in 12 months look like this and are currently kept. Are these merchants we never answered, or unsolicited mail?`, data.unclear),
  );
}
