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
interface Run { key: string; version: string; run: number; lever: string; baseline: boolean; set: string; ranOn: string | null; summary: Summary; scores: Record<string, Score>; outside: Record<string, Score>; scoped?: boolean }
interface Chat { id: string; date: string; week: string; topic: string; set: string; group: string; needs: string; why: string }
interface Report {
  intercomAppId: string;
  baseline: string | null;
  fixesTried: number;
  chats: Chat[];
  others: Chat[];
  runs: Run[];
  versions: Array<{ version: string; lever: string; baseline: boolean; summary: string | null; changes: Array<{ key: string; title: string; before: string; after: string }> }>;
  comparisons: Array<{ a: string; b: string; kind: 'noise' | 'lever'; intercom: Flip; real: Flip; harm: Flip }>;
  noise: { intercom: number; real: number } | null;
  topup: { added: number; on: string; heldBefore: number } | null;
  dig: Record<string, { missing: string; detail: string; settledBy: string }>;
  search?: Array<{ run: number; scores: Record<string, { label: string; ires: boolean }> }>;
  chain: { chats: number; wobble: number; baseline: number[]; solvedWobble: number; baselineSolved: number[]; kept: string[]; finished: string | null; steps: Array<{ title: string; lever: string; closed: number | null; solved: number | null; n: number | null; kept: boolean; skipped: boolean; reason: string }> } | null;
}

const LABELS = ['resolved', 'weak', 'correct_handoff', 'avoidable_handoff', 'loop', 'wrong', 'diverged'];
const LABEL_NAMES: Record<string, string> = { resolved: 'Solved', weak: 'Partly answered', correct_handoff: 'Handed off, rightly', avoidable_handoff: 'Handed off, did not need to', loop: 'Went in circles', wrong: 'Wrong answer', diverged: 'Replay drifted from the real chat' };
// Colours follow the page theme. One look for every chart: no axis lines, faint dashed grid, round legend marks.
let C = { actual: '', base: '', pick: '' };
let INK = '';
let CARD = '';
let TXT = { color: '', fontSize: 12.5, fontFamily: 'inherit' };
let VAL = { axisLine: { show: false }, axisTick: { show: false }, axisLabel: TXT, splitLine: { lineStyle: { color: '', type: 'dashed' as const } } };
let CAT = { axisLine: { lineStyle: { color: '' } }, axisTick: { show: false }, axisLabel: TXT, splitLine: { show: false } };
let LEGEND = { top: 0, left: 0, icon: 'circle', itemWidth: 10, itemHeight: 10, itemGap: 14, textStyle: { ...TXT } };
let TIP = { backgroundColor: '', borderColor: '', borderWidth: 1, padding: [8, 10], textStyle: { color: '', fontSize: 13 }, extraCssText: '' };
function setPalette(dark: boolean): void {
  C = dark ? { actual: '#8b9793', base: '#5aa9d6', pick: '#ff8a4c' } : { actual: '#9aa39f', base: '#2f7396', pick: '#d2601f' };
  INK = dark ? '#e7ecea' : '#2b2720';
  CARD = dark ? '#171d20' : '#fffdf8';
  const grid = dark ? '#283136' : '#e9e2d4';
  TXT = { color: dark ? '#9aa6a2' : '#5f584c', fontSize: 12.5, fontFamily: 'inherit' };
  VAL = { axisLine: { show: false }, axisTick: { show: false }, axisLabel: TXT, splitLine: { lineStyle: { color: grid, type: 'dashed' as const } } };
  CAT = { axisLine: { lineStyle: { color: dark ? '#333d42' : '#d9d1c0' } }, axisTick: { show: false }, axisLabel: TXT, splitLine: { show: false } };
  LEGEND = { top: 0, left: 0, icon: 'circle', itemWidth: 10, itemHeight: 10, itemGap: 14, textStyle: { ...TXT, color: dark ? '#cfd8d5' : '#3d382f' } };
  TIP = { backgroundColor: dark ? '#1f272b' : '#fffdf8', borderColor: dark ? '#333d42' : '#e3dccb', borderWidth: 1, padding: [8, 10], textStyle: { color: INK, fontSize: 13 }, extraCssText: 'border-radius:10px;box-shadow:0 6px 20px rgba(0,0,0,.18);' };
}
setPalette(false);
const OUTCOME: Record<string, string> = { resolved: '#2e9e6b', correct_handoff: '#62b8a8', weak: '#e2b24c', avoidable_handoff: '#e58a3d', loop: '#d9654c', wrong: '#c23f3f', diverged: '#9aa39f' };
const BAR_V = { itemStyle: { borderRadius: [5, 5, 0, 0] }, barMaxWidth: 26, barGap: '12%' };
const words = (s: string) => s.replace(/_/g, ' ');
const pp = (d: number) => `${d > 0 ? '+' : ''}${(d * 100).toFixed(0)} pts`;
const setTag = (set: string) => h('span', { class: `tag ${set === 'B' ? 'feature' : 'how_to'}` }, set === 'A' ? 'practice chats (set A)' : set === 'B' ? 'held-back chats (set B)' : /^A\d+$/.test(set) ? `first ${set.slice(1)} practice chats` : `set ${set}`);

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

