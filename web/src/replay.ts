import { BarChart, LineChart } from 'echarts/charts';
import { GridComponent, LegendComponent, TooltipComponent } from 'echarts/components';
import * as echarts from 'echarts/core';
import { CanvasRenderer } from 'echarts/renderers';
import type { Shell } from './main';
import { clear, h, pct, shortDate } from './ui';

echarts.use([LineChart, BarChart, GridComponent, TooltipComponent, LegendComponent, CanvasRenderer]);

interface Score { label: string; ires: boolean; ask: number | null; kept: boolean; harm: boolean; end: string | null; reason: string }
interface Rate { k: number; n: number; rate: number; lo: number; hi: number }
interface Summary {
  n: number; intercom: Rate; real: Rate; labels: Record<string, number>; harm: number; asks: number;
  firstAsk: Record<string, number>; keptGoing: number; topics: Record<string, { n: number; real: number; intercom: number; asks: number }>;
}
interface Flip { n: number; up: string[]; down: string[]; p: number }
interface Run { key: string; version: string; run: number; lever: string; baseline: boolean; set: string; ranOn: string | null; summary: Summary; scores: Record<string, Score> }
interface Report {
  intercomAppId: string;
  baseline: string | null;
  fixesTried: number;
  chats: Array<{ id: string; date: string; week: string; topic: string; set: string }>;
  runs: Run[];
  versions: Array<{ version: string; lever: string; baseline: boolean; summary: string | null; changes: Array<{ key: string; title: string; before: string; after: string }> }>;
  comparisons: Array<{ a: string; b: string; kind: 'noise' | 'lever'; intercom: Flip; real: Flip; harm: Flip }>;
  noise: { intercom: number; real: number } | null;
}

const LABELS = ['resolved', 'weak', 'correct_handoff', 'avoidable_handoff', 'loop', 'wrong', 'diverged'];
const LABEL_NAMES: Record<string, string> = { resolved: 'Solved', weak: 'Partly answered', correct_handoff: 'Handed off, rightly', avoidable_handoff: 'Handed off, did not need to', loop: 'Went in circles', wrong: 'Wrong answer', diverged: 'Replay drifted from the real chat' };
const C = { actual: '#66716d', base: '#2d6a8a', pick: '#c2571a' };
const words = (s: string) => s.replace(/_/g, ' ');
const pp = (d: number) => `${d > 0 ? '+' : ''}${(d * 100).toFixed(0)} pts`;
const setTag = (set: string) => h('span', { class: `tag ${set === 'B' ? 'feature' : 'how_to'}` }, set === 'A' ? 'practice chats (set A)' : set === 'B' ? 'held-back chats (set B)' : `set ${set}`);

/** Plain display names, filled once the report loads. Version codes stay in the Runs table. */
const fixNumber = new Map<string, number>();
const runCount = new Map<string, number>();
function fixName(version: string, lever: string): string {
  return `Fix ${fixNumber.get(version) ?? '?'}: ${lever.replace(/[-_]/g, ' ')}`;
}
function runName(r: Run): string {
  if (r.version === 'actual') return 'Real chats';
  if (r.baseline) return `Hannah today, run ${r.run}`;
  return fixName(r.version, r.lever) + ((runCount.get(r.version) ?? 1) > 1 ? `, run ${r.run}` : '');
}
const label = (l: string | undefined) => (l ? (LABEL_NAMES[l] ?? words(l)) : '');
const endNote = (s: Score | undefined): string => (s?.end === 'max_turns' ? 'Replay ran out of turns before the chat finished. ' : s?.end === 'diverged' ? 'Replay stopped early: the stand-in merchant could not follow the real chat any further. ' : '');

function section(title: string, note: string, ...body: Array<HTMLElement | null>): HTMLElement {
  return h('section', { class: 'section' }, h('header', {}, h('h2', {}, title), h('span', { class: 'muted small' }, note)), h('div', { class: 'bt-body' }, ...body));
}

