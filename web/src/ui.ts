// Small DOM and formatting helpers. All text goes through textContent, never innerHTML.

type Child = Node | string | number | null | undefined | false;
type Props = Record<string, unknown>;

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Props = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === null || value === undefined || value === false) continue;
    if (key === 'class') el.className = String(value);
    else if (key.startsWith('on') && typeof value === 'function') el.addEventListener(key.slice(2).toLowerCase(), value as EventListener);
    else if (key === 'dataset') Object.assign(el.dataset, value);
    else if (key in el && key !== 'list') (el as unknown as Record<string, unknown>)[key] = value;
    else el.setAttribute(key, String(value));
  }
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    el.append(child instanceof Node ? child : String(child));
  }
  return el;
}

export function clear(el: Element): void {
  while (el.firstChild) el.removeChild(el.firstChild);
}

export function esc(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

export function pct(value: number | null | undefined, digits = 1): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '–';
  const p = value * 100;
  return `${p >= 10 ? p.toFixed(Math.min(digits, 1)) : p.toFixed(Math.max(digits, 1))}%`;
}

/** Change in share points, for example "+1.4 pp". */
export function pp(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '–';
  const p = value * 100;
  return `${p > 0 ? '+' : ''}${p.toFixed(Math.abs(p) >= 10 ? 0 : 1)} pp`;
}

export function num(value: number | null | undefined, digits = 0): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '–';
  return value.toLocaleString('en-US', { maximumFractionDigits: digits, minimumFractionDigits: digits });
}

export function shortDate(day: string): string {
  const d = new Date(`${day.length === 7 ? `${day}-01` : day}T00:00:00Z`);
  return d.toLocaleDateString('en-US', day.length === 7 ? { month: 'short', year: 'numeric', timeZone: 'UTC' } : { month: 'short', day: 'numeric', timeZone: 'UTC' });
}

