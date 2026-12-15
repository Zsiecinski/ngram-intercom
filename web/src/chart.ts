import { LineChart } from 'echarts/charts';
import { DataZoomComponent, GridComponent, LegendComponent, MarkLineComponent, TooltipComponent } from 'echarts/components';
import * as echarts from 'echarts/core';
import { CanvasRenderer } from 'echarts/renderers';
import { api, type EventRow, type GroupSeries, qs, type SeriesResponse, type TermGroup } from './api';
import type { Shell } from './main';
import { matchList } from './matches';
import { addDays, clear, esc, h, LANGUAGE_NAMES, multiSelect, num, pct, SEGMENT_NAMES, shortDate } from './ui';

echarts.use([LineChart, GridComponent, TooltipComponent, LegendComponent, DataZoomComponent, MarkLineComponent, CanvasRenderer]);

const COLORS = ['#123b3a', '#c2571a', '#2d6a8a', '#8a5a00', '#7a3b69', '#4f7a28', '#b03a48', '#3f4a8a', '#00796b', '#6d4c41', '#5a6b00', '#455a64'];

interface State {
  q: string;
  from: string;
  to: string;
  bucket: string;
  metric: string;
  countBy: string;
  smooth: string;
  stem: boolean;
  all: boolean;
  apps: string[];
  split: boolean;
  segments: string[];
  langs: string[];
  sel: string;
  /** Theme and topic ids drawn as weekly lines. */
  themes: string[];
  topics: string[];
  /** Treat the query as a meaning to look for, not as words. */
  meaning: boolean;
}

function bucketOfDay(day: string, bucket: string): string {
  if (bucket === 'day') return day;
  if (bucket === 'month') return day.slice(0, 7);
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
}

