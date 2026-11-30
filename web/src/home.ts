import { api, type Feed, type FeedRow, qs } from './api';
import type { Shell } from './main';
import { matchList } from './matches';
import { addDays, clear, h, LABEL_NAMES, LANGUAGE_NAMES, num, pct, pp, shortDate, sparkline } from './ui';

const SECTIONS: Array<{ key: 'watchlist' | 'rising' | 'new' | 'falling'; title: string; blurb: string; empty: string }> = [
  { key: 'watchlist', title: 'Watchlist', blurb: 'Pinned phrases, always shown', empty: 'Nothing pinned yet. Pin a phrase to keep an eye on it every week.' },
  { key: 'rising', title: 'Rising', blurb: 'Unusually high against their own last 12 weeks', empty: 'Nothing rose beyond its normal range this week.' },
  { key: 'new', title: 'New', blurb: 'Not seen in the 12 weeks before', empty: 'No new phrases this week.' },
  { key: 'falling', title: 'Falling', blurb: 'Well below their usual level', empty: 'Nothing dropped off this week.' },
];

export async function renderHome(shell: Shell, params: URLSearchParams): Promise<void> {
  const { meta, main } = shell;
  const state = { week: params.get('week') ?? '', app: params.get('app') ?? 'all', label: params.get('label') ?? '', lang: params.get('lang') ?? 'en' };
  const appName = (key: string) => meta.apps.find((a) => a.key === key)?.name ?? key;
  const update = (patch: Partial<typeof state>) => {
    Object.assign(state, patch);
    shell.go(`/${qs({ week: state.week === meta.lastCompleteWeek ? '' : state.week, app: state.app === 'all' ? '' : state.app, label: state.label, lang: state.lang === 'en' ? '' : state.lang })}`);
  };

  const body = h('div', {}, h('div', { class: 'muted' }, 'Loading the feed...'));
  main.append(body);
  let feed: Feed;
  try {
    feed = await api.movers({ week: state.week, app: state.app, label: state.label, lang: state.lang });
  } catch (err) {
    clear(body);
    body.append(h('div', { class: 'error' }, err instanceof Error ? err.message : 'Could not load the feed'));
    return;
  }
  clear(body);
  const scopeApp = feed.app === 'all' ? undefined : feed.app;

  // ---- heading and week picker ----
  const weekSelect = h('select', { 'aria-label': 'Week', 'data-testid': 'week-picker' });
  for (let i = 0; i < 26; i++) {
    const w = addDays(feed.lastCompleteWeek, -7 * i);
    weekSelect.append(h('option', { value: w, selected: w === feed.week }, `${shortDate(w)} to ${shortDate(addDays(w, 6))}${i === 0 ? ' (last complete week)' : ''}`));
  }
  weekSelect.addEventListener('change', () => update({ week: weekSelect.value }));
  const langSelect = h('select', { 'aria-label': 'Language', 'data-testid': 'lang-picker' });
  for (const code of [...new Set([...feed.langs, feed.lang])]) langSelect.append(h('option', { value: code, selected: code === feed.lang }, LANGUAGE_NAMES[code] ?? code));
  langSelect.addEventListener('change', () => update({ lang: langSelect.value }));
  const prev = h('button', { class: 'btn', title: 'Previous week' }, '←');
  const next = h('button', { class: 'btn', title: 'Next week', disabled: feed.week >= feed.lastCompleteWeek }, '→');
  prev.addEventListener('click', () => update({ week: addDays(feed.week, -7) }));
  next.addEventListener('click', () => update({ week: addDays(feed.week, 7) }));
  body.append(
    h('div', { class: 'pagehead' }, h('h1', {}, "What's moving"), h('span', { class: 'sub' }, `${num(feed.conversations)} merchant requests in ${feed.app === 'all' ? 'all apps' : appName(feed.app)}${feed.conversationsAllLanguages !== feed.conversations ? ` (${num(feed.conversationsAllLanguages)} across all languages)` : ''}`)),
    h('div', { class: 'bar' }, prev, weekSelect, next, langSelect, h('span', { class: 'muted small' }, feed.lang === 'en' ? 'English conversations only. Other languages have their own feed.' : `${LANGUAGE_NAMES[feed.lang] ?? feed.lang} conversations only.`)),
  );
  if (!feed.enoughHistory) {
    body.append(h('div', { class: 'card', style: 'margin-bottom:14px' }, `Not enough ${LANGUAGE_NAMES[feed.lang] ?? feed.lang} history here to tell a change from chance: ${num(feed.history)} conversations in the 12 weeks before. Nothing is ranked.`));
  }

  // ---- app tabs ----
  const tabs = h('div', { class: 'tabs', role: 'tablist' });
  for (const key of ['all', ...feed.apps]) {
    const tab = h('button', { class: key === feed.app ? 'on' : '', role: 'tab', 'data-app': key }, key === 'all' ? 'All' : appName(key));
    tab.addEventListener('click', () => update({ app: key }));
    tabs.append(tab);
  }
  body.append(tabs);

  // ---- label filter ----
  if (feed.labels.length > 0 || state.label) {
    const chips = h('div', { class: 'bar' }, h('span', { class: 'muted small' }, 'Topic'));
    for (const label of ['', ...new Set([...feed.labels, state.label].filter(Boolean))]) {
      const chip = h('button', { class: `chip${state.label === label ? ' on' : ''}` }, label === '' ? 'All' : (LABEL_NAMES[label] ?? label));
      chip.addEventListener('click', () => update({ label }));
      chips.append(chip);
    }
    body.append(chips);
  }

  // ---- conversations drawer ----
  let drawer: HTMLElement | null = null;
  const openConversations = (row: FeedRow) => {
    drawer?.remove();
    const close = h('button', { class: 'btn' }, 'Close');
    drawer = h(
      'aside',
      { class: 'drawer', 'data-testid': 'drawer' },
      h('header', {}, h('h2', {}, `"${row.gram}"`), close),
      h('div', { class: 'muted small' }, `${shortDate(feed.week)} to ${shortDate(feed.weekEnd)}, ${feed.app === 'all' ? 'all apps' : appName(feed.app)}`),
      matchList({ q: row.query, series: 0, bucket: 'week', bucketKey: feed.week, from: feed.week, to: feed.weekEnd, apps: scopeApp, langs: feed.lang }, appName),
    );
    close.addEventListener('click', () => drawer?.remove());
    document.body.append(drawer);
  };

  const chartHref = (row: FeedRow) => `/chart${qs({ q: row.query, apps: scopeApp, to: feed.weekEnd, langs: feed.lang })}`;
  const act = async (row: FeedRow, action: 'pin' | 'mute' | 'restore') => {
    await api.phrase(row.gram, action, { app: scopeApp, week: feed.week });
    shell.go(location.pathname + location.search, true);
  };
  const addToGroup = async (row: FeedRow) => {
    const { groups } = await api.groups();
    const hint = groups.length ? `Existing groups: ${groups.map((g) => g.name).join(', ')}` : 'No groups yet';
    const name = prompt(`Add "${row.gram}" to which term group?\n${hint}\nType an existing name or a new one (letters, digits, dash).`);
    if (!name) return;
    const key = name.trim().toLowerCase().replace(/^#/, '');
    const existing = groups.find((g) => g.name === key);
    try {
      await api.saveGroup(key, [...(existing?.terms ?? []), row.gram]);
      note.textContent = `Added to #${key}. Chart it with: #${key}`;
    } catch (err) {
      note.textContent = err instanceof Error ? err.message : 'Could not save the group';
    }
  };
  const note = h('div', { class: 'muted small', role: 'status', style: 'min-height:18px;margin-bottom:6px' });
  body.append(note);

  // ---- sections ----
  for (const section of SECTIONS) {
    const rows = feed.lists[section.key] ?? [];
    const card = h('section', { class: 'section', 'data-section': section.key }, h('header', {}, h('h2', {}, section.title), h('span', { class: 'count' }, `${rows.length}`), h('span', { class: 'muted small' }, section.blurb)));
    if (rows.length === 0) {
      card.append(h('div', { class: 'empty' }, section.empty));
    } else {
      const table = h(
        'table',
        { class: 'feed' },
        h('thead', {}, h('tr', {}, h('th', {}, 'Phrase'), h('th', {}, '12 weeks'), h('th', { class: 'r' }, 'This week'), h('th', { class: 'r' }, 'vs baseline'), h('th', { class: 'r' }, 'Shops'), h('th', { class: 'r opt' }, 'Fin escalated'), h('th', { class: 'r opt' }, 'CSAT'), h('th', {}, ''))),
      );
      const tbody = h('tbody');
      for (const row of rows) {
        const phrase = h('a', { class: 'phrase', href: chartHref(row), title: 'Open in chart view' }, row.gram);
        phrase.addEventListener('click', (e) => {
          if (e.metaKey || e.ctrlKey || e.shiftKey) return;
          e.preventDefault();
          shell.go(chartHref(row));
        });
        const change = row.change ?? null;
        const dir = change === null ? '' : change > 0 ? 'up' : change < 0 ? 'down' : '';
        const fin = row.finEscalation;
        const button = (text: string, title: string, fn: () => void, testid?: string) => {
          const b = h('button', { title, 'data-testid': testid }, text);
          b.addEventListener('click', fn);
          return b;
        };
        tbody.append(
          h(
            'tr',
            { 'data-gram': row.gram },
            h('td', {}, phrase, row.label ? h('span', { class: `tag ${row.label}` }, LABEL_NAMES[row.label] ?? row.label) : null),
            h('td', {}, sparkline(row.spark ?? [], dir === 'down' ? '#2d6a8a' : '#123b3a')),
            h('td', { class: 'r num' }, `${num(row.n)} of ${num(row.N)} `, h('span', { class: 'muted' }, `(${pct(row.share)})`)),
            h('td', { class: `r num ${dir}`, title: `Baseline share ${pct(row.baseShare)} over the 12 weeks before` }, pp(change)),
            h('td', { class: 'r num' }, num(row.shops)),
            h('td', { class: 'r num opt', title: fin ? `${fin.escalated} of ${fin.finConversations} Fin conversations. App baseline ${pct(fin.baselineRate, 0)}` : '' }, fin && fin.finConversations > 0 ? pct(fin.rate, 0) : '–'),
            h('td', { class: 'r num opt', title: row.csat ? `${row.csat.rated} ratings. App baseline ${num(row.csat.baselineAverage, 1)}` : '' }, row.csat && row.csat.rated > 0 ? num(row.csat.average, 1) : '–'),
            h(
              'td',
              { class: 'actions' },
              button('Chart', 'Open in chart view', () => shell.go(chartHref(row)), 'row-chart'),
              button('Conversations', 'View the conversations behind this number', () => openConversations(row), 'row-conversations'),
              row.status === 'pinned' ? button('Unpin', 'Remove from the watchlist', () => void act(row, 'restore'), 'row-unpin') : button('Pin', 'Always show in the watchlist', () => void act(row, 'pin'), 'row-pin'),
              button('Mute', 'Never show this phrase in the feed', () => void act(row, 'mute'), 'row-mute'),
              button('+ Group', 'Add to a term group', () => void addToGroup(row), 'row-group'),
            ),
          ),
        );
      }
      table.append(tbody);
      card.append(table);
    }
    body.append(card);
  }

  // ---- hidden as noise ----
  const hiddenBox = h('div', { class: 'hidden-list', hidden: true });
  const hiddenLink = h('button', { class: 'btn link', 'data-testid': 'hidden-link' }, `Hidden as noise (${feed.hiddenCount})`);
  hiddenLink.addEventListener('click', async () => {
    hiddenBox.hidden = !hiddenBox.hidden;
    if (hiddenBox.hidden || hiddenBox.childElementCount > 0) return;
    const { hidden } = await api.hidden({ app: scopeApp, week: feed.week, lang: feed.lang });
    if (hidden.length === 0) {
      hiddenBox.append(h('div', { class: 'empty' }, 'Nothing was hidden.'));
      return;
    }
    const table = h('table', {}, h('thead', {}, h('tr', {}, h('th', { style: 'text-align:left' }, 'Phrase'), h('th', { style: 'text-align:left' }, 'Why it was hidden'), h('th', { style: 'text-align:right' }, 'This week'), h('th', {}, ''))));
    const tbody = h('tbody');
    for (const row of hidden) {
      const restore = h('button', { class: 'btn', 'data-testid': 'restore' }, 'Restore');
      restore.addEventListener('click', () => void act(row, 'restore'));
      tbody.append(h('tr', { 'data-gram': row.gram }, h('td', {}, row.gram), h('td', { class: 'muted' }, row.reason ?? ''), h('td', { class: 'num', style: 'text-align:right' }, row.n === null || row.n === undefined ? '' : `${num(row.n)} conv, ${num(row.shops)} shops`), h('td', { style: 'text-align:right' }, restore)));
    }
    table.append(tbody);
    hiddenBox.append(table);
  });
  body.append(h('section', { class: 'section' }, h('header', {}, hiddenLink, h('span', { class: 'muted small' }, 'Phrases filtered out automatically or muted by you. One click brings any of them back.')), hiddenBox));
}