function table(head: string[], rows: Array<Array<string | HTMLElement>>): HTMLElement {
  return h('div', { class: 'bt-scroll' }, h('table', { class: 'bt' }, h('thead', {}, h('tr', {}, ...head.map((t) => h('th', {}, t)))), h('tbody', {}, ...rows.map((r) => h('tr', {}, ...r.map((c) => h('td', {}, c)))))));
}

/** The Fin replay backtest: how each setup version did against the baseline and the real chats. */
export async function renderReplay(shell: Shell): Promise<void> {
  const { main } = shell;
  const body = h('div', {}, h('div', { class: 'muted' }, 'Loading backtest results...'));
  main.append(body);
  const res = await fetch('/api/backtest');
  clear(body);
  if (!res.ok) {
    body.append(h('div', { class: 'pagehead' }, h('h1', {}, 'Backtest'), h('span', { class: 'sub' }, res.status === 403 ? 'This page is limited to one login.' : 'Not available.')));
    return;
  }
  const data = (await res.json()) as Report;
  const tested = data.runs.filter((r) => r.version !== 'actual');
  if (!tested.length) {
    body.append(h('div', { class: 'pagehead' }, h('h1', {}, 'Backtest'), h('span', { class: 'sub' }, 'No scored runs yet.')));
    return;
  }
  data.versions.filter((v) => !v.baseline).forEach((v, i) => fixNumber.set(v.version, i + 1));
  for (const r of tested) runCount.set(r.version, (runCount.get(r.version) ?? 0) + 1);
  const levers = tested.filter((r) => !r.baseline);
  let picked = (levers[levers.length - 1] ?? tested[0]!).key;
  const select = h('select', { 'aria-label': 'Version' }, ...tested.map((r) => h('option', { value: r.key }, `${runName(r)} (${r.summary.n} chats${r.ranOn ? `, ran ${shortDate(r.ranOn)}` : ''})`)));
  select.value = picked;
  const out = h('div');
  select.addEventListener('change', () => {
    picked = select.value;
    draw();
  });
  body.append(
    h('div', { class: 'pagehead' }, h('h1', {}, 'Hannah backtest'), h('span', { class: 'sub' }, 'Real Kiwi chats from December, played again against a copy of Hannah to see whether a change to her setup would have helped.')),
    h('div', { class: 'bar' }, h('label', {}, 'Show ', select)),
    out,
  );
  const link = (id: string) => h('a', { href: `https://app.intercom.com/a/apps/${data.intercomAppId}/inbox/inbox/conversation/${id}`, target: '_blank', rel: 'noopener noreferrer' }, id);
  const charts: echarts.ECharts[] = [];
  new ResizeObserver(() => charts.forEach((c) => c.resize())).observe(main);

  function draw(): void {
    charts.splice(0).forEach((c) => c.dispose());
    clear(out);
    const run = data.runs.find((r) => r.key === picked)!;
    const base = data.runs.filter((r) => r.baseline && r.set === run.set);
    const b1 = base[0] ?? null;
    const actual = data.runs.find((r) => r.key === `actual:${run.set}`) ?? null;
    const chats = data.chats.filter((c) => c.id in run.scores);
    const cols = [actual, ...base, run.baseline ? null : run].filter((r): r is Run => r !== null);

    // 1. the short version, in plain words; codes and ranges sit under Details
    const isFix = !run.baseline;
    const who = isFix ? `With ${fixName(run.version, run.lever)}` : 'With Hannah as she is today';
    const baseOthers = base.filter((r) => r.key !== run.key);
    const listOf = (rs: Run[], rate: (s: Summary) => Rate) => rs.map((r) => String(rate(r.summary).k)).join(' and ');
    const story = (rate: (s: Summary) => Rate, verb: string, tail: string): string => {
      const mine = rate(run.summary);
      let text = `${who}, Hannah ${verb} ${mine.k} of ${mine.n} chats${tail}.`;
      if (isFix && base.length) text += ` Without the fix it was ${listOf(base, rate)}${base.length > 1 ? ` in ${base.length} runs of the same test` : ''}.`;
      if (!isFix && baseOthers.length) text += ` Running the same test again gave ${listOf(baseOthers, rate)}.`;
      if (actual) text += ` In the real chats, as they happened, it was ${rate(actual.summary).k}.`;
      return text;
    };
    const verdict = (): string => {
      if (!isFix) return '';
      if (base.length < 2) return 'There is only one run without the fix, so there is no way yet to tell a real change from chance.';
      const ks = base.map((r) => r.summary.intercom.k);
      const lo = Math.min(...ks);
      const hi = Math.max(...ks);
      const wobble = hi - lo;
      const k = run.summary.intercom.k;
      const chatsWord = `${wobble} ${wobble === 1 ? 'chat' : 'chats'}`;
      if (k > hi + wobble) return `That is more than the normal wobble of ${chatsWord}, so it looks like a real improvement. It still has to hold on chats the fix was not tuned on.`;
      if (k < lo - wobble) return `That is worse by more than the normal wobble of ${chatsWord}, so this fix looks like it hurts.`;
      return `That is inside the normal wobble of ${chatsWord}, so this fix shows no real change.`;
    };
    const tile = (label: string, r: Run | null, rate: (s: Summary) => Rate, hot = false) =>
      h('div', { class: `tile${hot ? ' bt-pick' : ''}` }, h('div', { class: 'tile-label' }, label), h('div', { class: 'tile-value' }, r ? `${rate(r.summary).k} of ${r.summary.n}` : '–'), h('div', { class: 'tile-sub' }, r ? pct(rate(r.summary).rate, 0) : 'no data'));
    const tiles = (rate: (s: Summary) => Rate) =>
      h('div', { class: 'tiles' }, tile(isFix ? 'With the fix' : 'Hannah today', run, rate, true), isFix ? tile('Hannah today (no fix)', b1, rate) : baseOthers[0] ? tile('Same test, run again', baseOthers[0], rate) : null, tile('Real chats', actual, rate));
    const range = (r: Run, rate: (s: Summary) => Rate) => `${pct(rate(r.summary).rate, 0)} (95% range ${pct(rate(r.summary).lo, 0)} to ${pct(rate(r.summary).hi, 0)})`;
    const details = h('details', { class: 'bt-details' }, h('summary', {}, 'Details: ranges'),
      h('div', { class: 'bt-tags' }, setTag(run.set)),
      table(['Run', 'Closed without a person, with 95% range', 'Actually solved, with 95% range'], cols.map((r) => [runName(r), range(r, (s) => s.intercom), range(r, (s) => s.real)])),
      h('div', { class: 'muted small' }, data.noise ? `Gap between the two "Hannah today" runs: ${(data.noise.intercom * 100).toFixed(0)} points closed without a person, ${(data.noise.real * 100).toFixed(0)} points actually solved.` : 'Only one "Hannah today" run, so the gap between runs is unknown.'));
    out.append(section('The short version', `${run.summary.n} real Kiwi chats, replayed.`,
      h('p', { class: 'bt-lead' }, story((s) => s.intercom, 'closed', ' without a person'), ' ', h('strong', {}, verdict())),
      tiles((s) => s.intercom),
      h('p', { class: 'bt-lead' }, story((s) => s.real, 'actually solved the problem in', '')),
      tiles((s) => s.real),
      h('ul', { class: 'bt-plain' },
        h('li', {}, h('strong', {}, 'Real chats: '), 'what actually happened in Intercom, with the real Hannah and the real merchant.'),
        h('li', {}, h('strong', {}, 'Hannah today: '), 'the same chats played again against a copy of her current setup, with nothing changed. It is run twice to show how much the numbers move on their own.'),
        ...data.versions.filter((v) => !v.baseline).map((v) => h('li', {}, h('strong', {}, `${fixName(v.version, v.lever)}: `), `the same chats played again with one change to her setup. ${v.summary ?? ''}`)),
        h('li', {}, h('strong', {}, 'Closed without a person: '), 'the chat ended with no handoff to the team. This is how Intercom counts a chat as resolved, even if the merchant just left.'),
        h('li', {}, h('strong', {}, 'Actually solved: '), 'a stricter check. A reviewer model read the whole chat and judged that the merchant got a correct, complete answer.'),
        h('li', {}, h('strong', {}, 'Normal wobble: '), 'running the exact same test twice gives slightly different numbers. A fix only counts if it beats that difference.')),
      details));

    // 2. running total
    const lineRuns = [actual, ...data.runs.filter((r) => r.version !== 'actual' && r.set === run.set && (r.run === 1 || r.key === run.key))].filter((r): r is Run => r !== null);
    const cum = (r: Run) => {
      let total = 0;
      return chats.map((c) => (total += r.scores[c.id]?.ires ? 1 : 0));
    };
    const baseCum = base.map(cum);
    const low = chats.map((_, i) => Math.min(...baseCum.map((s) => s[i]!)));
    const high = chats.map((_, i) => Math.max(...baseCum.map((s) => s[i]!)));
    const curveEl = h('div', { class: 'bt-chart' });
    out.append(section('Chats closed, added up over the month', 'Each line goes up by one every time a chat was closed without a person. The line that ends highest closed the most. The shaded area is the gap between the two "Hannah today" runs: a fix that ends inside it has not really changed anything.', curveEl));
    const curve = echarts.init(curveEl);
    charts.push(curve);
    curve.setOption({
      animation: false,
      grid: { left: 36, right: 16, top: 36, bottom: 28 },
      tooltip: { trigger: 'axis' },
      legend: { top: 0, data: lineRuns.map(runName) },
      xAxis: { type: 'category', data: chats.map((c) => shortDate(c.date.slice(0, 10))), boundaryGap: false },
      yAxis: { type: 'value', minInterval: 1 },
      series: [
        ...(base.length > 1
          ? [
              { type: 'line', data: low, stack: 'band', symbol: 'none', lineStyle: { opacity: 0 }, tooltip: { show: false }, silent: true },
              { type: 'line', data: high.map((v, i) => v - low[i]!), stack: 'band', symbol: 'none', lineStyle: { opacity: 0 }, areaStyle: { color: C.base, opacity: 0.18 }, tooltip: { show: false }, silent: true },
            ]
          : []),
        ...lineRuns.map((r) => ({ name: runName(r), type: 'line', step: 'end', symbol: 'none', data: cum(r), lineStyle: { width: r.key === run.key ? 2.5 : 1.5, type: r.version === 'actual' ? 'dashed' : 'solid' }, color: r.version === 'actual' ? C.actual : r.baseline ? C.base : C.pick })),
      ],
    });

    // 3. weekly bars
    const weeks = [...new Set(chats.map((c) => c.week))].sort();
    const weekly = (r: Run) => weeks.map((w) => {
      const ids = chats.filter((c) => c.week === w && c.id in r.scores);
      return ids.length ? Math.round((ids.filter((c) => r.scores[c.id]!.ires).length / ids.length) * 100) : null;
    });
    const barRuns = [actual, b1, run.baseline && run.key === b1?.key ? null : run].filter((r): r is Run => r !== null);
    const barEl = h('div', { class: 'bt-chart' });
    out.append(section('Week by week', 'Share of chats closed without a person in each week. Weeks with few chats swing a lot. Chats per week: ' + weeks.map((w) => `${shortDate(w)} ${chats.filter((c) => c.week === w).length}`).join(', ') + '.', barEl));
    const bars = echarts.init(barEl);
    charts.push(bars);
    bars.setOption({
      animation: false,
      grid: { left: 40, right: 16, top: 36, bottom: 28 },
      tooltip: { trigger: 'axis', valueFormatter: (v: unknown) => (v === null || v === undefined ? 'no chats' : `${String(v)}%`) },
      legend: { top: 0 },
      xAxis: { type: 'category', data: weeks.map((w) => `Week of ${shortDate(w)}`) },
      yAxis: { type: 'value', max: 100, axisLabel: { formatter: '{value}%' } },
      series: barRuns.map((r) => ({ name: runName(r), type: 'bar', data: weekly(r), color: r.version === 'actual' ? C.actual : r.baseline && r.key !== run.key ? C.base : r.baseline ? C.base : C.pick })),
    });

    // 4. flips
    const cmps = data.comparisons.filter((c) => c.b === run.key || (run.baseline && c.a === run.key));
    const flipBox = h('div', {});
    if (!cmps.length) flipBox.append(h('div', { class: 'muted' }, 'Nothing to compare this run with.'));
    for (const c of cmps) {
      const a = data.runs.find((r) => r.key === c.a)!;
      const b = data.runs.find((r) => r.key === c.b)!;
      const rows = (ids: string[], dir: string) => ids.map((id) => [dir, link(id), label(a.scores[id]?.label), label(b.scores[id]?.label), endNote(b.scores[id]) + (b.scores[id]?.reason ?? '')]);
      const chance = (f: Flip) => (f.up.length + f.down.length === 0 ? 'no chat changed' : f.p < 0.05 ? `unlikely to be chance (p = ${f.p.toFixed(3)})` : `could easily be chance (p = ${f.p.toFixed(2)})`);
      flipBox.append(
        h('h3', { class: 'bt-h3' }, `From "${runName(a)}" to "${runName(b)}"`, c.kind === 'noise' ? h('span', { class: 'tag' }, 'same setup both times, so this is just wobble') : null),
        h('div', { class: 'bt-facts' },
          h('span', {}, `Closed without a person: ${c.intercom.up.length} gained, ${c.intercom.down.length} lost, ${chance(c.intercom)}`),
          h('span', {}, `Actually solved: ${c.real.up.length} gained, ${c.real.down.length} lost, ${chance(c.real)}`),
          h('span', {}, `Harmful answers: ${c.harm.down.length} new, ${c.harm.up.length} removed`),
          h('span', {}, `${c.intercom.n} chats in both`)),
        c.intercom.up.length + c.intercom.down.length
          ? table(['Closed without a person', 'Chat', 'Before', 'After', "Reviewer's note on the second run"], [...rows(c.intercom.up, 'Gained'), ...rows(c.intercom.down, 'Lost')])
          : h('div', { class: 'muted small' }, 'No chat changed.'),
      );
    }
    out.append(section('Chats that changed', `Chats that were closed without a person in one run but not the other. Fixes tried so far: ${data.fixesTried}. The more fixes we try, the more likely one looks good by luck. The reviewer's notes are written by a model.`, flipBox));

    // 5. outcome mix
    const ends = (r: Run, end: string) => Object.values(r.scores).filter((s) => s.end === end).length;
    const extra = [...new Set(cols.flatMap((r) => Object.keys(r.summary.labels)))].filter((l) => !LABELS.includes(l));
    out.append(section('How the chats went', 'A reviewer model read every chat and put it in one of these groups. The last rows show replays that stopped early, which is a limit of the test and not a mistake by Hannah.', table(
      ['Outcome', ...cols.map(runName)],
      [...[...LABELS, ...extra].map((l) => [label(l), ...cols.map((r) => String(r.summary.labels[l] ?? 0))]), ['Harmful answers', ...cols.map((r) => String(r.summary.harm))], ['Chats', ...cols.map((r) => String(r.summary.n))], ['Replay ran out of turns', ...cols.map((r) => (r.version === 'actual' ? '–' : String(ends(r, 'max_turns'))))], ['Replay stopped early (could not follow the real chat)', ...cols.map((r) => (r.version === 'actual' ? '–' : String(ends(r, 'diverged'))))]],
    )));

    // 6. asking for a human
    const topics = Object.keys(run.summary.topics).sort((x, y) => run.summary.topics[y]!.n - run.summary.topics[x]!.n);
    out.append(section('Asking for a person', 'Chats where the merchant asked for a human, and how far into the chat they first asked.',
      table(['Run', 'Chats where they asked', 'In message 1', 'Message 2', 'Message 3', 'Message 4 or later', 'Hannah carried on anyway'], cols.map((r) => [runName(r), `${r.summary.asks} of ${r.summary.n} (${pct(r.summary.asks / Math.max(1, r.summary.n), 0)})`, ...['1', '2', '3', '4+'].map((t) => String(r.summary.firstAsk[t] ?? 0)), String(r.summary.keptGoing)])),
      table(['Topic', 'Chats', ...cols.map((r) => `Asked: ${runName(r)}`)], topics.map((t) => [words(t), String(run.summary.topics[t]!.n), ...cols.map((r) => String(r.summary.topics[t]?.asks ?? 0))])),
    ));

    // 7. topics
    out.append(section('Topics', b1 && !run.baseline ? `What the chats were about. Change is against "${runName(b1)}". A topic is flagged when it lost 2 or more chats.` : 'What the chats were about, for this run.', table(
      ['Topic', 'Chats', 'Closed without a person', 'Actually solved', ...(b1 && !run.baseline ? ['Closed, Hannah today', 'Change'] : [])],
      topics.map((t) => {
        const s = run.summary.topics[t]!;
        const b = b1?.summary.topics[t];
        const row: Array<string | HTMLElement> = [words(t), String(s.n), `${s.intercom} (${pct(s.intercom / s.n, 0)})`, `${s.real} (${pct(s.real / s.n, 0)})`];
        if (b1 && !run.baseline) {
          const d = s.intercom - (b?.intercom ?? 0);
          row.push(b ? `${b.intercom} (${pct(b.intercom / b.n, 0)})` : '–', d <= -2 ? h('span', { class: 'bt-worse' }, `${d} chats, worse`) : `${d > 0 ? '+' : ''}${d} chats`);
        }
        return row;
      }),
    )));

    // 8. what changed
    const changed = h('div', {});
    for (const v of data.versions) {
      changed.append(h('h3', { class: 'bt-h3' }, v.baseline ? 'Hannah today' : fixName(v.version, v.lever), v.version === run.version ? h('span', { class: 'tag' }, 'selected') : null));
      if (v.baseline) changed.append(h('div', { class: 'muted small' }, 'A copy of her current guidance and skills, with nothing changed.'));
      if (v.summary) changed.append(h('p', { class: 'bt-p' }, v.summary));
      if (!v.baseline && !v.changes.length) changed.append(h('div', { class: 'muted small' }, 'The lever file for this version was not found.'));
      for (const ch of v.changes) changed.append(h('div', { class: 'bt-change' }, h('div', { class: 'bt-change-title' }, `${ch.title} (${ch.key})`), h('div', { class: 'bt-diff' }, h('div', {}, h('div', { class: 'muted small' }, 'Before'), h('pre', {}, ch.before)), h('div', {}, h('div', { class: 'muted small' }, 'After'), h('pre', {}, ch.after)))));
    }
    out.append(section('What each fix changed', "The piece of Hannah's guidance each fix rewrote, old and new side by side. Only the test copy is changed, never the live Hannah.", changed));

    // 9. runs and their sample
    out.append(section('All runs', 'Practice chats (set A) are the 50 we try fixes on. Held-back chats (set B) are 178 more that stay untouched until a fix is chosen, to check it for real.', table(
      ['Run', 'When', 'Code', 'Chats used', 'Chats', 'Closed without a person', 'Actually solved', 'Against Hannah today'],
      data.runs.map((r) => [runName(r), r.ranOn ? shortDate(r.ranOn) : 'December chats', r.version === 'actual' ? '–' : h('span', { class: 'muted small' }, r.version), setTag(r.set), String(r.summary.n), pct(r.summary.intercom.rate, 0), pct(r.summary.real.rate, 0), r.baseline || r.version === 'actual' || !b1 || r.set !== b1.set ? '–' : pp(r.summary.intercom.rate - b1.summary.intercom.rate)]),
    )));
  }
  draw();
}