export function addDays(day: string, days: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function ago(unixSeconds: number | null | undefined): string {
  if (!unixSeconds) return 'never';
  const s = Math.max(0, Date.now() / 1000 - unixSeconds);
  if (s < 90) return 'just now';
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  if (s < 129600) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} days ago`;
}

/** Inline sparkline of shares. The last point (this week) is marked. */
export function sparkline(values: Array<number | null>, color = '#123b3a'): SVGSVGElement {
  const w = 96;
  const hgt = 24;
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('class', 'spark');
  svg.setAttribute('width', String(w));
  svg.setAttribute('height', String(hgt));
  svg.setAttribute('viewBox', `0 0 ${w} ${hgt}`);
  svg.setAttribute('role', 'img');
  const vals = values.map((v) => v ?? 0);
  const max = Math.max(...vals, 1e-9);
  const x = (i: number) => 2 + (i * (w - 6)) / Math.max(1, vals.length - 1);
  const y = (v: number) => hgt - 3 - (v / max) * (hgt - 6);
  const path = document.createElementNS(ns, 'polyline');
  path.setAttribute('points', vals.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' '));
  path.setAttribute('fill', 'none');
  path.setAttribute('stroke', color);
  path.setAttribute('stroke-width', '1.4');
  path.setAttribute('stroke-linejoin', 'round');
  svg.append(path);
  const dot = document.createElementNS(ns, 'circle');
  dot.setAttribute('cx', x(vals.length - 1).toFixed(1));
  dot.setAttribute('cy', y(vals[vals.length - 1] ?? 0).toFixed(1));
  dot.setAttribute('r', '2.4');
  dot.setAttribute('fill', color);
  svg.append(dot);
  const title = document.createElementNS(ns, 'title');
  title.textContent = `Weekly share, last ${vals.length} weeks: ${vals.map((v) => `${(v * 100).toFixed(1)}%`).join(', ')}`;
  svg.append(title);
  return svg;
}

export const SEGMENT_NAMES: Record<string, string> = {
  fin_resolved: 'Fin resolved',
  fin_escalated: 'Fin escalated',
  fin_unresolved: 'Fin unresolved',
  human_only: 'Human only',
  no_reply: 'No reply',
};

export const LABEL_NAMES: Record<string, string> = { issue: 'Issue', feature: 'Feature', billing: 'Billing', how_to: 'How to', filler: 'Filler' };

/** A checkbox dropdown for multi-select filters. */
export function multiSelect(title: string, options: Array<{ value: string; label: string }>, selected: string[], onChange: (values: string[]) => void): HTMLElement {
  const chosen = new Set(selected);
  const summary = () => (chosen.size === 0 ? `${title}: all` : `${title}: ${options.filter((o) => chosen.has(o.value)).map((o) => o.label).join(', ')}`);
  const button = h('button', { class: 'btn', type: 'button' }, summary());
  const pop = h('div', { class: 'pop', hidden: true });
  for (const o of options) {
    const box = h('input', { type: 'checkbox', checked: chosen.has(o.value) });
    box.addEventListener('change', () => {
      if (box.checked) chosen.add(o.value);
      else chosen.delete(o.value);
      button.textContent = summary();
      onChange(options.filter((x) => chosen.has(x.value)).map((x) => x.value));
    });
    pop.append(h('label', { class: 'check' }, box, o.label));
  }
  const wrap = h('div', { class: 'menu' }, button, pop);
  button.addEventListener('click', () => (pop.hidden = !pop.hidden));
  document.addEventListener('click', (e) => {
    if (!wrap.contains(e.target as Node)) pop.hidden = true;
  });
  return wrap;
}

export const LANGUAGE_NAMES: Record<string, string> = {
  en: 'English', de: 'German', nl: 'Dutch', es: 'Spanish', fr: 'French', pt: 'Portuguese', it: 'Italian', ja: 'Japanese', zh: 'Chinese',
  ko: 'Korean', pl: 'Polish', tr: 'Turkish', sv: 'Swedish', da: 'Danish', no: 'Norwegian', fi: 'Finnish', ru: 'Russian', ar: 'Arabic', he: 'Hebrew',
};

/**
 * Requests a week as bars. The last bar is this week and carries its number; a dashed line marks
 * the usual level. Every bar has its week and count as a tooltip.
 */
export function weekBars(series: Array<{ week: string; n: number }>, usual: number | null, tone: 'up' | 'down' | 'flat'): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const W = 340;
  const H = 132;
  const top = 22;
  const bottom = 22;
  const right = 64;
  const el = (name: string, attrs: Record<string, string | number>, text?: string) => {
    const node = document.createElementNS(ns, name);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const svg = el('svg', { class: 'weekbars', viewBox: `0 0 ${W} ${H}`, role: 'img' }) as SVGSVGElement;
  const max = Math.max(1, usual ?? 0, ...series.map((p) => p.n));
  const plotW = W - right;
  const plotH = H - top - bottom;
  const step = plotW / Math.max(1, series.length);
  const barW = Math.min(26, step * 0.68);
  const y = (v: number) => top + plotH - (v / max) * plotH;
  const color = tone === 'up' ? '#a8421d' : tone === 'down' ? '#2d6a8a' : '#123b3a';
  const last = series.length - 1;
  svg.append(el('title', {}, `Requests a week: ${series.map((p) => `${shortDate(p.week)} ${p.n}`).join(', ')}${usual !== null ? `. Usual: about ${Math.round(usual)}` : ''}`));
  svg.append(el('line', { x1: 0, x2: plotW, y1: top + plotH + 0.5, y2: top + plotH + 0.5, stroke: '#ddd5c6', 'stroke-width': 1 }));
  series.forEach((p, i) => {
    const x = i * step + (step - barW) / 2;
    const h = Math.max(p.n > 0 ? 2 : 0, top + plotH - y(p.n));
    const bar = el('rect', { x: x.toFixed(1), y: (top + plotH - h).toFixed(1), width: barW.toFixed(1), height: h.toFixed(1), rx: 2, fill: i === last ? color : '#cfd8d3' });
    bar.append(el('title', {}, `Week of ${shortDate(p.week)}: ${p.n}`));
    svg.append(bar);
    if (i === last) svg.append(el('text', { x: (x + barW / 2).toFixed(1), y: (top + plotH - h - 5).toFixed(1), 'text-anchor': 'middle', 'font-size': 13, 'font-weight': 700, fill: color }, String(p.n)));
  });
  if (usual !== null && usual > 0) {
    const yy = y(usual);
    svg.append(el('line', { x1: 0, x2: plotW + 4, y1: yy.toFixed(1), y2: yy.toFixed(1), stroke: '#66716d', 'stroke-width': 1, 'stroke-dasharray': '4 3' }));
    svg.append(el('text', { x: plotW + 8, y: (yy - 2).toFixed(1), 'font-size': 10.5, fill: '#66716d' }, 'usual'));
    svg.append(el('text', { x: plotW + 8, y: (yy + 10).toFixed(1), 'font-size': 11.5, 'font-weight': 600, fill: '#1c2422' }, `about ${Math.round(usual)}`));
  }
  if (series.length > 1) {
    svg.append(el('text', { x: step / 2, y: H - 6, 'text-anchor': 'middle', 'font-size': 10.5, fill: '#66716d' }, shortDate(series[0]!.week)));
    svg.append(el('text', { x: last * step + step / 2, y: H - 6, 'text-anchor': 'middle', 'font-size': 10.5, 'font-weight': 600, fill: '#1c2422' }, 'this week'));
  }
  return svg;
}
