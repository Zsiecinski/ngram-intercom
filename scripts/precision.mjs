// Precision of the backtest: the share of listed insights you marked as real.
// Fill the last column of docs/backtest-eval.csv with y or n, then run: node scripts/precision.mjs
import { readFileSync } from 'node:fs';

const path = process.argv[2] ?? 'docs/backtest-eval.csv';
const rows = readFileSync(path, 'utf8').trim().split('\n').slice(1).map((line) => {
  const cells = line.split(',');
  return { week: cells[0], real: (cells[cells.length - 1] ?? '').trim().toLowerCase() };
});
const weeks = new Map();
for (const r of rows) {
  const w = weeks.get(r.week) ?? { y: 0, n: 0, blank: 0 };
  if (r.real === 'y') w.y += 1;
  else if (r.real === 'n') w.n += 1;
  else w.blank += 1;
  weeks.set(r.week, w);
}
let y = 0;
let n = 0;
let good = 0;
for (const [week, w] of weeks) {
  y += w.y;
  n += w.n;
  if (w.y >= 3) good += 1;
  console.log(`${week}  real ${w.y}  not real ${w.n}  unmarked ${w.blank}`);
}
console.log(`\nPrecision: ${y + n ? Math.round((100 * y) / (y + n)) : 0}% (${y} of ${y + n} marked)`);
console.log(`Weeks with at least 3 real insights: ${good} of ${weeks.size} (target: 6 of 8)`);