/** A section that folds. Closed, it shows its title and one takeaway line (its first lead line, or the note). */
function section(title: string, note: string, ...body: Array<HTMLElement | null>): HTMLDetailsElement {
  return fold(true, title, note, body);
}
function fold(hoist: boolean, title: string, note: string, body: Array<HTMLElement | null>): HTMLDetailsElement {
  const first = body.find((b) => b !== null);
  const take = hoist && first?.classList.contains('bt-lead') ? first.textContent ?? '' : '';
  const el = h('details', { class: 'section bt-fold' },
    h('summary', {}, h('h2', {}, title), h('span', { class: 'bt-take' }, take || note)),
    h('div', { class: 'bt-body' }, take ? h('p', { class: 'muted small bt-note' }, note) : null, ...body));
  el.addEventListener('toggle', () => window.dispatchEvent(new Event('resize')));
  return el;
}
function openSection(title: string, note: string, ...body: Array<HTMLElement | null>): HTMLDetailsElement {
  const el = fold(false, title, note, body);
  el.open = true;
  el.classList.add('bt-main');
  return el;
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
  const tested = data.runs.filter((r) => r.version !== 'actual' && !r.scoped);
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
  const themeBtn = h('button', { class: 'btn bt-theme', type: 'button' }, '');
  const applyTheme = (): void => {
    const pref = localStorage.getItem('ngram.btTheme');
    const dark = pref === 'dark' || (pref !== 'light' && window.matchMedia('(prefers-color-scheme: dark)').matches);
    document.documentElement.dataset.btTheme = dark ? 'dark' : 'light';
    setPalette(dark);
    themeBtn.textContent = dark ? 'Light mode' : 'Dark mode';
  };
  applyTheme();
  themeBtn.addEventListener('click', () => {
    localStorage.setItem('ngram.btTheme', document.documentElement.dataset.btTheme === 'dark' ? 'light' : 'dark');
    applyTheme();
    draw();
  });
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    if (localStorage.getItem('ngram.btTheme') || !themeBtn.isConnected) return;
    applyTheme();
    draw();
  });
  body.append(
    h('div', { class: 'pagehead' }, h('h1', {}, 'Hannah backtest'), themeBtn, h('span', { class: 'sub' }, 'Real Kiwi chats from December, played again against a copy of Hannah to see whether a change to her setup would have helped.')),
    h('div', { class: 'bar' }, h('label', {}, 'Show ', select)),
    out,
  );
  const link = (id: string) => h('a', { href: `https://app.intercom.com/a/apps/${data.intercomAppId}/inbox/inbox/conversation/${id}`, target: '_blank', rel: 'noopener noreferrer' }, id);
  const charts: echarts.ECharts[] = [];
  new ResizeObserver(() => charts.forEach((c) => c.resize())).observe(main);
  window.addEventListener('resize', () => charts.forEach((c) => c.resize()));
  main.classList.add('bt-page');

  // Fix lab: propose the next fix and run it, each only on a button press.
  interface Proposal { name: string; title: string; summary: string; why: string; targetTitle: string; oldText: string; newText: string; casesRead: number; rank: number; of: number; likely: number; changes: Array<{ kind: string; title: string; oldText: string; newText: string }>; combines: string[]; testable: boolean; needs: string; considered: number; gaps: string[]; grounded: boolean }
  interface Review { at: string; chatsRead: number; gaps: number; guidance: Array<{ title: string; applied: number; wrong: number; wrongBad: number; causes: string[] }> }
  interface Job { kind: 'suggest' | 'run'; name?: string; status: 'running' | 'done' | 'failed'; phase?: string; error?: string; played: number; scored: number; total: number; tokens: number }
  interface Lab { job: Job | null; proposals: Proposal[]; review: Review | null; cost: { suggest: number; run: number } }
  const labBody = h('div');
  const labEl = openSection('Try another fix', 'Nothing here runs until you press a button. It all happens on the test copy: nothing changes in Intercom or in the live Hannah.', labBody);
  const tok = (n: number) => (n >= 100_000 ? `${(n / 1_000_000).toFixed(2)}M` : `${Math.round(n / 1000)}k`);
  let labTimer = 0;
  let wasRunning = false;
  const act = async (path: string, payload: Record<string, string> = {}): Promise<void> => {
    const r = await fetch(`/api/backtest/lab/${path}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-backtest-action': '1' }, body: JSON.stringify(payload) });
    if (!r.ok) window.alert(((await r.json().catch(() => ({}))) as { error?: string }).error ?? 'That did not work. Try again in a moment.');
    await loadLab();
  };
  async function loadLab(): Promise<void> {
    window.clearTimeout(labTimer);
    const r = await fetch('/api/backtest/lab');
    if (!r.ok) return;
    const lab = (await r.json()) as Lab;
    const job = lab.job;
    const running = job?.status === 'running';
    if (wasRunning && job?.status === 'done' && job.kind === 'run') {
      window.location.reload();
      return;
    }
    wasRunning = running;
    clear(labBody);
    if (job && running) {
      const what = job.name === 'top-up' ? `Adding fixable chats from the held-back set and playing them without a fix (${job.phase ?? 'starting'}).` : job.kind === 'suggest'
        ? 'Reviewing each piece of guidance, then writing the proposals. This usually takes five to ten minutes.'
        : job.phase === 'scoring'
          ? `Chats played. The reviewer is now reading them: ${job.scored} of ${job.total} done.`
          : `Playing the chats again with the fix: ${job.played} of ${job.total} done.`;
      const done = job.kind === 'run' && job.total ? Math.round(((job.played + job.scored) / (job.total * 2)) * 100) : 0;
      labBody.append(
        h('p', { class: 'bt-lead' }, h('span', { class: 'tag feature' }, 'Running'), ' ', what),
        job.kind === 'run' ? h('div', { class: 'bt-progress' }, h('div', { style: `width:${done}%` })) : '',
        h('p', { class: 'muted small' }, `Tokens used so far: ${tok(job.tokens)}. This page updates by itself; you can leave and come back.`),
      );
      labTimer = window.setTimeout(() => void loadLab(), 10_000);
    } else if (job?.status === 'failed') {
      labBody.append(h('p', { class: 'bt-lead' }, h('span', { class: 'tag issue' }, 'Stopped'), ' ', job.error ?? 'The last job did not finish.', ` Tokens used: ${tok(job.tokens)}.`));
    } else if (job?.status === 'done') {
      labBody.append(h('p', { class: 'muted small' }, job.kind === 'run' ? `Last test finished and is in the "Show" list at the top. It used ${tok(job.tokens)} tokens.` : `Last proposal used ${tok(job.tokens)} tokens.`));
    }
    for (const p of lab.proposals) {
      const run = h('button', { class: 'btn primary', type: 'button' }, 'Run this test');
      run.disabled = running;
      run.addEventListener('click', () => {
        if (window.confirm(`Run "${p.title}" on the practice chats? It uses about ${tok(lab.cost.run)} tokens and takes roughly 10 to 15 minutes.`)) void act('run', { name: p.name });
      });
      const drop = h('button', { class: 'btn link', type: 'button' }, 'Discard');
      drop.addEventListener('click', () => void act('discard', { name: p.name }));
      labBody.append(h('div', { class: 'bt-proposal' },
        h('h3', { class: 'bt-h3' }, p.rank ? `${p.rank}. ${p.title}` : `Proposed fix: ${p.title}`, p.rank === 1 && p.of > 1 ? h('span', { class: 'tag how_to' }, 'Best bet') : null),
        h('p', { class: 'bt-p' }, p.testable ? h('span', { class: 'tag how_to' }, 'Can be tested now') : h('span', { class: 'tag issue' }, 'Cannot be tested yet'), p.testable ? '' : ` ${p.needs || 'It needs something built first.'}`),
        p.rank ? h('p', { class: 'muted small bt-note' }, `Ranked ${p.rank} of ${p.of}${p.considered > p.of ? `, picked from ${p.considered} ideas` : ''}. Its own estimate: could turn around about ${p.likely} of the ${p.casesRead} fixable chats that went badly. That is a guess until it is tested.`) : null,
        h('p', { class: 'bt-p' }, h('strong', {}, 'What it would try: '), p.summary),
        h('p', { class: 'bt-p' }, h('strong', {}, 'Why: '), p.why),
        p.combines.length ? h('p', { class: 'bt-p' }, h('span', { class: 'tag feature' }, 'Combo'), ` Merges fixes already tested: ${p.combines.map((c) => c.replace(/[-_]/g, ' ')).join(' + ')}.`) : null,
        ...p.changes.map((ch) => h('details', { class: 'bt-details' }, h('summary', {}, `${ch.kind === 'guidance' ? 'It rewrites a piece of guidance' : ch.kind === 'article' ? 'It rewrites a help article' : 'It adds a help article'}: "${ch.title}". See old and new`),
          h('div', { class: 'bt-diff' }, h('div', {}, h('div', { class: 'muted small' }, 'Now'), h('pre', {}, ch.oldText || '(nothing yet)')), h('div', {}, h('div', { class: 'muted small' }, 'Proposed'), h('pre', {}, ch.newText))))),
        p.grounded ? h('p', { class: 'muted small bt-note' }, 'Its help articles were checked: every step is taken from an existing help article or from what a real agent did, with the source in brackets. The test uses the same text without the brackets.') : null,
        p.gaps.length ? h('details', { class: 'bt-details' }, h('summary', {}, `Left out, because nothing supports it (${p.gaps.length})`), h('ul', { class: 'bt-plain' }, ...p.gaps.map((g) => h('li', {}, g)))) : null,
        h('div', { class: 'bar' }, p.testable ? run : '', drop),
        h('div', { class: 'muted small' }, `Costs about ${tok(lab.cost.run)} tokens each time. Plays all the practice chats once with this fix, then adds the result to this page as a new fix.`),
      ));
    }
    const suggest = h('button', { class: lab.proposals.length ? 'btn' : 'btn primary', type: 'button' }, lab.proposals.length ? 'Suggest five new fixes' : 'Suggest five fixes');
    suggest.disabled = running;
    suggest.addEventListener('click', () => void act('suggest'));
    labBody.append(h('div', { class: 'bar bt-suggest' }, suggest), h('div', { class: 'muted small' }, `Costs about ${tok(lab.cost.suggest)} tokens. Reads the fixable chats that went wrong and the fix log (which chats each tested fix moved), reviews every piece of guidance against all the fixable chats, thinks up about ten ideas (guidance, help articles, mixes, combos of tested fixes) and keeps the best five. It replaces any proposals not yet run. It does not run anything.`));
    const rv = lab.review;
    if (rv && rv.guidance.length) {
      const off = rv.guidance.filter((g) => g.wrong > 0);
      labBody.append(h('details', { class: 'bt-details' },
        h('summary', {}, `Guidance review: ${off.length} of ${rv.guidance.length} pieces of guidance in play went wrong in at least one chat`),
        h('p', { class: 'muted small bt-note' }, `A model read ${rv.chatsRead} fixable chats and marked, for each, which guidance should have shaped the reply and which was not followed or steered Hannah wrong. It also found ${rv.gaps} chats where the help articles shown lacked what she needed. This is a model's reading, not a measurement.`),
        table(['Guidance', 'In play', 'Went wrong', 'Why, in its words'], rv.guidance.filter((g) => g.wrong > 0 || g.applied >= 5).map((g) => [g.title, `${g.applied} chats`, g.wrong ? `${g.wrong} (${g.wrongBad} in chats that went badly)` : '0', g.causes[0] ?? '']))));
    }
  }
  void loadLab();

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
    const baseOthers = base.filter((r) => r.key !== run.key);
    const verdict = (): string => {
      if (!isFix) return baseOthers.length ? 'Nothing was changed in this run. The difference between it and the other run is the normal wobble of the test.' : 'Nothing was changed in this run.';
      if (base.length < 2) return 'Result: there is only one run without the fix, so there is no way yet to tell a real change from chance.';
      const ks = base.map((r) => r.summary.real.k);
      const lo = Math.min(...ks);
      const hi = Math.max(...ks);
      const wobble = hi - lo;
      const k = run.summary.real.k;
      const chatsWord = `${wobble} ${wobble === 1 ? 'chat' : 'chats'}`;
      const span = `Without the fix, two runs of the very same test solved ${lo} and ${hi} chats, a wobble of ${chatsWord}.`;
      if (k > hi + wobble) return `Result: the fix looks like a real improvement. ${span} The fix beat that by more than the wobble. It still has to hold on chats it was not tuned on.`;
      if (k < lo - wobble) return `Result: the fix looks like it made things worse. ${span} The fix fell below that by more than the wobble.`;
      return `Result: no real change. ${span} The fix landed inside that wobble, so it did not clearly help or hurt.`;
    };
    // Second number: chats closed without a person, judged by the same wobble rule.
    const quality = (): HTMLElement | null => {
      if (!isFix || base.length < 2) return null;
      const ks = base.map((r) => r.summary.intercom.k);
      const lo = Math.min(...ks);
      const hi = Math.max(...ks);
      const k = run.summary.intercom.k;
      const [name, cls] = k > hi + (hi - lo) ? ['More chats closed', 'how_to'] : k < lo - (hi - lo) ? ['Fewer chats closed', 'issue'] : ['Closing held', 'how_to'];
      return h('p', { class: 'bt-lead bt-quality' }, h('span', { class: `tag ${cls}` }, name), ' ', `Closed without a person: ${k} of ${run.summary.n} with the fix, ${lo} and ${hi} without it${actual ? `, ${actual.summary.intercom.k} in the real chats` : ''}. A chat can close without being solved, for example when the merchant just leaves, so this is the second number, not the main one.`);
    };
    const fixInfo = data.versions.find((v) => v.version === run.version);
    const tried = isFix
      ? h('p', { class: 'bt-lead' }, h('strong', {}, 'What we tried: '), fixInfo?.summary ?? 'One change to her setup. See "What each fix changed" below.')
      : h('p', { class: 'bt-lead' }, h('strong', {}, 'What this is: '), 'Hannah as she is today. The same real chats were played again against a copy of her current setup, with nothing changed. It is the starting point every fix is compared with.');
    const second = isFix ? `Without the fix${base.length > 1 ? ` (avg of ${base.length} runs)` : ''}` : 'Same test, run again';
    const n = run.summary.n;
    const meanK = (rs: Run[]) => (rs.length ? rs.reduce((t, r) => t + r.summary.real.k, 0) / rs.length : null);
    const baseK = isFix ? meanK(base) : (baseOthers[0]?.summary.real.k ?? null);
    const baseKs = base.map((r) => r.summary.real.k);
    const wobbleK = baseKs.length > 1 ? Math.max(...baseKs) - Math.min(...baseKs) : 0;
    const diff = isFix && baseK !== null ? run.summary.real.k - baseK : null;
    // Same rule as the result line: only a move bigger than the wobble counts as better or worse.
    const kNow = run.summary.real.k;
    const tone = diff === null ? '' : baseKs.length > 1 && kNow > Math.max(...baseKs) + wobbleK ? 'good' : baseKs.length > 1 && kNow < Math.min(...baseKs) - wobbleK ? 'bad' : 'flat';
    const one = (v: number) => (Number.isInteger(v) ? String(v) : v.toFixed(1));
    const card = (label: string, k: number | null, cls: string, chip: HTMLElement | null = null) => h('div', { class: `bt-stat ${cls}` },
      h('div', { class: 'bt-stat-label' }, label),
      h('div', { class: 'bt-stat-num' }, k === null ? '–' : `${Math.round((k / n) * 100)}%`),
      h('div', { class: 'bt-stat-sub' }, k === null ? '' : `${one(k)} of ${n} chats`),
      chip);
    const chip = diff === null ? null : h('div', { class: `bt-chip ${tone}` }, `${diff > 0 ? '+' : ''}${one(diff)} ${Math.abs(diff) === 1 ? 'chat' : 'chats'}${tone === 'flat' ? ', inside the normal wobble' : ''}`);
    const results = h('div', {},
      h('div', { class: 'bt-stat-title' }, 'Chats actually solved'),
      h('div', { class: 'bt-stats' },
        card(isFix ? 'With the fix' : 'This run', run.summary.real.k, 'pick', chip),
        card(second, baseK, 'base'),
        card('Real chats', actual ? actual.summary.real.k : null, 'actual')));
    const aside = data.others.filter((c) => c.id in run.outside);
    const countOf = (g: string) => aside.filter((c) => c.group === g).length;
    const scope = aside.length
      ? h('p', { class: 'muted small bt-scope' }, `Scored on the ${n} practice chats that better guidance could solve. ${aside.length} more are set aside in their own section below, because no guidance change can close them: ${countOf('billing')} billing, ${countOf('product')} that need a product change, ${countOf('team')} that need a person${countOf('unsettled') ? `, ${countOf('unsettled')} that were never settled in real life` : ''}.`)
      : null;
    const range = (r: Run, rate: (s: Summary) => Rate) => `${rate(r.summary).k} of ${r.summary.n}, ${pct(rate(r.summary).rate, 0)} (95% range ${pct(rate(r.summary).lo, 0)} to ${pct(rate(r.summary).hi, 0)})`;
    const details = h('details', { class: 'bt-details' }, h('summary', {}, 'Details: each run and its range'),
      h('div', { class: 'bt-tags' }, setTag(run.set)),
      table(['Run', 'Actually solved, with 95% range', 'Closed without a person, with 95% range'], cols.map((r) => [runName(r), range(r, (s) => s.real), range(r, (s) => s.intercom)])));
    out.append(openSection(isFix ? fixName(run.version, run.lever) : runName(run), `${run.summary.n} real Kiwi chats, played again.`,
      tried,
      results,
      scope,
      h('p', { class: 'bt-lead bt-verdict' }, verdict()),
      quality(),
      h('details', { class: 'bt-details' }, h('summary', {}, 'What these words mean'), h('ul', { class: 'bt-plain' },
        h('li', {}, h('strong', {}, 'Actually solved: '), 'the main score. A reviewer model read every chat and judged whether the merchant got a correct, complete answer without a person.'),
        h('li', {}, h('strong', {}, 'Closed without a person: '), 'the second number. The chat ended with no handoff to the team. This is how Intercom counts a chat as resolved, even if the merchant just left.'),
        h('li', {}, h('strong', {}, 'Real chats: '), 'what actually happened in Intercom in December, with the real Hannah and the real merchant.'),
        h('li', {}, h('strong', {}, 'Without the fix: '), 'the same chats played again against a copy of Hannah as she is today, twice, to see how much the numbers move on their own.'))),
      details));

    // 1b. chats that fail in every run without a fix: read these before any fix is tried
    if (base.length > 1) {
      const dig = data.dig ?? {};
      const closer = (data.search ?? []).length > 1 ? data.search! : null;
      if (closer) {
        const count = (scores: Record<string, { label: string; ires: boolean }>, f: (s: { label: string; ires: boolean }) => boolean) => chats.filter((c) => scores[c.id] && f(scores[c.id]!)).length;
        const row = (name: string, runs: Array<Record<string, { label: string; ires: boolean }>>) => [name, runs.map((r) => count(r, (s) => s.label === 'resolved')).join(' and '), runs.map((r) => count(r, (s) => s.ires)).join(' and ')];
        out.append(section(`Closer test: the right articles now reach Hannah`, `The first test searched help articles by keyword only, so it often handed the stand-in Hannah the wrong articles, above all when the merchant did not write in English. The closer test writes short English search queries from the chat and ranks articles by meaning as well as keywords. It also uses a stricter stand-in merchant and the refreshed help center copy, so the gain is not from the search alone. Counts are out of ${chats.length} chats, one number per run. No fix is applied in any row.`,
          h('div', { class: 'bt-narrow' }, table(['Test', 'Solved', 'Closed without a person'], [
            row('Closer test', closer.map((r) => r.scores)),
            row('First test', base.map((r) => r.scores)),
            ...(actual ? [row('Real chats', [actual.scores])] : []),
          ]))));
      }
      const nb: Array<{ scores: Record<string, { label: string; ires: boolean }> }> = closer ?? base;
      const solvedIn = (id: string) => nb.filter((r) => r.scores[id]?.label === 'resolved').length;
      const closedIn = (id: string) => nb.filter((r) => r.scores[id]?.ires).length;
      const never = chats.filter((c) => solvedIn(c.id) === 0).sort((a, b) => closedIn(a.id) - closedIn(b.id));
      const neverClosed = never.filter((c) => closedIn(c.id) === 0).length;
      const MISSING: Record<string, string> = { not_settled: 'Never settled in real life', store_data: 'Could not see the store', account_data: 'Could not see the account', wrong_article: 'Right article not shown', fact_not_in_articles: 'Fact is in no article', skill: 'Skill path', behaviour: 'Had what she needed', person_work: 'Needs a person' };
      const read = never.filter((c) => dig[c.id]).length;
      if (never.length) out.append(section(`Never solved without a fix: ${never.length} of ${chats.length} chats`, `These chats were not solved in any of the ${nb.length} runs of Hannah as she is today${closer ? ' on the closer test' : ''}, and ${neverClosed} of them never closed either. A chat that fails every time points at something missing from the test or from her setup, not at wording, so these are read first. ${read ? `${read} have been read closely against the real chat.` : 'None has been read closely yet.'}`,
        h('div', { class: 'bt-narrow' }, table(['Chat', 'Topic', 'Closed', 'Real chat', 'What was missing'], never.map((c) => [
          c.id,
          c.topic,
          `${closedIn(c.id)} of ${nb.length}`,
          actual?.scores[c.id] ? (actual.scores[c.id]!.label === 'resolved' ? 'Solved' : 'Not solved') : '–',
          dig[c.id] ? h('span', {}, h('strong', {}, MISSING[dig[c.id]!.missing] ?? dig[c.id]!.missing), `. ${dig[c.id]!.detail}`) : 'Not read yet',
        ])))));
    }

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
    const lineColor = (r: Run) => (r.version === 'actual' ? C.actual : r.baseline ? C.base : r.key === run.key ? C.pick : '#a78bdb');
    const curveKey = h('div', { class: 'bt-legend' }, ...lineRuns.map((r) => { const dot = h('i', { class: 'bt-dot' }); dot.style.background = lineColor(r); return h('span', {}, dot, `${runName(r)}: `, h('strong', {}, String(cum(r).at(-1) ?? 0))); }));
    out.append(section('Chats closed, added up over the month', 'Each line goes up by one every time a chat was closed without a person. The line that ends highest closed the most. The shaded area is the gap between the two "Hannah today" runs: a fix that ends inside it has not really changed anything. The number after each name is where its line ends.', curveKey, curveEl));
    const curve = echarts.init(curveEl);
    charts.push(curve);
    curve.setOption({
      animation: false,
      grid: { left: 36, right: 16, top: 12, bottom: 28 },
      tooltip: { ...TIP, trigger: 'axis', axisPointer: { type: 'line', lineStyle: { color: TXT.color, type: 'dashed' } } },
      legend: { show: false },
      xAxis: { type: 'category', data: chats.map((c) => shortDate(c.date.slice(0, 10))), boundaryGap: false, ...CAT },
      yAxis: { type: 'value', minInterval: 1, ...VAL },
      series: [
        ...(base.length > 1
          ? [
              { type: 'line', data: low, stack: 'band', symbol: 'none', lineStyle: { opacity: 0 }, tooltip: { show: false }, silent: true },
              { type: 'line', data: high.map((v, i) => v - low[i]!), stack: 'band', symbol: 'none', lineStyle: { opacity: 0 }, areaStyle: { color: C.base, opacity: 0.18 }, tooltip: { show: false }, silent: true },
            ]
          : []),
        ...lineRuns.map((r) => ({ name: runName(r), type: 'line', step: 'end', symbol: 'none', data: cum(r), lineStyle: { width: r.key === run.key ? 3.5 : 2, cap: 'round', join: 'round', type: r.version === 'actual' ? 'dashed' : 'solid' }, color: lineColor(r),
          ...(r.key === run.key && !r.baseline ? { areaStyle: { color: { type: 'linear', x: 0, y: 0, x2: 0, y2: 1, colorStops: [{ offset: 0, color: `${C.pick}55` }, { offset: 1, color: `${C.pick}00` }] } } } : {}) })),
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
      grid: { left: 40, right: 16, top: barRuns.length > 2 ? 62 : 40, bottom: 28 },
      tooltip: { ...TIP, trigger: 'axis', valueFormatter: (v: unknown) => (v === null || v === undefined ? 'no chats' : `${String(v)}%`) },
      legend: LEGEND,
      xAxis: { type: 'category', data: weeks.map((w) => shortDate(w)), ...CAT },
      yAxis: { type: 'value', max: 100, ...VAL, axisLabel: { ...TXT, formatter: '{value}%' } },
      series: barRuns.map((r) => ({ name: runName(r), type: 'bar', ...BAR_V, data: weekly(r), color: r.version === 'actual' ? C.actual : r.baseline && r.key !== run.key ? C.base : r.baseline ? C.base : C.pick })),
    });

    // 4. flips
    const cmps = data.comparisons.filter((c) => c.b === run.key || (run.baseline && c.a === run.key));
    const flipBox = h('div', {});
    if (!cmps.length) flipBox.append(h('div', { class: 'muted' }, 'Nothing to compare this run with.'));
    for (const c of cmps) {
      const a = data.runs.find((r) => r.key === c.a)!;
      const b = data.runs.find((r) => r.key === c.b)!;
      const n = (count: number) => `${count} ${count === 1 ? 'chat' : 'chats'}`;
      const luck = (f: Flip) => (f.p < 0.05 ? 'That is more than luck would explain.' : 'That is too small a difference to tell from luck.');
      const { up, down } = c.intercom;
      const lines: string[] = [];
      if (c.kind === 'noise') lines.push(up.length + down.length ? `Nothing was changed between these two runs. Even so, ${n(up.length)} got closed only the second time and ${n(down.length)} only the first time. That is the normal wobble of the test.` : 'Nothing was changed between these two runs, and every chat came out the same.');
      else if (up.length + down.length === 0) lines.push('With the fix, every chat came out the same as before.');
      else lines.push(`With the fix, ${n(up.length)} got closed without a person that ${up.length === 1 ? 'was' : 'were'} not before, and ${n(down.length)} that ${down.length === 1 ? 'was' : 'were'} closed before ${down.length === 1 ? 'was' : 'were'} not this time. ${luck(c.intercom)}`);
      if (c.real.up.length + c.real.down.length) lines.push(`Looking only at chats that were actually solved: ${c.real.up.length} more, ${c.real.down.length} fewer. ${luck(c.real)}`);
      if (c.harm.down.length) lines.push(`${n(c.harm.down.length)} got a harmful answer that did not before.`);
      const card = (id: string, gained: boolean) => h('div', { class: 'bt-flip' },
        h('div', {}, h('span', { class: `tag ${gained ? 'how_to' : 'issue'}` }, gained ? 'Now closed' : 'No longer closed'), ' ', link(id)),
        h('div', { class: 'bt-flip-ba' }, `Before: ${label(a.scores[id]?.label) || 'unknown'}. After: ${label(b.scores[id]?.label) || 'unknown'}.`),
        h('div', { class: 'muted small' }, endNote(b.scores[id]) + (b.scores[id]?.reason ?? '')));
      flipBox.append(
        h('h3', { class: 'bt-h3' }, c.kind === 'noise' ? `"${runName(a)}" against "${runName(b)}"` : `"${runName(b)}" against "${runName(a)}"`),
        ...lines.map((t) => h('p', { class: 'bt-p' }, t)),
        ...up.map((id) => card(id, true)),
        ...down.map((id) => card(id, false)),
      );
    }
    out.append(section('Chats that changed', `Chats that came out differently between two runs, with the reviewer model's note on each. Fixes tried so far: ${data.fixesTried}.`, flipBox));

    // 4b. the fix log: what each tested fix clearly moved, against both runs without a fix
    const tested = data.runs.filter((r) => !r.baseline && r.version !== 'actual' && r.set === run.set && r.run === 1);
    if (tested.length && base.length) {
      const ids = data.chats.filter((c) => base.every((r) => c.id in r.scores)).map((c) => c.id);
      const baseClosed = (id: string) => base.filter((r) => r.scores[id]?.ires).length;
      const gained = (r: Run) => ids.filter((id) => r.scores[id]?.ires && baseClosed(id) === 0);
      const lost = (r: Run) => ids.filter((id) => r.scores[id] && !r.scores[id]!.ires && baseClosed(id) === base.length);
      const moved = ids.filter((id) => tested.some((r) => gained(r).includes(id) || lost(r).includes(id)));
      const anyGain = ids.filter((id) => tested.some((r) => gained(r).includes(id)));
      const allGain = anyGain.filter((id) => tested.every((r) => gained(r).includes(id)));
      const wobbly = ids.filter((id) => baseClosed(id) > 0 && baseClosed(id) < base.length).length;
      const short = (r: Run) => `Fix ${fixNumber.get(r.version) ?? '?'}`;
      const n = (count: number) => `${count} ${count === 1 ? 'chat' : 'chats'}`;
      const take = tested.map((r) => `${short(r)} newly closed ${gained(r).length} and lost ${lost(r).length}`).join('. ') + '.'
        + (tested.length > 1 ? ` Between them the fixes newly closed ${n(anyGain.length)}; ${allGain.length} of those closed under every fix. ${anyGain.length > allGain.length ? 'The rest were won by only some fixes, which is what a combo would try to keep.' : 'They won the same chats, so a combo of them has little to add.'}` : '');
      const mark = (r: Run, id: string) => h('span', { class: r.scores[id]?.ires ? 'bt-yes' : 'bt-no' }, r.scores[id]?.ires ? 'Closed' : 'Not closed');
      const topicOf = new Map(data.chats.map((c) => [c.id, c.topic]));
      out.append(section('Fix log: which chats each fix moved', 'Kept for every fix that has been tested. A chat counts as newly closed only if it closed with the fix and in neither run without one, and as lost only if it closed in both runs without a fix and not with it.',
        h('p', { class: 'bt-lead' }, take),
        h('p', { class: 'muted small bt-note' }, `${wobbly} of the ${ids.length} chats came out differently between the two runs with no fix at all, so they are left out of the counts above.`),
        moved.length ? h('div', { class: 'bt-narrow' }, table(['Chat', 'No fix', ...tested.map(short)],
          moved.map((id) => [h('span', {}, link(id), h('div', { class: 'muted small' }, words(topicOf.get(id) ?? ''))), baseClosed(id) ? `Closed, ${baseClosed(id)} of ${base.length}` : 'Not closed', ...tested.map((r) => mark(r, id))]))) : h('div', { class: 'muted' }, 'No fix has clearly moved a chat yet.'),
      ));
    }

    // 5 to 7: one bar chart each, a plain takeaway on top, the full table under Details
    const mean = (f: (r: Run) => number) => (base.length ? base.reduce((n, r) => n + f(r), 0) / base.length : 0);
    const tidy = (v: number) => Math.round(v * 10) / 10;
    const baseName = isFix ? `Without the fix${base.length > 1 ? ' (average)' : ''}` : `Hannah today${base.length > 1 ? ' (average of runs)' : ''}`;
    const trio: Array<{ name: string; cls: string; of: (g: (r: Run) => number) => number; n: number }> = [
      ...(isFix ? [{ name: 'With the fix', cls: 'pick', of: (g: (r: Run) => number) => g(run), n: run.summary.n }] : []),
      ...(base.length ? [{ name: baseName, cls: 'base', of: (g: (r: Run) => number) => mean(g), n: base[0]!.summary.n }] : []),
      ...(actual ? [{ name: 'Real chats', cls: 'actual', of: (g: (r: Run) => number) => g(actual), n: actual.summary.n }] : []),
    ];
    const legend = () => h('div', { class: 'bt-legend' }, ...trio.map((t) => h('span', {}, h('i', { class: `bt-dot ${t.cls}` }), t.name)));
    /** One block per category: a thin bar and its number for each of the runs being compared. */
    const bars3 = (cats: string[], value: (r: Run, i: number) => number): HTMLElement => {
      const max = Math.max(1, ...cats.flatMap((_, i) => trio.map((t) => t.of((r) => value(r, i)))));
      return h('div', { class: 'bt-meters' }, legend(), ...cats.map((cat, i) => h('div', { class: 'bt-meter' },
        h('div', { class: 'bt-meter-name' }, cat),
        ...trio.map((t) => {
          const v = tidy(t.of((r) => value(r, i)));
          const bar = h('div', { class: `bt-bar ${t.cls}` });
          bar.style.width = `${(v / max) * 100}%`;
          return h('div', { class: 'bt-meter-row', title: t.name }, h('div', { class: 'bt-track' }, bar), h('span', { class: 'bt-val' }, String(v)));
        }))));
    };
    /** One full-width bar per run, split by how the chats went. */
    const split = (labels: string[]): HTMLElement => h('div', { class: 'bt-split' },
      ...trio.map((t) => {
        const bar = h('div', { class: 'bt-split-bar' });
        for (const l of labels) {
          const v = tidy(t.of((r) => r.summary.labels[l] ?? 0));
          if (!v) continue;
          const seg = h('div', { class: 'bt-seg', title: `${label(l)}: ${v}` }, (v / t.n) >= 0.07 ? String(v) : '');
          seg.style.flex = `${v} 0 0`;
          seg.style.background = OUTCOME[l] ?? '#9aa39f';
          bar.append(seg);
        }
        return h('div', { class: 'bt-split-row' }, h('div', { class: 'bt-meter-name' }, t.name), bar);
      }),
      h('div', { class: 'bt-legend' }, ...labels.map((l) => { const dot = h('i', { class: 'bt-dot' }); dot.style.background = OUTCOME[l] ?? '#9aa39f'; return h('span', {}, dot, label(l)); })));
    const fold = (title: string, ...body: HTMLElement[]) => h('details', { class: 'bt-details' }, h('summary', {}, title), ...body);
    const lead = (text: string) => h('p', { class: 'bt-lead' }, text);
    const vs = (mine: number, theirs: number, fewer: string, more: string, same: string) => (mine < theirs ? fewer : mine > theirs ? more : same);
    const baseWord = isFix ? 'without it' : 'in the real chats';
    const other = (f: (r: Run) => number) => (isFix ? mean(f) : actual ? f(actual) : 0);
    const subject = isFix ? 'With the fix' : 'With Hannah as she is today';

    // Real chats only: asking for a person over time, by how early they asked and by topic
    if (actual) {
      const allReal = { ...actual.scores, ...actual.outside };
      const real = [...data.chats, ...data.others].filter((c) => c.id in allReal).sort((x, y) => x.date.localeCompare(y.date));
      const rWeeks = [...new Set(real.map((c) => c.week))].sort();
      const inWeek = (w: string) => real.filter((c) => c.week === w);
      const turnOf = (id: string) => allReal[id]!.ask;
      const bands: Array<[string, (t: number) => boolean, string]> = [['Asked in message 1', (t) => t === 1, '#a8421d'], ['In message 2 or 3', (t) => t === 2 || t === 3, '#c98a2b'], ['In message 4 or later', (t) => t >= 4, '#d9c9a3']];
      const share = (w: string, test: (t: number) => boolean) => {
        const cs = inWeek(w);
        return cs.length ? Math.round((cs.filter((c) => { const t = turnOf(c.id); return t !== null && test(t); }).length / cs.length) * 100) : 0;
      };
      const asked = real.filter((c) => turnOf(c.id) !== null);
      const trendEl = h('div', { class: 'bt-chart' });
      const byTopic = [...new Set(real.map((c) => c.topic))].map((t) => {
        const cs = real.filter((c) => c.topic === t);
        const as = cs.map((c) => turnOf(c.id)).filter((x): x is number => x !== null).sort((x, y) => x - y);
        return { t, n: cs.length, asked: as.length, first: as.filter((x) => x === 1).length, mid: as.length ? as[Math.floor((as.length - 1) / 2)]! : null };
      }).sort((x, y) => y.asked - x.asked || y.n - x.n);
      const top = byTopic[0];
      // TLDR: earlier weeks against later weeks, overall and for the topic that moved most.
      const cut = rWeeks[Math.ceil(rWeeks.length / 2)] ?? '';
      const part = (cs: typeof real) => ({ n: cs.length, a: cs.filter((c) => turnOf(c.id) !== null).length });
      const early = (cs: typeof real) => part(cs.filter((c) => c.week < cut));
      const late = (cs: typeof real) => part(cs.filter((c) => c.week >= cut));
      const rate = (x: { n: number; a: number }) => (x.n ? x.a / x.n : 0);
      const trust = (x: { n: number }, y: { n: number }, diff: number) => (Math.min(x.n, y.n) >= 30 && Math.abs(diff) >= 0.15 ? '' : ` With only ${x.n} and ${y.n} chats, that is too small to trust yet.`);
      let tldr = 'Not enough weeks yet to compare earlier with later.';
      if (rWeeks.length >= 2 && cut) {
        const e = early(real);
        const l = late(real);
        const d = rate(l) - rate(e);
        tldr = `Asking for a person ${d < -0.005 ? 'dropped' : d > 0.005 ? 'rose' : 'stayed level'}: ${pct(rate(e), 0)} of chats before ${shortDate(cut)} (${e.a} of ${e.n}), ${pct(rate(l), 0)} since (${l.a} of ${l.n}).${trust(e, l, d)}`;
        const moved = byTopic.map((r) => ({ t: r.t, e: early(real.filter((c) => c.topic === r.t)), l: late(real.filter((c) => c.topic === r.t)) })).filter((m) => m.e.n >= 3 && m.l.n >= 3).sort((x, y) => Math.abs(rate(y.l) - rate(y.e)) - Math.abs(rate(x.l) - rate(x.e)))[0];
        if (moved) tldr += ` Biggest move by topic: ${words(moved.t)}, ${moved.e.a} of ${moved.e.n} before and ${moved.l.a} of ${moved.l.n} since.${trust(moved.e, moved.l, rate(moved.l) - rate(moved.e))}`;
      }
      const topicAsks = table(['Topic', 'Chats', 'Asked', 'In message 1', 'Usual message'], byTopic.map((r) => [words(r.t), String(r.n), `${r.asked} (${pct(r.asked / r.n, 0)})`, String(r.first), r.mid === null ? '–' : String(r.mid)]));
      topicAsks.classList.add('bt-narrow');
      out.append(section('Asking for a person, over time (real chats)', 'From the real December chats, not the replay. Each bar is one week: the share of chats where the merchant asked for a human, split by how early they asked.',
        h('p', { class: 'bt-lead' }, h('strong', {}, 'TL;DR: '), tldr),
        lead(`In the real chats, ${asked.length} of ${real.length} merchants asked for a person, and ${asked.filter((c) => turnOf(c.id) === 1).length} of them asked in their very first message.${top && top.asked ? ` The topic with the most asks was ${words(top.t)} (${top.asked} of ${top.n} chats).` : ''}`),
        trendEl,
        topicAsks,
        h('div', { class: 'muted small' }, `This covers ${real.length} chats over ${rWeeks.length} weeks, so single weeks and small topics swing a lot. It grows only when more real chats are pulled and reviewed.`),
      ));
      const trend = echarts.init(trendEl);
      charts.push(trend);
      trend.setOption({
        animation: false,
        grid: { left: 40, right: 16, top: 52, bottom: 28 },
        tooltip: { ...TIP, trigger: 'axis', valueFormatter: (v: unknown) => `${String(v)}% of chats` },
        legend: LEGEND,
        xAxis: { type: 'category', data: rWeeks.map((w) => `${shortDate(w)} (${inWeek(w).length})`), ...CAT },
        yAxis: { type: 'value', ...VAL, axisLabel: { ...TXT, formatter: '{value}%' } },
        series: bands.map(([name, test, color]) => ({ name, type: 'bar', stack: 'asks', barMaxWidth: 44, color, itemStyle: { borderColor: CARD, borderWidth: 2, borderRadius: 4 }, data: rWeeks.map((w) => share(w, test)) })),
      });
    }

    // 5. asking for a person
    const topics = Object.keys(run.summary.topics).sort((x, y) => run.summary.topics[y]!.n - run.summary.topics[x]!.n);
    const askCats = ['Asked for a person', 'Asked in message 1', 'Asked in message 2', 'Asked in message 3', 'Asked in message 4 or later', 'Hannah carried on anyway'];
    const askVal = (r: Run, i: number) => (i === 0 ? r.summary.asks : i === 5 ? r.summary.keptGoing : (r.summary.firstAsk[['1', '2', '3', '4+'][i - 1]!] ?? 0));
    const asksMine = run.summary.asks;
    const asksOther = other((r) => r.summary.asks);
    out.append(section('Asking for a person', 'How many merchants asked for a human, and how early in the chat.',
      lead(`${subject}, ${vs(asksMine, asksOther, 'fewer merchants asked for a person', 'more merchants asked for a person', 'the same number of merchants asked for a person')}: ${asksMine} of ${run.summary.n}, against ${tidy(asksOther)} ${baseWord}.`),
      bars3(askCats, askVal),
      fold('Details: every run, and asks by topic',
        table(['Run', 'Chats where they asked', 'In message 1', 'Message 2', 'Message 3', 'Message 4 or later', 'Hannah carried on anyway'], cols.map((r) => [runName(r), `${r.summary.asks} of ${r.summary.n} (${pct(r.summary.asks / Math.max(1, r.summary.n), 0)})`, ...['1', '2', '3', '4+'].map((t) => String(r.summary.firstAsk[t] ?? 0)), String(r.summary.keptGoing)])),
        table(['Topic', 'Chats', ...cols.map((r) => `Asked: ${runName(r)}`)], topics.map((t) => [words(t), String(run.summary.topics[t]!.n), ...cols.map((r) => String(r.summary.topics[t]?.asks ?? 0))]))),
    ));

    // 6. how the chats went
    const ends = (r: Run, end: string) => Object.values(r.scores).filter((s) => s.end === end).length;
    const extra = [...new Set(cols.flatMap((r) => Object.keys(r.summary.labels)))].filter((l) => !LABELS.includes(l));
    const allLabels = [...LABELS, ...extra];
    const goodOf = (r: Run) => (r.summary.labels.resolved ?? 0) + (r.summary.labels.correct_handoff ?? 0);
    out.append(section('How the chats went', 'A reviewer model read every chat and put it in one of these groups.',
      lead(`${subject}, ${goodOf(run)} of ${run.summary.n} chats went the right way (solved, or handed off when they should be), against ${tidy(other(goodOf))} ${baseWord}.`),
      split(['resolved', 'correct_handoff', ...allLabels.filter((l) => l !== 'resolved' && l !== 'correct_handoff')]),
      fold('Details: every run, and replays that stopped early', table(
        ['Result', ...cols.map(runName)],
        [...allLabels.map((l) => [label(l), ...cols.map((r) => String(r.summary.labels[l] ?? 0))]), ['Harmful answers', ...cols.map((r) => String(r.summary.harm))], ['Chats', ...cols.map((r) => String(r.summary.n))], ['Replay ran out of turns', ...cols.map((r) => (r.version === 'actual' ? '–' : String(ends(r, 'max_turns'))))], ['Replay stopped early (could not follow the real chat)', ...cols.map((r) => (r.version === 'actual' ? '–' : String(ends(r, 'diverged'))))]],
      ), h('div', { class: 'muted small' }, 'A replay that stopped early is a limit of the test, not a mistake by Hannah.')),
    ));

    // 7. topics
    const closedIn = (r: Run, t: string) => r.summary.topics[t]?.intercom ?? 0;
    const worse = isFix ? topics.filter((t) => closedIn(run, t) - mean((r) => closedIn(r, t)) <= -2) : [];
    const better = isFix ? topics.filter((t) => closedIn(run, t) - mean((r) => closedIn(r, t)) >= 2) : [];
    const topicLine = !isFix
      ? 'Chats closed without a person, by what the chat was about.'
      : worse.length
        ? `The fix lost 2 or more chats on: ${worse.map(words).join(', ')}.${better.length ? ` It gained 2 or more on: ${better.map(words).join(', ')}.` : ''}`
        : better.length
          ? `The fix gained 2 or more chats on: ${better.map(words).join(', ')}. No topic got clearly worse.`
          : 'No topic moved by 2 or more chats with the fix.';
    out.append(section('By topic', 'Chats closed without a person, by what the chat was about. The number after each topic is how many chats it had.',
      lead(topicLine),
      bars3(topics.map((t) => `${words(t)} (${run.summary.topics[t]!.n})`), (r, i) => closedIn(r, topics[i]!)),
      fold('Details: every topic', table(
        ['Topic', 'Chats', 'Closed without a person', 'Actually solved', ...(b1 && isFix ? ['Closed, Hannah today run 1', 'Change'] : [])],
        topics.map((t) => {
          const s = run.summary.topics[t]!;
          const b = b1?.summary.topics[t];
          const row: Array<string | HTMLElement> = [words(t), String(s.n), `${s.intercom} (${pct(s.intercom / s.n, 0)})`, `${s.real} (${pct(s.real / s.n, 0)})`];
          if (b1 && isFix) {
            const d = s.intercom - (b?.intercom ?? 0);
            row.push(b ? `${b.intercom} (${pct(b.intercom / b.n, 0)})` : '–', d <= -2 ? h('span', { class: 'bt-worse' }, `${d} chats, worse`) : `${d > 0 ? '+' : ''}${d} chats`);
          }
          return row;
        }),
      )),
    ));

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
    if (aside.length) {
      const closedIn = (r: Run | null, ids: string[]) => (r ? ids.filter((id) => r.outside[id]?.ires).length : null);
      const tagOf = (c: Chat): [string, string] => (c.group === 'unsettled' ? ['No real answer', 'other'] : c.group === 'billing' ? (c.needs === 'lookup' ? ['Needs a billing lookup', 'billing'] : ['Billing, needs a person', 'issue']) : c.group === 'product' ? ['Needs a product change', 'feature'] : ['Needs a person', 'issue']);
      const block = (g: string, title: string, note: string): HTMLElement | null => {
        const cs = aside.filter((c) => c.group === g);
        if (!cs.length) return null;
        const ids = cs.map((c) => c.id);
        return h('div', { class: 'bt-aside' },
          h('h3', { class: 'bt-h3' }, `${title} (${cs.length})`),
          h('p', { class: 'bt-p' }, note),
          h('p', { class: 'muted small' }, `Closed without a person: ${closedIn(actual, ids) ?? '–'} of ${cs.length} in the real chats, ${closedIn(run, ids) ?? '–'} of ${cs.length} ${isFix ? 'with the fix' : 'in this run'}.`),
          ...cs.map((c) => h('div', { class: 'bt-flip' }, h('div', {}, h('span', { class: `tag ${tagOf(c)[1]}` }, tagOf(c)[0]), ' ', link(c.id), h('span', { class: 'muted small' }, ` ${words(c.topic)}`)), h('div', { class: 'muted small' }, c.why))));
      };
      const lookups = aside.filter((c) => c.needs === 'lookup').length;
      out.append(section('Set aside: chats guidance cannot fix', 'These chats are not in the score above, so they cannot drag a fix down or flatter it. They were sorted by a model from a short summary of each real chat.',
        h('p', { class: 'bt-lead' }, `${aside.length} of the ${n + aside.length} practice chats are set aside: ${countOf('billing')} billing, ${countOf('product')} that need a product change, ${countOf('team')} that need a person${countOf('unsettled') ? `, ${countOf('unsettled')} that were never settled in real life` : ''}.`),
        block('billing', 'Billing', `About the merchant's own charges, plan or refund. ${lookups} of these could likely be answered if Hannah could see the account (the billing lookup, not wired yet). The rest need a person to act, such as a refund or a credit.`),
        block('product', 'Needs a product change', 'The merchant asked for something the app has no self-serve way to do, such as an export, so the team has to do it by hand.'),
        block('team', 'Needs a person', "A bug, or work inside the merchant's store or theme, that only a teammate can do."),
        countOf('unsettled') ? block('unsettled', 'Never settled in real life', 'The merchant stopped replying before anyone found the cause or confirmed a fix, so there is no known answer to score Hannah against. Found by reading each chat that was never solved in any run.') : null));
    }
    out.children[0]?.after(labEl);
    const ch = data.chain;
    if (ch?.steps.length) {
      const keptN = ch.steps.filter((x) => x.kept).length;
      const ran = ch.steps.filter((x) => !x.skipped).length;
      const take = `${ch.finished ? '' : 'Still running. '}${ran} ${ran === 1 ? 'fix' : 'fixes'} tested one after another on the ${ch.chats} fixable practice chats. ${keptN ? `${keptN} beat the wobble and ${keptN === 1 ? 'was' : 'were'} kept.` : 'None beat the wobble so far, so none was kept.'}`;
      labEl.after(openSection('Fixes in a row: what was kept', `Each fix is tested on top of the ones kept before it. A fix is kept only if it solves more chats than the best so far by more than the wobble (${ch.solvedWobble} chats: two runs without a fix solved ${ch.baselineSolved.join(' and ')}). Closed without a person is the second number (${ch.baseline.join(' and ')} without a fix).`,
        h('p', { class: 'bt-lead' }, take),
        h('div', { class: 'bt-narrow' }, table(['Fix', 'Solved', 'Closed', 'Result'], ch.steps.map((x) => [
          x.title,
          x.solved === null ? '–' : `${x.solved} of ${x.n}`,
          x.closed === null ? '–' : String(x.closed),
          h('span', {}, h('span', { class: `bt-chip ${x.kept ? 'good' : 'flat'}` }, x.kept ? 'Kept' : x.skipped ? 'Not tested' : 'Dropped'), ' ', h('span', { class: 'muted small' }, x.reason)),
        ])))));
    }
    const tu = data.topup;
    out.append(section('All runs', tu ? `Practice chats (set A) are the ones we try fixes on. On ${shortDate(tu.on)}, ${tu.added} fixable chats were moved in from the held-back chats, so fixes tested before then played fewer chats. The other ${tu.heldBefore - tu.added} held-back chats (set B) stay untouched until a fix is chosen, to check it for real.` : 'Practice chats (set A) are the 50 we try fixes on. Held-back chats (set B) are 178 more that stay untouched until a fix is chosen, to check it for real.', table(
      ['Run', 'When', 'Code', 'Chats used', 'Chats', 'Closed without a person', 'Actually solved', 'Against Hannah today'],
      data.runs.filter((r) => !r.scoped).map((r) => [runName(r), r.ranOn ? shortDate(r.ranOn) : 'December chats', r.version === 'actual' ? '–' : h('span', { class: 'muted small' }, r.version), setTag(r.set), String(r.summary.n), pct(r.summary.intercom.rate, 0), pct(r.summary.real.rate, 0), r.baseline || r.version === 'actual' || !b1 || r.set !== b1.set ? '–' : pp(r.summary.intercom.rate - b1.summary.intercom.rate)]),
    )));
  }
  draw();
}
