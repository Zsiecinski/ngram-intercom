import { api, type Insight, type InsightFeed, qs } from './api';
import type { Shell } from './main';
import { renderPhrases } from './phrases';
import { addDays, ago, clear, h, LANGUAGE_NAMES, num, SEGMENT_NAMES, shortDate, weekBars } from './ui';

const CONFIDENCE: Record<string, string> = { high: 'High confidence', medium: 'Medium confidence', low: 'Low confidence' };

/** Home: this week in support, then what changed and what to do about it. */
export async function renderHome(shell: Shell, params: URLSearchParams): Promise<void> {
  const { meta, main } = shell;
  const state = { week: params.get('week') ?? '', app: params.get('app') ?? 'all' };
  const appName = (key: string) => meta.apps.find((a) => a.key === key)?.name ?? key;
  const update = (patch: Partial<typeof state>) => {
    Object.assign(state, patch);
    shell.go(`/${qs({ week: state.week === meta.lastCompleteWeek ? '' : state.week, app: state.app === 'all' ? '' : state.app })}`);
  };

  const body = h('div', { class: 'home' }, h('div', { class: 'muted' }, 'Loading this week...'));
  main.append(body);
  let feed: InsightFeed;
  try {
    feed = await api.insights({ week: state.week, app: state.app });
  } catch (err) {
    clear(body);
    body.append(h('div', { class: 'error' }, err instanceof Error ? err.message : 'Could not load the feed'));
    return;
  }
  clear(body);
  const isAll = feed.app === 'all';

  // ---- week picker ----
  const weekSelect = h('select', { 'aria-label': 'Week', 'data-testid': 'week-picker' });
  for (let i = 0; i < 26; i++) {
    const w = addDays(feed.lastCompleteWeek, -7 * i);
    weekSelect.append(h('option', { value: w, selected: w === feed.week }, `${shortDate(w)} to ${shortDate(addDays(w, 6))}${i === 0 ? ' (last complete week)' : ''}`));
  }
  weekSelect.addEventListener('change', () => update({ week: weekSelect.value }));
  const prev = h('button', { class: 'btn', title: 'Previous week', 'aria-label': 'Previous week' }, '←');
  const next = h('button', { class: 'btn', title: 'Next week', 'aria-label': 'Next week', disabled: feed.week >= feed.lastCompleteWeek }, '→');
  prev.addEventListener('click', () => update({ week: addDays(feed.week, -7) }));
  next.addEventListener('click', () => update({ week: addDays(feed.week, 7) }));
  body.append(h('div', { class: 'bar weekbar' }, prev, weekSelect, next));

  // ---- app tabs ----
  const tabs = h('div', { class: 'tabs', role: 'tablist' });
  for (const key of ['all', ...feed.apps]) {
    const tab = h('button', { class: key === feed.app ? 'on' : '', role: 'tab', 'data-app': key }, key === 'all' ? 'All' : appName(key));
    tab.addEventListener('click', () => update({ app: key }));
    tabs.append(tab);
  }
  body.append(tabs);

  // ---- brief ----
  const brief = h('section', { class: 'brief', 'data-testid': 'brief' }, h('h1', {}, 'This week in support'), h('div', { class: 'muted small' }, `${shortDate(feed.week)} to ${shortDate(feed.weekEnd)}, ${isAll ? 'all apps' : appName(feed.app)}`));
  if (!feed.brief) {
    brief.append(h('p', { class: 'muted' }, 'This week has not been scored yet. The nightly job scores the last complete week.'));
  } else {
    brief.append(h('ul', {}, ...(feed.brief.written ?? feed.brief.bullets).map((b) => h('li', {}, b))));
    if (feed.brief.perApp.length > 0) {
      const list = h('div', { class: 'perapp' });
      for (const a of feed.brief.perApp) {
        const change = a.change === null ? '' : `${a.change > 0 ? '+' : ''}${Math.round(a.change * 100)}%`;
        const link = h('button', { class: 'btn link', 'data-app': a.app }, a.name);
        link.addEventListener('click', () => update({ app: a.app }));
        list.append(h('div', { class: 'perapp-row' }, link, h('span', { class: 'num' }, `${num(a.conversations)} requests`), h('span', { class: `num ${a.change !== null && a.change > 0.05 ? 'up' : a.change !== null && a.change < -0.05 ? 'down' : 'muted'}` }, change), h('span', { class: 'muted perapp-top' }, a.top ?? 'Nothing unusual')));
      }
      brief.append(list);
    }
  }
  body.append(brief);

  // ---- ask a question ----
  const askInput = h('input', { type: 'text', placeholder: 'Ask, for example: what do merchants say about refunds? Or: in the last 180 days, translations', 'aria-label': 'Ask a question', maxLength: 300 });
  const askOut = h('div', { class: 'ask-out', hidden: true });
  // How far back to look. A range written in the question ("in the last 180 days") wins over this.
  const askDays = h('select', { 'aria-label': 'How far back to look', 'data-testid': 'ask-days', title: 'How far back to look. You can also write it in the question: in the last 180 days ...' }) as HTMLSelectElement;
  const dayLabel = (d: number) => (d === 365 ? '1 year' : d === 730 ? '2 years' : `${d} days`);
  const addRange = (d: number) => askDays.append(h('option', { value: String(d) }, `Last ${dayLabel(d)}`));
  for (const d of [30, 90, 180, 365, 730]) addRange(d);
  let savedDays = '90';
  try {
    savedDays = localStorage.getItem('ngram.askDays') ?? '90';
  } catch {
    /* storage blocked: use the default */
  }
  askDays.value = [...askDays.options].some((o) => o.value === savedDays) ? savedDays : '90';
  askDays.addEventListener('change', () => {
    try {
      localStorage.setItem('ngram.askDays', askDays.value);
    } catch {
      /* storage blocked */
    }
  });
  const askForm = h('form', { class: 'ask', 'data-testid': 'ask' }, askInput, askDays, h('button', { class: 'btn primary', type: 'submit' }, 'Ask'));
  askForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const q = askInput.value.trim();
    if (q.length < 3) return;
    askOut.hidden = false;
    clear(askOut);
    askOut.append(h('div', { class: 'muted' }, 'Reading the matching requests...'));
    try {
      const res = await api.ask({ q, app: feed.app, days: Number(askDays.value) });
      clear(askOut);
      // Show the range that was really used when the question named its own.
      if (String(res.days) !== askDays.value) {
        if (![...askDays.options].some((o) => o.value === String(res.days))) addRange(res.days);
        askDays.value = String(res.days);
      }
      askOut.append(h('p', { class: 'asking' }, res.answer), h('div', { class: 'muted small' }, res.facts.join(' ')));
      if (res.conversations.length > 0) {
        const list = h('details', { class: 'examples' }, h('summary', {}, `${res.conversations.length} of the ${num(res.matched)} matching requests`));
        for (const c of res.conversations) list.append(h('div', { class: 'match' }, h('div', { class: 'snippet' }, c.snippet), h('div', { class: 'meta' }, h('span', {}, c.date), h('span', {}, appName(c.app)), h('span', {}, SEGMENT_NAMES[c.segment] ?? c.segment), h('a', { href: c.intercomUrl, target: '_blank', rel: 'noopener noreferrer' }, 'Open in Intercom'))));
        askOut.append(list);
      }
    } catch (err) {
      clear(askOut);
      askOut.append(h('div', { class: 'error' }, err instanceof Error ? err.message : 'Could not answer'));
    }
  });
  body.append(h('section', { class: 'askbox' }, askForm, askOut));

  // ---- conversations drawer ----
  let drawer: HTMLElement | null = null;
  const openConversations = (insight: Insight) => {
    drawer?.remove();
    const close = h('button', { class: 'btn' }, 'Close');
    const list = h('div', { class: 'matches' });
    drawer = h('aside', { class: 'drawer', 'data-testid': 'drawer' }, h('header', {}, h('h2', {}, insight.title), close), h('div', { class: 'muted small' }, insight.scope === 'week' ? `Requests from ${shortDate(feed.week)} to ${shortDate(feed.weekEnd)}` : `Requests from the ${insight.numbers.windowWeeks} weeks ending ${shortDate(feed.weekEnd)}`), list);
    close.addEventListener('click', () => drawer?.remove());
    document.body.append(drawer);
    let page = 1;
    const load = async () => {
      clear(list);
      list.append(h('div', { class: 'muted' }, 'Loading conversations...'));
      const data = await api.insightConversations({ week: feed.week, key: insight.key, scope: insight.scope, page });
      clear(list);
      list.append(h('div', { class: 'muted small', 'data-testid': 'matches-total' }, `${num(data.total)} conversations from ${num(data.shops)} shops`));
      for (const row of data.rows) {
        list.append(h('div', { class: 'match' }, h('div', { class: 'snippet' }, row.snippet), h('div', { class: 'meta' }, h('span', {}, row.date), h('span', {}, SEGMENT_NAMES[row.segment] ?? row.segment), row.rating ? h('span', {}, `CSAT ${row.rating}`) : null, row.lang !== 'en' ? h('span', {}, LANGUAGE_NAMES[row.lang] ?? row.lang) : null, row.topic ? h('span', {}, row.topic) : null), h('a', { href: row.intercomUrl, target: '_blank', rel: 'noopener noreferrer', 'data-testid': 'intercom-link' }, 'Open in Intercom')));
      }
      const pages = Math.max(1, Math.ceil(data.total / data.perPage));
      if (pages > 1) {
        const back = h('button', { class: 'btn', disabled: page <= 1 }, 'Previous');
        const more = h('button', { class: 'btn', disabled: page >= pages }, 'Next');
        back.addEventListener('click', () => { page -= 1; void load(); });
        more.addEventListener('click', () => { page += 1; void load(); });
        list.append(h('div', { class: 'pager' }, back, h('span', { class: 'muted small' }, `Page ${page} of ${pages}`), more));
      }
    };
    void load();
  };

  // ---- one insight card ----
  const card = (i: Insight, compact = false): HTMLElement => {
    const chartHref = i.theme !== null ? `/chart${qs({ themes: String(i.theme), to: feed.weekEnd, metric: 'count' })}` : `/chart${qs({ apps: i.app, langs: i.lang ?? '', to: feed.weekEnd })}`;
    const el = h('article', { class: `insight ${i.kind}`, 'data-key': i.key, 'data-testid': 'insight' });
    el.append(
      h('div', { class: 'insight-top' },
        h('span', { class: `kind ${i.kind}` }, i.tag),
        ...i.signals.filter((s) => s.kind !== i.kind).map((s) => h('span', { class: 'kind also' }, s.tag)),
        i.continuing ? h('span', { class: 'muted small' }, `week ${i.weeksRunning} in a row`) : null,
      ),
      h('h3', {}, i.title),
      ...(i.written ? [h('p', { class: 'asking' }, i.written.asking)] : []),
      h('p', { class: 'what' }, i.what),
    );
    if (compact) {
      const open = h('button', { class: 'btn link' }, 'Show details');
      open.addEventListener('click', () => el.replaceWith(card(i)));
      el.append(h('p', { class: 'action' }, h('b', {}, 'Suggested: '), i.written?.nextStep || i.action.text), open);
      return el;
    }
    // Trend: one bar a week against the usual level, then how these requests were handled.
    const thisWeek = i.series[i.series.length - 1]?.n ?? 0;
    const usual = i.level === 'language' || i.numbers.expected <= 0 ? null : i.numbers.expected;
    const tone = usual === null ? 'flat' : thisWeek > usual * 1.1 ? 'up' : thisWeek < usual * 0.9 ? 'down' : 'flat';
    el.append(h('figure', { class: 'trend' }, h('figcaption', { class: 'muted small' }, `Requests a week, last ${i.series.length} weeks`), weekBars(i.series, usual, tone)));
    const s = i.stats;
    const pc = (x: number | null) => (x === null ? '' : `${Math.round(x * 100)}%`);
    const tile = (label: string, value: string, sub: string, state: '' | 'bad' | 'good' = '') => h('div', { class: `tile ${state}` }, h('div', { class: 'tile-label' }, label), h('div', { class: 'tile-value' }, value), h('div', { class: 'tile-sub' }, sub));
    const tiles = h('div', { class: 'tiles' });
    if (s.fin > 0 && s.finRate !== null) tiles.append(tile('Fin handed to a person', pc(s.finRate), `${s.escalated} of ${s.fin}${s.finBase !== null ? `, usual ${pc(s.finBase)}` : ''}`, s.finBase !== null && s.finRate - s.finBase >= 0.1 ? 'bad' : s.finBase !== null && s.finBase - s.finRate >= 0.1 ? 'good' : ''));
    else tiles.append(tile('Fin', 'Not involved', `${s.requests} requests`));
    // Intercom's CX Score as Intercom shows it: the share scored 4 or 5. Merchant ratings only when there is no score.
    if (s.cxScored > 0 && s.cxLowRate !== null) tiles.append(tile('CX Score', pc(1 - s.cxLowRate), `${s.cxScored - s.cxLow} of ${s.cxScored} scored 4 or 5${s.cxLowBase !== null ? `, usual ${pc(1 - s.cxLowBase)}` : ''}`, s.cxLowBase !== null && s.cxLowRate - s.cxLowBase >= 0.1 ? 'bad' : s.cxLowBase !== null && s.cxLowBase - s.cxLowRate >= 0.1 ? 'good' : ''));
    else tiles.append(s.rated > 0 && s.csat !== null ? tile('CSAT', s.csat.toFixed(1), `${s.rated} rating${s.rated === 1 ? '' : 's'}${s.csatBase !== null ? `, usual ${s.csatBase.toFixed(1)}` : ''}`, s.csatBase !== null && s.csatBase - s.csat >= 0.5 ? 'bad' : '') : tile('CSAT', 'No ratings', `in ${s.windowWeeks} weeks`));
    if (i.level === 'theme') tiles.append(tile('Came back within 14 days', s.repeats > 0 ? pc(s.repeatRate) : 'None', `${s.repeats} of ${s.requests}${s.repeatBase !== null ? `, usual ${pc(s.repeatBase)}` : ''}`, s.repeatRate !== null && s.repeatBase !== null && s.repeats >= 3 && s.repeatRate >= 2 * s.repeatBase ? 'bad' : ''));
    else tiles.append(tile('No reply', String(s.noReply), `of ${s.requests} requests`));
    if (s.replied >= 3 && s.replyMedian !== null) {
      const dur = s.replyMedian < 5400 ? `${Math.max(1, Math.round(s.replyMedian / 60))} min` : s.replyMedian < 36 * 3600 ? `${Math.round(s.replyMedian / 3600)} h` : `${Math.round(s.replyMedian / 86400)} days`;
      tiles.append(tile('Wait for a person', dur, `median of ${s.replied} replies`));
    }
    if (s.paid > 0) tiles.append(tile('On a paid plan', `${Math.round((100 * s.paid) / Math.max(1, s.requests))}%`, `${s.paid} of ${s.requests}`));
    el.append(h('div', { class: 'muted small tiles-head' }, `How they were handled, last ${s.windowWeeks} weeks`), tiles);
    const rows = h('dl', { class: 'facts' });
    const fact = (name: string, value: Array<Node | string | null>) => rows.append(h('dt', {}, name), h('dd', {}, ...value));
    fact('Why', [h('ul', {}, i.written?.cause ? h('li', {}, i.written.cause) : null, i.written?.finGap ? h('li', {}, i.written.finGap) : null, ...i.why.map((w) => h('li', {}, w)))]);
    if (i.gap.text) {
      const url = i.written ? i.written.articleUrl : i.gap.articles[0]?.url;
      const badge = i.gap.status === 'covered' ? 'Covered' : i.gap.status === 'partial' ? 'Partly covered' : i.gap.status === 'none' ? 'Gap' : null;
      fact('Help articles', [badge ? h('span', { class: `gapbadge ${i.gap.status}` }, badge) : null, badge ? ' ' : null, i.gap.text, url ? ' ' : null, url ? h('a', { href: url, target: '_blank', rel: 'noopener noreferrer' }, 'Open the article') : null]);
    }
    fact('Confidence', [h('span', { class: `conf ${i.confidence.level}` }, CONFIDENCE[i.confidence.level] ?? i.confidence.level), ` ${i.confidence.reasons.join(', ')}.`]);
    el.append(rows, h('p', { class: 'action' }, h('b', {}, 'Suggested: '), i.written?.nextStep || i.action.text, i.written?.nextStep ? h('span', { class: 'muted small action-kind' }, i.action.text) : null));

    // the drafted fix, written from how agents answered
    const draft = i.written?.draft;
    if (draft) {
      const box = h('details', { class: 'examples draft', 'data-testid': 'draft' }, h('summary', {}, `Draft article: ${draft.title}`));
      const copy = h('button', { class: 'btn' }, 'Copy');
      const status = h('span', { class: 'muted small', role: 'status' });
      copy.addEventListener('click', async () => {
        await navigator.clipboard.writeText(`${draft.title}\n\n${draft.body}`);
        status.textContent = 'Copied.';
      });
      const saved = i.written?.draftArticle;
      const save = h('button', { class: 'btn', disabled: !!saved }, saved ? 'Saved in Intercom as a draft' : 'Save to Intercom as a draft');
      save.addEventListener('click', async () => {
        save.disabled = true;
        try {
          await api.saveDraft({ week: feed.week, key: i.key });
          save.textContent = 'Saved in Intercom as a draft';
          status.textContent = 'It is unpublished. Find it under Articles in Intercom.';
        } catch (err) {
          save.disabled = false;
          status.textContent = err instanceof Error ? err.message : 'Could not save';
        }
      });
      box.append(h('div', { class: 'muted small' }, 'Written from what your agents told these merchants. Check it before publishing.'), h('pre', { class: 'draft-body' }, draft.body), h('div', { class: 'insight-actions' }, copy, i.canSaveDraft ? save : null, status));
      el.append(box);
    }

    // examples
    if (i.examples.length > 0) {
      const box = h('details', { class: 'examples' }, h('summary', {}, i.examples.length === 1 ? '1 example request' : `${i.examples.length} example requests`));
      for (const e of i.examples) box.append(h('div', { class: 'match' }, h('div', { class: 'snippet' }, e.snippet), h('div', { class: 'meta' }, h('span', {}, e.date), h('span', {}, SEGMENT_NAMES[e.segment] ?? e.segment), e.lang !== 'en' ? h('span', {}, LANGUAGE_NAMES[e.lang] ?? e.lang) : null, h('a', { href: e.intercomUrl, target: '_blank', rel: 'noopener noreferrer' }, 'Open in Intercom'))));
      el.append(box);
    }

    // actions
    const note = h('span', { class: 'muted small', role: 'status' });
    const reasons = h('select', { 'aria-label': 'Why not useful', hidden: true }, h('option', { value: '' }, 'Why not? (optional)'), ...feed.feedbackReasons.map((r) => h('option', { value: r }, r)));
    const useful = h('button', { class: `btn${i.feedback?.useful === true ? ' primary' : ''}`, 'data-testid': 'useful' }, 'Useful');
    const notUseful = h('button', { class: `btn${i.feedback?.useful === false ? ' primary' : ''}`, 'data-testid': 'not-useful' }, 'Not useful');
    const send = async (value: boolean, reason?: string) => {
      const same = i.feedback?.useful === value && reason === undefined;
      const res = await api.feedback({ week: feed.week, key: i.key, useful: same ? null : value, reason: reason || null });
      i.feedback = res.feedback;
      useful.className = `btn${i.feedback?.useful === true ? ' primary' : ''}`;
      notUseful.className = `btn${i.feedback?.useful === false ? ' primary' : ''}`;
      reasons.hidden = i.feedback?.useful !== false;
      note.textContent = i.feedback ? 'Saved.' : 'Cleared.';
    };
    useful.addEventListener('click', () => void send(true));
    notUseful.addEventListener('click', () => void send(false));
    reasons.addEventListener('change', () => void send(false, reasons.value));
    if (i.feedback?.useful === false) {
      reasons.hidden = false;
      reasons.value = i.feedback.reason ?? '';
    }
    const chart = h('a', { class: 'btn', href: chartHref, 'data-testid': 'insight-chart' }, 'Chart');
    chart.addEventListener('click', (e) => {
      if (e.metaKey || e.ctrlKey || e.shiftKey) return;
      e.preventDefault();
      shell.go(chartHref);
    });
    const convs = h('button', { class: 'btn', 'data-testid': 'insight-conversations' }, `${i.conversations === 1 ? '1 conversation' : `${num(i.conversations)} conversations`}${i.scope === 'window' ? `, ${i.numbers.windowWeeks} weeks` : ''}`);
    convs.addEventListener('click', () => openConversations(i));
    const done = i.level === 'app' ? null : h('button', { class: 'btn', 'data-testid': 'handled', title: 'You acted on this. It leaves the list and its numbers are tracked.' }, 'Handled');
    done?.addEventListener('click', async () => {
      await api.handled({ week: feed.week, key: i.key, handled: true });
      shell.go(location.pathname + location.search, true);
    });
    const byDesign = i.level === 'app' ? null : h('button', { class: 'btn', 'data-testid': 'expected', title: 'This is how it is meant to work. Stop flagging it. You can undo this under Hidden as noise.' }, 'Expected');
    byDesign?.addEventListener('click', async () => {
      await api.expected({ week: feed.week, key: i.key, expected: true });
      shell.go(location.pathname + location.search, true);
    });
    el.append(h('div', { class: 'insight-actions' }, chart, convs, done, byDesign, useful, notUseful, reasons, note));
    return el;
  };

  // ---- insight lists ----
  const section = (title: string, blurb: string, items: Insight[], testid: string, compact = false) => {
    const box = h('section', { class: 'insights', 'data-testid': testid }, h('header', {}, h('h2', {}, title), h('span', { class: 'muted small' }, blurb)));
    if (items.length === 0) {
      box.append(h('div', { class: 'empty' }, 'Nothing here this week.'));
      return box;
    }
    const top = items.slice(0, feed.topCount);
    const rest = items.slice(feed.topCount);
    const addCards = (list: Insight[], into: HTMLElement) => {
      if (!isAll) {
        for (const i of list) into.append(card(i, compact));
        return;
      }
      // On the All tab, cards are grouped by app, apps ordered by their strongest insight.
      const order = [...new Set(list.map((i) => i.app))];
      for (const key of order) {
        into.append(h('h4', { class: 'appgroup' }, appName(key)));
        for (const i of list.filter((x) => x.app === key)) into.append(card(i, compact));
      }
    };
    addCards(top, box);
    if (rest.length > 0) {
      const more = h('button', { class: 'btn', 'data-testid': 'show-more' }, `Show ${rest.length} more`);
      more.addEventListener('click', () => {
        more.remove();
        addCards(rest, box);
      });
      box.append(more);
    }
    return box;
  };
  body.append(section('What changed', `Ranked by impact. Needs at least ${feed.floor} shops to show here.`, feed.insights, 'insights'));
  if (feed.continuing.length > 0) body.append(section('Continuing', 'Also flagged last week and still going.', feed.continuing, 'continuing', true));

  // ---- handled: did the number move? ----
  if (feed.handled.length > 0) {
    const box = h('section', { class: 'insights', 'data-testid': 'handled-list' }, h('header', {}, h('h2', {}, 'Handled'), h('span', { class: 'muted small' }, 'What you acted on, then and now. Each stays here for 12 weeks.')));
    const pc = (x: number | null) => (x === null ? 'no Fin' : `${Math.round(x * 100)}%`);
    for (const x of feed.handled) {
      const undo = h('button', { class: 'btn link' }, 'Undo');
      undo.addEventListener('click', async () => {
        await api.handled({ week: feed.week, key: x.key, handled: false });
        shell.go(location.pathname + location.search, true);
      });
      const better = x.now && x.then.finRate !== null && x.now.finRate !== null ? (x.now.finRate <= x.then.finRate - 0.1 ? 'good' : x.now.finRate >= x.then.finRate + 0.1 ? 'bad' : '') : '';
      box.append(h('article', { class: 'insight handled' },
        h('div', { class: 'insight-top' }, h('span', { class: 'kind also' }, x.tag), isAll ? h('span', { class: 'muted small' }, appName(x.app)) : null, h('span', { class: 'muted small' }, `handled week of ${shortDate(x.markedWeek)}`)),
        h('h3', {}, x.title),
        x.now
          ? h('div', { class: 'tiles two' },
              h('div', { class: 'tile' }, h('div', { class: 'tile-label' }, 'Requests a week'), h('div', { class: 'tile-value' }, `${x.then.perWeek} → ${x.now.perWeek}`), h('div', { class: 'tile-sub' }, `then, and ${x.weeksSince} week${x.weeksSince === 1 ? '' : 's'} later`)),
              h('div', { class: `tile ${better}` }, h('div', { class: 'tile-label' }, 'Fin handed to a person'), h('div', { class: 'tile-value' }, `${pc(x.then.finRate)} → ${pc(x.now.finRate)}`), h('div', { class: 'tile-sub' }, 'over 4 weeks, then and now')))
          : h('p', { class: 'muted' }, `Then: ${x.then.perWeek} requests a week, Fin handed off ${pc(x.then.finRate)}. Comparison starts next week.`),
        undo));
    }
    body.append(box);
  }

  // ---- collapsed: hidden as noise, raw phrase table ----
  const hidden = h('details', { class: 'tool', 'data-testid': 'hidden-insights' }, h('summary', {}, `Hidden as noise (${feed.hidden.length})`));
  const hiddenBody = h('div', { class: 'body' }, h('div', { class: 'muted small' }, 'Changes that were detected but not shown, and why.'));
  for (const x of feed.hidden) {
    const undo = x.expected ? h('button', { class: 'btn link', 'data-testid': 'expected-undo' }, 'Flag it again') : null;
    undo?.addEventListener('click', async () => {
      await api.expected({ week: feed.week, key: x.key, expected: false });
      shell.go(location.pathname + location.search, true);
    });
    hiddenBody.append(h('div', { class: 'list-row' }, h('span', { class: 'grow' }, `${x.tag}: ${x.title}`, isAll ? h('span', { class: 'muted small' }, ` ${appName(x.app)}`) : null), h('span', { class: 'muted small' }, `${x.reason}, ${num(x.shops)} shops`), undo));
  }
  if (feed.hidden.length === 0) hiddenBody.append(h('div', { class: 'empty' }, 'Nothing was hidden.'));
  hidden.append(hiddenBody);

  const phrases = h('details', { class: 'tool', 'data-testid': 'phrase-table' }, h('summary', {}, 'Raw phrase table'));
  const phraseBody = h('div', { class: 'body' });
  phrases.append(phraseBody);
  phrases.addEventListener('toggle', () => {
    if (phrases.open && phraseBody.childElementCount === 0) void renderPhrases(shell, phraseBody, { week: feed.week, app: feed.app });
  });
  body.append(hidden, phrases);
  if (feed.computedAt) body.append(h('div', { class: 'muted small', style: 'margin-top:10px' }, `Scored ${ago(feed.computedAt)}. Requests are grouped on this server. ${[...feed.insights, ...feed.continuing].some((i) => i.written) ? 'Summaries, causes and help article verdicts are written by Claude from redacted excerpts; the numbers are counted here.' : 'All text is built from counts; only phrase strings go out for naming.'}`));
}