export async function renderChart(shell: Shell, params: URLSearchParams): Promise<void> {
  const { meta, main } = shell;
  const list = (key: string) => (params.get(key) ?? '').split(',').filter(Boolean);
  const defaults = { to: meta.today, from: addDays(meta.today, -365) };
  const state: State = {
    q: params.get('q') ?? '',
    from: params.get('from') ?? defaults.from,
    to: params.get('to') ?? defaults.to,
    bucket: params.get('bucket') ?? 'week',
    metric: params.get('metric') ?? 'share',
    countBy: params.get('countBy') ?? 'conversations',
    smooth: params.get('smooth') ?? '0',
    stem: params.get('stem') === '1',
    all: params.get('all') === '1',
    apps: list('apps'),
    split: params.get('split') === '1',
    segments: list('segments'),
    langs: list('langs'),
    sel: params.get('sel') ?? '',
    themes: list('themes'),
    topics: list('topics'),
    meaning: params.get('meaning') === '1',
  };
  const hasGroups = state.themes.length + state.topics.length > 0;
  const appName = (key: string) => meta.apps.find((a) => a.key === key)?.name ?? key;

  /** Every piece of view state lives in the URL, so a copied link reproduces the view. */
  const urlFor = (s: State) =>
    `/chart${qs({
      q: s.q,
      from: s.from === defaults.from ? '' : s.from,
      to: s.to === defaults.to ? '' : s.to,
      bucket: s.bucket === 'week' ? '' : s.bucket,
      metric: s.metric === 'share' ? '' : s.metric,
      countBy: s.countBy === 'conversations' ? '' : s.countBy,
      smooth: s.smooth === '0' ? '' : s.smooth,
      stem: s.stem,
      all: s.all,
      apps: s.apps.join(','),
      split: s.split,
      segments: s.segments.join(','),
      langs: s.langs.join(','),
      themes: s.themes.join(','),
      topics: s.topics.join(','),
      meaning: s.meaning,
      sel: s.sel,
    })}`;
  const update = (patch: Partial<State>, keepSelection = false) => {
    Object.assign(state, patch);
    if (!keepSelection) state.sel = patch.sel ?? '';
    shell.go(urlFor(state));
  };
  const apiQuery = () =>
    qs({ q: state.q, from: state.from, to: state.to, bucket: state.bucket, metric: state.metric, countBy: state.countBy, smooth: state.smooth === '0' ? '' : state.smooth, stem: state.stem, all: state.all, apps: state.apps.join(','), split: state.split, segments: state.segments.join(','), langs: state.langs.join(',') });

  // ---- query box ----
  const input = h('input', { type: 'text', value: state.q, placeholder: 'charged twice + double charge + billed twice, refund', 'aria-label': 'Query', 'data-testid': 'query', autocomplete: 'off', spellcheck: false });
  const form = h('form', { class: 'querybox' }, input, h('button', { class: 'btn primary', type: 'submit' }, 'Run'));
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    update({ q: input.value.trim() });
  });
  main.append(
    h('div', { class: 'pagehead' }, h('h1', {}, 'Chart'), h('span', { class: 'sub' }, 'How often merchants say something, over time')),
    form,
    h(
      'div',
      { class: 'hint' },
      'Comma separates series. ', h('code', {}, 'a + b'), ' merges phrases into one line (either one). ', h('code', {}, 'a & b'), ' counts conversations that mention both, even in different messages. ', h('code', {}, '#group'), ' uses a saved term group. ', h('code', {}, 'refund*'), ' is a prefix. ',
      h('code', {}, 'a / b'), ' is a ratio. ', h('code', {}, 'phrase:kiwi'), ' limits a series to one app. ', h('code', {}, 'NEAR(refund charge, 8)'), ' finds words close together.',
    ),
  );

  // ---- controls ----
  const seg = (options: Array<[string, string]>, current: string, onPick: (value: string) => void, testid: string) => {
    const box = h('div', { class: 'seg', 'data-testid': testid });
    for (const [value, label] of options) {
      const b = h('button', { type: 'button', class: value === current ? 'on' : '', 'data-value': value }, label);
      b.addEventListener('click', () => onPick(value));
      box.append(b);
    }
    return box;
  };
  const from = h('input', { type: 'date', value: state.from, max: meta.today, 'aria-label': 'From' });
  const to = h('input', { type: 'date', value: state.to, max: meta.today, 'aria-label': 'To' });
  from.addEventListener('change', () => from.value && update({ from: from.value }));
  to.addEventListener('change', () => to.value && update({ to: to.value }));
  const smooth = h('select', { 'aria-label': 'Smoothing', 'data-testid': 'smooth' });
  for (const k of ['0', '1', '2', '3', '4']) smooth.append(h('option', { value: k, selected: state.smooth === k }, k === '0' ? 'No smoothing' : `Smoothing ${k}`));
  smooth.addEventListener('change', () => update({ smooth: smooth.value }, true));
  const stem = h('input', { type: 'checkbox', checked: state.stem, 'data-testid': 'stem' });
  stem.addEventListener('change', () => update({ stem: stem.checked }));
  const all = h('input', { type: 'checkbox', checked: state.all, 'data-testid': 'include-other' });
  all.addEventListener('change', () => update({ all: all.checked }));
  const split = h('input', { type: 'checkbox', checked: state.split, 'data-testid': 'split' });
  split.addEventListener('change', () => update({ split: split.checked }));
  const meaning = h('input', { type: 'checkbox', checked: state.meaning, 'data-testid': 'meaning' });
  meaning.addEventListener('change', () => update({ meaning: meaning.checked, bucket: 'week' }));
  const themePicker = h('select', { 'aria-label': 'Add a theme line', 'data-testid': 'theme-picker' }, h('option', { value: '' }, 'Add a theme line...'));
  themePicker.addEventListener('change', () => {
    const [kind, id] = themePicker.value.split(':');
    if (kind === 'theme' && id && !state.themes.includes(id)) update({ themes: [...state.themes, id], bucket: 'week' });
    if (kind === 'topic' && id && !state.topics.includes(id)) update({ topics: [...state.topics, id], bucket: 'week' });
  });
  void api.groupList({ app: state.apps.length === 1 ? state.apps[0] : '' }).then((g) => {
    for (const key of [...new Set(g.themes.map((t) => t.app))]) {
      const group = h('optgroup', { label: appName(key) });
      for (const t of g.themes.filter((x) => x.app === key).slice(0, 40)) group.append(h('option', { value: `theme:${t.id}` }, `${t.title} (${num(t.size)})`));
      themePicker.append(group);
    }
  }).catch(() => undefined);
  const csv = h('a', { class: 'btn', href: `/api/series${apiQuery()}&format=csv`, download: 'ngram-series.csv', 'data-testid': 'csv' }, 'Download CSV');
  main.append(
    h(
      'div',
      { class: 'bar' },
      h('label', { class: 'field' }, 'From', from),
      h('label', { class: 'field' }, 'To', to),
      seg([['day', 'Day'], ['week', 'Week'], ['month', 'Month']], state.bucket, (v) => update({ bucket: v }), 'bucket'),
      seg([['share', 'Share'], ['count', 'Count']], state.metric, (v) => update({ metric: v }, true), 'metric'),
      seg([['conversations', 'Conversations'], ['shops', 'Shops']], state.countBy, (v) => update({ countBy: v }, true), 'countby'),
      smooth,
      h('label', { class: 'check', title: 'Match word forms: charge, charged, charges' }, stem, 'Word forms'),
    ),
    h(
      'div',
      { class: 'bar' },
      multiSelect('Apps', meta.apps.filter((a) => a.conversations > 0).map((a) => ({ value: a.key, label: a.name })), state.apps, (v) => update({ apps: v })),
      h('label', { class: 'check' }, split, 'Split by app'),
      h('label', { class: 'check', title: 'Also count marketing email and system notifications that landed in the inbox' }, all, 'Include non-merchant email'),
      multiSelect('Outcome', meta.segments.map((s) => ({ value: s, label: SEGMENT_NAMES[s] ?? s })), state.segments, (v) => update({ segments: v })),
      multiSelect('Language', meta.languages.map((l) => ({ value: l.code, label: `${l.code} (${num(l.n)})` })), state.langs, (v) => update({ langs: v })),
      state.q && !state.meaning ? csv : null,
    ),
    h(
      'div',
      { class: 'bar' },
      h('label', { class: 'check', title: 'Find requests that mean the same as the query, whatever the wording or language. Runs on this server.' }, meaning, 'Search by meaning'),
      themePicker,
      ...[...state.themes.map((id) => ['themes', id] as const), ...state.topics.map((id) => ['topics', id] as const)].map(([kind, id]) => {
        const chip = h('button', { class: 'chip on', 'data-group': `${kind}:${id}`, title: 'Remove this line' }, `${kind === 'themes' ? 'Theme' : 'Topic'} ${id} ×`);
        chip.addEventListener('click', () => update({ [kind]: state[kind].filter((x) => x !== id) } as Partial<State>));
        return chip;
      }),
    ),
  );

  // On a phone the options fold away so the chart is the first thing under the query.
  const bars = [...main.querySelectorAll(':scope > .bar')];
  const active = state.apps.length + state.segments.length + state.langs.length + state.themes.length + state.topics.length + (state.meaning ? 1 : 0);
  main.append(h('details', { class: 'tool filters', open: window.innerWidth > 640, 'data-testid': 'filters' }, h('summary', {}, active ? `Filters and options (${active} on)` : 'Filters and options'), h('div', { class: 'body' }, ...bars)));

  // ---- layout ----
  const chartEl = h('div', { id: 'chart', 'data-testid': 'chart' });
  const side = h('div', { class: 'side' });
  const layout = h('div', { class: 'layout' }, h('div', {}, h('div', { class: 'chartcard' }, chartEl)), side);
  const tools = h('div');
  main.append(layout, tools);

  const [eventsRes, groupsRes] = await Promise.all([api.events(), api.groups()]);
  renderTools(tools, eventsRes.events, eventsRes.kinds, groupsRes.groups, meta.apps.map((a) => ({ value: a.key, label: a.name })), () => shell.go(location.pathname + location.search, true));

  if (!state.q && !hasGroups) {
    chartEl.style.height = 'auto';
    chartEl.append(h('div', { class: 'empty' }, 'Type a word or phrase above and press Enter. Try: refund, cancel'));
    side.append(h('div', { class: 'card' }, h('h2', {}, 'Saved term groups'), groupsRes.groups.length ? h('div', {}, ...groupsRes.groups.map((g) => h('div', { class: 'list-row' }, h('span', { class: 'grow' }, `#${g.name}`), h('span', { class: 'muted small' }, `${g.terms.length} terms`)))) : h('div', { class: 'muted' }, 'None yet. Add one below.')));
    return;
  }

  let data: SeriesResponse;
  /** Lines that come from themes, topics or meaning search: weekly counts without outcome stats. */
  const plain = new Map<string, string>();
  let related: GroupSeries['related'] = [];
  let meaningNote = '';
  try {
    data = state.q && !state.meaning ? await api.series(apiQuery()) : { buckets: [], bucket: 'week', metric: state.metric as 'share' | 'count', countBy: 'conversations', series: [], minDenominator: meta.minDenominator };
    const extras: GroupSeries[] = [];
    if (state.meaning && state.q) {
      const m = await api.meaningSeries(qs({ q: state.q, from: state.from, to: state.to, apps: state.apps.join(',') }));
      related = m.related ?? [];
      meaningNote = m.note ?? '';
      extras.push(m);
    }
    if (hasGroups) extras.push(await api.groupSeries(qs({ themes: state.themes.join(','), topics: state.topics.join(','), from: state.from, to: state.to })));
    if (extras.length && data.bucket !== 'week') {
      layout.before(h('div', { class: 'error' }, 'Theme, topic and meaning lines are weekly. Switch the chart to Week to see them.'));
    } else {
      for (const extra of extras) {
        if (data.buckets.length === 0) data.buckets = extra.weeks;
        for (const g of extra.series) {
          const at = new Map(extra.weeks.map((w, i) => [w, g.points[i]!]));
          const points = data.buckets.map((b) => {
            const p = at.get(b) ?? { n: 0, N: 0, shops: 0 };
            const value = data.metric === 'share' ? (p.N > 0 ? p.n / p.N : null) : p.n;
            return { n: p.n, N: p.N, value, raw: value };
          });
          const zero = { rate: null, escalated: 0, finConversations: 0, baselineRate: null };
          plain.set(g.key, g.kind);
          data.series.push({ key: g.key, label: g.app ? `${g.label} [${appName(g.app)}]` : g.label, kind: 'terms', app: g.app || null, terms: [], points, total: { n: points.reduce((x, p) => x + p.n, 0), N: points.reduce((x, p) => x + p.N, 0) }, stats: { conversations: 0, finEscalation: zero, csat: { average: null, rated: 0, baselineAverage: null, baselineRated: 0 } } });
        }
      }
    }
  } catch (err) {
    layout.before(h('div', { class: 'error', 'data-testid': 'error' }, err instanceof Error ? err.message : 'Query failed'));
    chartEl.style.height = '60px';
    return;
  }

  // ---- chart ----
  const isShare = data.metric === 'share';
  const unit = data.countBy === 'shops' ? 'shops' : 'conversations';
  const fmt = (s: SeriesResponse['series'][number], v: number | null) => (v === null ? '–' : s.kind === 'ratio' ? num(v, 2) : isShare ? pct(v, 2) : num(v, state.smooth === '0' ? 0 : 1));
  const events = eventsRes.events.filter((e) => e.date >= state.from && e.date <= state.to && (!e.app || state.apps.length === 0 || state.apps.includes(e.app)));
  const chart = echarts.init(chartEl);
  chart.setOption({
    color: COLORS,
    animation: false,
    grid: { left: 56, right: 24, top: 44, bottom: 72 },
    legend: { type: 'scroll', top: 6, left: 8, right: 8, textStyle: { color: '#1c2422' } },
    tooltip: {
      trigger: 'axis',
      confine: true,
      formatter: (items: unknown) => {
        const arr = items as Array<{ dataIndex: number; seriesIndex: number; marker: string }>;
        if (!arr.length) return '';
        const i = arr[0]!.dataIndex;
        const head = `<b>${esc(data.bucket === 'week' ? `Week of ${shortDate(data.buckets[i]!)}` : shortDate(data.buckets[i]!))}</b>`;
        const lines = arr.map((it) => {
          const s = data.series[it.seriesIndex]!;
          const p = s.points[i]!;
          const thin = s.kind !== 'ratio' && p.N < data.minDenominator ? ' <i>(low volume)</i>' : '';
          const frac = s.kind === 'ratio' ? `${num(p.n)} / ${num(p.N)}` : `${num(p.n)} of ${num(p.N)} ${unit}`;
          return `${it.marker}${esc(s.label)}: <b>${fmt(s, p.value)}</b> <span style="color:#66716d">${frac}</span>${thin}`;
        });
        return [head, ...lines].join('<br/>');
      },
    },
    xAxis: { type: 'category', data: data.buckets, boundaryGap: false, axisLabel: { formatter: (v: string) => shortDate(v), color: '#66716d' }, axisLine: { lineStyle: { color: '#ddd5c6' } } },
    yAxis: { type: 'value', min: 0, axisLabel: { formatter: (v: number) => (isShare && data.series.every((s) => s.kind !== 'ratio') ? `${(v * 100).toFixed(v < 0.1 ? 1 : 0)}%` : num(v, v < 10 && !Number.isInteger(v) ? 1 : 0)), color: '#66716d' }, splitLine: { lineStyle: { color: '#ece6da' } } },
    dataZoom: [{ type: 'inside' }, { type: 'slider', height: 22, bottom: 14, borderColor: '#ddd5c6', fillerColor: 'rgba(18,59,58,0.12)' }],
    series: data.series.map((s, index) => ({
      name: s.label,
      type: 'line',
      symbol: 'circle',
      symbolSize: 6,
      showSymbol: data.buckets.length <= 80,
      connectNulls: false,
      lineStyle: { width: 2 },
      emphasis: { focus: 'series' },
      // Buckets with too few conversations to trust are drawn faded.
      data: s.points.map((p) => ({ value: p.value, itemStyle: s.kind !== 'ratio' && p.N < data.minDenominator ? { opacity: 0.25 } : undefined })),
      markLine:
        index === 0 && events.length
          ? {
              silent: true,
              symbol: 'none',
              lineStyle: { color: '#8a5a00', type: 'dashed', width: 1 },
              label: { formatter: (m: { name: string }) => m.name, color: '#8a5a00', fontSize: 11, position: 'insideEndTop' },
              data: events.map((e) => ({ name: e.label, xAxis: bucketOfDay(e.date, data.bucket) })),
            }
          : undefined,
    })),
  });
  // The column narrows when the conversations panel opens: keep the canvas the size of its box.
  new ResizeObserver(() => chart.resize()).observe(chartEl);
  (window as unknown as { __chart?: unknown }).__chart = chart; // lets the UI smoke test click a data point
  chart.on('click', (p: { componentType?: string; seriesIndex?: number; dataIndex?: number }) => {
    if (p.componentType !== 'series' || p.seriesIndex === undefined || p.dataIndex === undefined) return;
    update({ sel: `${p.seriesIndex}|${data.buckets[p.dataIndex]}` });
  });

  // ---- outcome stats ----
  const stats = h('div', { class: 'card', 'data-testid': 'stats' }, h('h2', {}, 'Outcomes for the period'));
  data.series.forEach((s, i) => {
    if (plain.has(s.key)) {
      stats.append(h('div', { class: 'stat' }, h('div', { class: 'name' }, h('span', { class: 'dot', style: `background:${COLORS[i % COLORS.length]}` }), s.label), h('dl', {}, h('dt', {}, 'Requests in the period'), h('dd', { class: 'num' }, `${num(s.total.n)} of ${num(s.total.N)} (${pct(s.total.N ? s.total.n / s.total.N : null, 1)})`))));
      return;
    }
    const fin = s.stats.finEscalation;
    const cs = s.stats.csat;
    stats.append(
      h(
        'div',
        { class: 'stat' },
        h('div', { class: 'name' }, h('span', { class: 'dot', style: `background:${COLORS[i % COLORS.length]}` }), s.label),
        h(
          'dl',
          {},
          h('dt', {}, s.kind === 'ratio' ? 'Matches' : `Matching ${unit}`), h('dd', { class: 'num' }, s.kind === 'ratio' ? `${num(s.total.n)} / ${num(s.total.N)}` : `${num(s.total.n)} of ${num(s.total.N)} (${pct(s.total.N ? s.total.n / s.total.N : null, 2)})`),
          h('dt', {}, 'Fin escalation'), h('dd', { class: 'num', title: `${fin.escalated} of ${fin.finConversations} conversations where Fin took part` }, `${fin.finConversations ? pct(fin.rate, 0) : '–'} `, h('span', { class: 'muted' }, `vs ${pct(fin.baselineRate, 0)}`)),
          h('dt', {}, 'Average CSAT'), h('dd', { class: 'num', title: `${cs.rated} ratings` }, `${cs.rated ? num(cs.average, 1) : '–'} `, h('span', { class: 'muted' }, `vs ${cs.baselineRated ? num(cs.baselineAverage, 1) : '–'}`)),
        ),
      ),
    );
  });
  stats.append(h('div', { class: 'muted small', style: 'margin-top:8px' }, `"vs" is the baseline for ${state.apps.length ? state.apps.map(appName).join(', ') : 'all apps'} in the same period. Faded points have fewer than ${data.minDenominator} ${unit} in the bucket. Click a point to see its conversations.`));
  side.append(stats);
  if (meaningNote) stats.append(h('div', { class: 'muted small', style: 'margin-top:6px' }, meaningNote));
  if (related && related.length > 0) {
    const box = h('div', { class: 'card', 'data-testid': 'related' }, h('h2', {}, 'Closest themes and topics'));
    for (const r of related) {
      const addLine = h('button', { class: 'btn link' }, 'Add line');
      addLine.addEventListener('click', () => update(r.kind === 'theme' ? { themes: [...new Set([...state.themes, String(r.id)])] } : { topics: [...new Set([...state.topics, String(r.id)])] }));
      box.append(h('div', { class: 'list-row' }, h('span', { class: 'grow' }, r.title, h('span', { class: 'muted small' }, ` ${r.kind}, ${appName(r.app)}`)), addLine));
    }
    side.append(box);
  }

  // ---- matches panel for the selected point ----
  if (state.sel) {
    const [indexText, bucketKey] = state.sel.split('|');
    const index = Number(indexText);
    const s = data.series[index];
    if (s && bucketKey) {
      layout.classList.add('with-panel');
      // With split by app, each chart line maps back to (query series, app).
      const perQuery = state.split ? data.series.map((x) => x.label.replace(/ \[[^\]]+\]$/, '')) : [];
      const querySeries = state.split ? [...new Set(perQuery)].indexOf(perQuery[index]!) : index;
      const close = h('button', { class: 'btn' }, 'Close');
      close.addEventListener('click', () => update({ sel: '' }));
      const point = s.points[data.buckets.indexOf(bucketKey)];
      const plainKind = plain.get(s.key);
      const plainList = h('div', { class: 'matches', 'data-testid': 'matches' });
      if (plainKind) {
        const load = plainKind === 'meaning' ? api.meaningConversations(qs({ q: state.q, from: state.from, to: state.to, apps: state.apps.join(','), week: bucketKey })) : api.groupConversations(qs({ key: s.key, week: bucketKey }));
        void load.then((res) => {
          plainList.append(h('div', { class: 'muted small', 'data-testid': 'matches-total' }, `${num(res.total)} conversations from ${num(res.shops)} shops`));
          for (const row of res.rows) plainList.append(h('div', { class: 'match' }, h('div', { class: 'snippet' }, row.snippet), h('div', { class: 'meta' }, h('span', {}, row.date), h('span', {}, SEGMENT_NAMES[row.segment] ?? row.segment), row.lang !== 'en' ? h('span', {}, LANGUAGE_NAMES[row.lang] ?? row.lang) : null, h('a', { href: row.intercomUrl, target: '_blank', rel: 'noopener noreferrer' }, 'Open in Intercom'))));
        }).catch((err: unknown) => plainList.append(h('div', { class: 'error' }, err instanceof Error ? err.message : 'Could not load conversations')));
      }
      side.prepend(
        h(
          'div',
          { class: 'card', 'data-testid': 'panel' },
          h('div', { style: 'display:flex;justify-content:space-between;gap:8px;align-items:baseline' }, h('h2', {}, s.label), close),
          h('div', { class: 'muted small', style: 'margin-bottom:6px' }, `${data.bucket === 'week' ? `Week of ${shortDate(bucketKey)}` : shortDate(bucketKey)}${point ? `: ${num(point.n)} of ${num(point.N)} ${unit}` : ''}`),
          plainKind ? plainList : matchList(
            { q: state.q, series: Math.max(0, querySeries), bucket: state.bucket, bucketKey, from: state.from, to: state.to, apps: state.apps.join(','), app: state.split ? s.app : null, segments: state.segments.join(','), langs: state.langs.join(','), stem: state.stem, all: state.all },
            appName,
          ),
        ),
      );
    }
  }
}

