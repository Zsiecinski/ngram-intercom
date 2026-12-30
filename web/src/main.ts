import './styles.css';
import { api, type Meta } from './api';
import { renderChart } from './chart';
import { renderHome } from './home';
import { renderReplay } from './replay';
import { renderReview } from './review';
import { ago, clear, h, num } from './ui';

export interface Shell {
  meta: Meta;
  main: HTMLElement;
  /** Changes the URL and renders the matching screen. */
  go(path: string, replace?: boolean): void;
  refreshStatus(): void;
}

const root = document.getElementById('app')!;
const searchInput = h('input', { type: 'search', name: 'q', placeholder: 'Search phrases: charged twice + double charge, refund', 'aria-label': 'Search phrases', autocomplete: 'off' });
const navHome = h('a', { href: '/' }, "What's moving");
const navChart = h('a', { href: '/chart' }, 'Chart');
const navBacktest = h('a', { href: '/backtest', hidden: true }, 'Backtest');
const main = h('main');
const footer = h('footer', { class: 'status' });

function link(a: HTMLAnchorElement, shell: Shell): void {
  a.addEventListener('click', (e) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey) return;
    e.preventDefault();
    shell.go(a.getAttribute('href')!);
  });
}

async function renderStatus(): Promise<void> {
  try {
    const s = await api.status();
    clear(footer);
    const last = s.lastSync;
    const parts: Array<HTMLElement | null> = [
      h('span', {}, `Last sync: ${last ? `${ago(last.finishedAt)} (${last.kind}, ${last.status})` : 'never'}`),
      h('span', {}, `${num(s.counts.conversations)} conversations`),
      h('span', {}, `${num(s.counts.messages)} merchant messages`),
      h('span', {}, `${num(s.counts.shops)} shops`),
      s.counts.firstDay ? h('span', {}, `${s.counts.firstDay} to ${s.counts.lastDay}`) : null,
      h('span', { class: s.failures.count > 0 ? 'bad' : '' }, `${num(s.failures.count)} failed`),
      s.lastMovers ? h('span', {}, `Feed scored ${ago(s.lastMovers.finishedAt)}`) : null,
    ];
    footer.append(...parts.filter((x): x is HTMLElement => x !== null));
  } catch {
    footer.textContent = 'Sync status unavailable';
  }
}

async function start(): Promise<void> {
  const meta = await api.meta();
  const shell: Shell = {
    meta,
    main,
    go(path, replace = false) {
      if (replace) history.replaceState(null, '', path);
      else history.pushState(null, '', path);
      route();
    },
    refreshStatus: () => void renderStatus(),
  };

  function route(): void {
    const isChart = location.pathname.startsWith('/chart');
    if (location.pathname.startsWith('/review')) {
      navHome.className = '';
      navChart.className = '';
      document.title = 'Review | ngram';
      clear(main);
      void renderReview(shell);
      return;
    }
    navBacktest.className = location.pathname.startsWith('/backtest') ? 'on' : '';
    if (!location.pathname.startsWith('/backtest')) delete document.documentElement.dataset.btTheme; // dark mode is the backtest page's own
    if (location.pathname.startsWith('/backtest')) {
      navHome.className = '';
      navChart.className = '';
      document.title = 'Backtest | ngram';
      clear(main);
      void renderReplay(shell);
      return;
    }
    navHome.className = isChart ? '' : 'on';
    navChart.className = isChart ? 'on' : '';
    document.title = isChart ? 'Chart | ngram' : "What's moving | ngram";
    clear(main);
    const params = new URLSearchParams(location.search);
    if (isChart) {
      searchInput.value = params.get('q') ?? '';
      void renderChart(shell, params);
    } else {
      searchInput.value = '';
      void renderHome(shell, params);
    }
  }

  const form = h('form', { role: 'search' }, searchInput, h('button', { type: 'submit' }, 'Chart it'));
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const q = searchInput.value.trim();
    if (q) shell.go(`/chart?q=${encodeURIComponent(q)}`);
  });
  link(navHome, shell);
  link(navChart, shell);
  link(navBacktest, shell);
  // Only the one login allowed to see the backtest gets a 200 here.
  void fetch('/api/backtest/access').then((r) => { navBacktest.hidden = !r.ok; }).catch(() => undefined);
  const brand = h('a', { class: 'brand', href: '/' }, 'ngram · Intercom');
  link(brand, shell);
  root.append(h('header', { class: 'top' }, brand, h('nav', {}, navHome, navChart, navBacktest), form), main, footer);
  window.addEventListener('popstate', route);
  route();
  void renderStatus();
}

start().catch((err: unknown) => {
  root.textContent = `Could not load: ${err instanceof Error ? err.message : 'unknown error'}`;
});
