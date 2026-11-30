import { api, type Matches, qs } from './api';
import { clear, h, num, SEGMENT_NAMES } from './ui';

export interface MatchQuery {
  q: string;
  series: number;
  bucket: string;
  bucketKey: string | null;
  from: string;
  to: string;
  countBy?: string;
  apps?: string;
  app?: string | null;
  segments?: string;
  langs?: string;
  stem?: boolean;
  all?: boolean;
}

/** A paginated list of the conversations behind one point, with snippets and Intercom links. */
export function matchList(query: MatchQuery, appName: (key: string) => string): HTMLElement {
  const box = h('div', { class: 'matches', 'data-testid': 'matches' });
  let page = 1;
  const perPage = 15;

  async function load(): Promise<void> {
    clear(box);
    box.append(h('div', { class: 'muted' }, 'Loading conversations...'));
    let data: Matches;
    try {
      data = await api.matches(qs({ ...query, page, perPage }));
    } catch (err) {
      clear(box);
      box.append(h('div', { class: 'error' }, err instanceof Error ? err.message : 'Could not load conversations'));
      return;
    }
    clear(box);
    box.append(h('div', { class: 'muted small', 'data-testid': 'matches-total' }, `${num(data.total)} conversations from ${num(data.shops)} shops`));
    if (data.rows.length === 0) box.append(h('div', { class: 'empty' }, 'No conversations match.'));
    for (const row of data.rows) {
      const snippet = h('div', { class: 'snippet' });
      for (const part of row.snippet) snippet.append(part.hit ? h('mark', {}, part.text) : part.text);
      box.append(
        h(
          'div',
          { class: 'match' },
          h('div', { class: 'meta' }, h('span', {}, row.date), h('span', {}, appName(row.app)), h('span', {}, SEGMENT_NAMES[row.segment] ?? row.segment), row.rating ? h('span', {}, `CSAT ${row.rating}`) : null, row.shop ? h('span', {}, row.shop) : null),
          snippet,
          h('a', { href: row.intercomUrl, target: '_blank', rel: 'noopener noreferrer', 'data-testid': 'intercom-link' }, 'Open in Intercom'),
        ),
      );
    }
    const pages = Math.max(1, Math.ceil(data.total / perPage));
    if (pages > 1) {
      const prev = h('button', { class: 'btn', disabled: page <= 1 }, 'Previous');
      const next = h('button', { class: 'btn', disabled: page >= pages }, 'Next');
      prev.addEventListener('click', () => {
        page -= 1;
        void load();
      });
      next.addEventListener('click', () => {
        page += 1;
        void load();
      });
      box.append(h('div', { class: 'pager' }, prev, h('span', { class: 'muted small' }, `Page ${page} of ${pages}`), next));
    }
  }
  void load();
  return box;
}