function renderTools(root: HTMLElement, events: EventRow[], kinds: string[], groups: TermGroup[], apps: Array<{ value: string; label: string }>, reload: () => void): void {
  clear(root);
  const message = h('div', { class: 'error', hidden: true });
  const fail = (err: unknown) => {
    message.hidden = false;
    message.textContent = err instanceof Error ? err.message : 'Something went wrong';
  };

  // ---- events ----
  const date = h('input', { type: 'date', 'aria-label': 'Event date', 'data-testid': 'event-date' });
  const label = h('input', { type: 'text', placeholder: 'What happened', maxLength: 120, 'aria-label': 'Event label', 'data-testid': 'event-label' });
  const kind = h('select', { 'aria-label': 'Kind' }, ...kinds.map((k) => h('option', { value: k }, k)));
  const app = h('select', { 'aria-label': 'App' }, h('option', { value: '' }, 'All apps'), ...apps.map((a) => h('option', { value: a.value }, a.label)));
  const url = h('input', { type: 'url', placeholder: 'https:// link (optional)', 'aria-label': 'Link' });
  const add = h('button', { class: 'btn primary', type: 'submit', 'data-testid': 'event-add' }, 'Add event');
  const eventForm = h('form', { class: 'rowform' }, date, label, kind, app, url, add);
  eventForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api.addEvent({ date: date.value, label: label.value, kind: kind.value, app: app.value || null, url: url.value || null });
      reload();
    } catch (err) {
      fail(err);
    }
  });
  const eventList = h('div');
  for (const ev of events) {
    const del = h('button', { class: 'btn link' }, 'Delete');
    del.addEventListener('click', async () => {
      await api.deleteEvent(ev.id).catch(fail);
      reload();
    });
    eventList.append(h('div', { class: 'list-row' }, h('span', { class: 'num' }, ev.date), h('span', { class: 'grow' }, ev.label, ' ', h('span', { class: 'muted small' }, `${ev.kind}${ev.app ? `, ${ev.app}` : ''}`), ev.url ? h('a', { href: ev.url, target: '_blank', rel: 'noopener noreferrer', style: 'margin-left:6px' }, 'link') : null), del));
  }

  // ---- term groups ----
  const name = h('input', { type: 'text', placeholder: 'group name, for example billing', 'aria-label': 'Group name', 'data-testid': 'group-name' });
  const terms = h('textarea', { rows: 4, cols: 40, placeholder: 'One phrase per line\ncharged twice\ndouble charge', 'aria-label': 'Phrases', 'data-testid': 'group-terms' });
  const save = h('button', { class: 'btn primary', type: 'submit', 'data-testid': 'group-save' }, 'Save group');
  const groupForm = h('form', { class: 'rowform' }, name, terms, save);
  groupForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api.saveGroup(name.value.trim().toLowerCase().replace(/^#/, ''), terms.value.split('\n').map((t) => t.trim()).filter(Boolean));
      reload();
    } catch (err) {
      fail(err);
    }
  });
  const groupList = h('div');
  for (const g of groups) {
    const edit = h('button', { class: 'btn link' }, 'Edit');
    edit.addEventListener('click', () => {
      name.value = g.name;
      terms.value = g.terms.join('\n');
      name.focus();
    });
    const del = h('button', { class: 'btn link' }, 'Delete');
    del.addEventListener('click', async () => {
      if (!confirm(`Delete the term group #${g.name}?`)) return;
      await api.deleteGroup(g.name).catch(fail);
      reload();
    });
    groupList.append(h('div', { class: 'list-row' }, h('b', {}, `#${g.name}`), h('span', { class: 'grow muted' }, g.terms.join(' + ')), edit, del));
  }

  root.append(
    message,
    h('details', { class: 'tool', 'data-testid': 'events-tool', open: events.length > 0 }, h('summary', {}, `Events (${events.length})`), h('div', { class: 'body' }, h('div', { class: 'muted small' }, 'Releases, incidents and price changes show as dashed markers on the chart.'), eventList, eventForm)),
    h('details', { class: 'tool', 'data-testid': 'groups-tool' }, h('summary', {}, `Term groups (${groups.length})`), h('div', { class: 'body' }, h('div', { class: 'muted small' }, 'A group is a set of phrasings that count as one line. Use it in a query as #name.'), groupList, groupForm)),
  );
}
