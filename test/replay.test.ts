import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { openDb } from '../src/db/schema.js';
import { loadReport, mcnemar, wilson } from '../src/replay/results.js';
import { buildApp } from '../src/server/app.js';
import { replayRoutes } from '../src/server/replay-routes.js';
import { lists } from './fixtures.js';

const BASE = 'aaaaaaaaaaaa';
const LEVER = 'bbbbbbbbbbbb';
const SECRET_TEXT = 'merchant words that must never be served';

function build(): { harness: string; data: string } {
  const root = mkdtempSync(join(tmpdir(), 'replay-'));
  const harness = join(root, 'harness');
  const data = join(root, 'data');
  const write = (path: string, value: unknown) => {
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value));
  };
  const ids = Array.from({ length: 12 }, (_, i) => String(1000 + i));
  write(join(data, 'compact.jsonl'), ids.map((id, i) => JSON.stringify({ id, set: 'A', created_at: `2026-12-${String(i + 1).padStart(2, '0')}T10:00:00.000Z`, week_ny: i < 6 ? '2026-11-30' : '2026-12-07', turns: [{ text: SECRET_TEXT }], metrics: { intercom_resolved: i < 6 } })).join('\n'));
  write(join(data, 'topics.json'), Object.fromEntries(ids.map((id, i) => [id, i % 2 ? 'placement' : 'pricing_billing'])));
  const score = (resolved: boolean, ask: number | null = null) => ({ label: resolved ? 'resolved' : 'avoidable_handoff', intercom_resolved: resolved, first_human_ask_turn: ask, human_ask_count: ask ? 1 : 0, hannah_kept_going: false, harm: false, reason: 'scorer reason', lines: [SECRET_TEXT] });
  ids.forEach((id, i) => {
    write(join(harness, 'results', 'original', `${id}.json`), { id, score: score(i < 5) });
    write(join(harness, 'results', BASE, 'run1', `${id}.json`), { id, end: 'left', convo: [['merchant', SECRET_TEXT]], score: score(i < 4, i === 11 ? 5 : null) });
    write(join(harness, 'results', BASE, 'run2', `${id}.json`), { id, end: 'left', convo: [['merchant', SECRET_TEXT]], score: score(i < 5) });
    write(join(harness, 'results', LEVER, 'run1', `${id}.json`), { id, end: 'left', convo: [['merchant', SECRET_TEXT]], score: score(i < 8 && i !== 0) });
  });
  write(join(harness, 'results', BASE, 'run0', '1000.json'), { id: '1000', end: 'left', score: score(true) });
  write(join(harness, 'setups', BASE, 'manifest.json'), { lever: 'baseline', version: BASE });
  write(join(harness, 'setups', LEVER, 'manifest.json'), { lever: 'answer-first', version: LEVER });
  write(join(harness, 'levers', 'answer-first.json'), { name: 'answer-first', summary: 'Answer before asking.', replace: { 'guidance:13': 'new text' } });
  write(join(harness, 'settings', 'guidance', 'all_guidance.json'), [{ i: 13, title: 'Missing documentation', text: 'old text' }]);
  return { harness, data };
}

describe('replay backtest results', () => {
  let dirs: { harness: string; data: string };
  beforeAll(() => {
    dirs = build();
  });

  it('wilson range and exact McNemar', () => {
    const r = wilson(22, 50);
    expect(r.rate).toBeCloseTo(0.44);
    expect(r.lo).toBeCloseTo(0.312, 2);
    expect(r.hi).toBeCloseTo(0.577, 2);
    expect(mcnemar(5, 2)).toBeCloseTo(0.453125);
    expect(mcnemar(0, 0)).toBe(1);
  });

  it('builds runs, flips, noise and changes', () => {
    const report = loadReport(dirs.harness, dirs.data);
    expect(report.baseline).toBe(BASE);
    expect(report.fixesTried).toBe(1);
    expect(report.runs.map((r) => r.key)).toEqual(['actual:A', `${BASE}:1`, `${BASE}:2`, `${LEVER}:1`]);
    const actual = report.runs[0]!;
    expect(actual.summary.intercom.k).toBe(6);
    expect(actual.summary.real.k).toBe(5);
    const base1 = report.runs[1]!;
    expect(base1.set).toBe('A');
    expect(base1.summary.asks).toBe(1);
    expect(base1.summary.firstAsk['4+']).toBe(1);
    expect(base1.summary.topics.placement!.n).toBe(6);
    expect(report.noise!.intercom).toBeCloseTo(1 / 12);
    const cmp = report.comparisons.find((c) => c.a === `${BASE}:1` && c.b === `${LEVER}:1`)!;
    expect(cmp.intercom.up).toEqual(['1004', '1005', '1006', '1007']);
    expect(cmp.intercom.down).toEqual(['1000']);
    expect(cmp.intercom.p).toBeCloseTo(0.375);
    expect(report.versions.find((v) => v.version === LEVER)!.changes).toEqual([{ key: 'guidance:13', title: 'Missing documentation', before: 'old text', after: 'new text' }]);
    expect(JSON.stringify(report)).not.toContain(SECRET_TEXT);
  });

  it('serves only the one login, and nothing when switched off', async () => {
    const deps = { db: openDb(':memory:'), intercomAppId: 'appid1', minDenominator: 20, lists };
    const app = buildApp(deps, [replayRoutes({ harnessDir: dirs.harness, dataDir: dirs.data, user: 'zach' })]);
    expect((await app.inject({ method: 'GET', url: '/api/backtest' })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: '/api/backtest', headers: { 'x-remote-user': 'austin' } })).statusCode).toBe(403);
    const ok = await app.inject({ method: 'GET', url: '/api/backtest', headers: { 'x-remote-user': 'zach' } });
    expect(ok.statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/api/backtest/access', headers: { 'x-remote-user': 'zach' } })).json()).toEqual({ ok: true });
    expect((await app.inject({ method: 'GET', url: '/api/backtest/access', headers: { 'x-remote-user': 'vicky' } })).statusCode).toBe(403);
    expect(ok.json().intercomAppId).toBe('appid1');
    expect(ok.body).not.toContain(SECRET_TEXT);
    const off = buildApp(deps, [replayRoutes({ harnessDir: dirs.harness, dataDir: dirs.data, user: '' })]);
    expect((await off.inject({ method: 'GET', url: '/api/backtest', headers: { 'x-remote-user': '' } })).statusCode).toBe(404);
  });

  it('fix lab: starts one job per press, only for the one login, only from the page', async () => {
    const fresh = build();
    const deps = { db: openDb(':memory:'), intercomAppId: 'appid1', minDenominator: 20, lists };
    const launched: string[][] = [];
    const app = buildApp(deps, [replayRoutes({ harnessDir: fresh.harness, dataDir: fresh.data, user: 'zach', launch: (args) => (launched.push(args), process.pid) })]);
    const zach = { 'x-remote-user': 'zach' };
    const press = { ...zach, 'x-backtest-action': '1' };
    mkdirSync(join(fresh.harness, 'proposals'), { recursive: true });
    writeFileSync(join(fresh.harness, 'proposals', 'ask-once.json'), JSON.stringify({ name: 'ask-once', title: 'Ask once', summary: 'Asks one question.', why: 'Asked twice in 4 chats.', replace: { 'guidance:13': 'rewritten' }, proposed_at: '2026-12-30T07:00:00+00:00' }));
    const lab = await app.inject({ method: 'GET', url: '/api/backtest/lab', headers: zach });
    expect(lab.json().job).toBeNull();
    expect(lab.json().proposals[0]).toMatchObject({ name: 'ask-once', targetTitle: 'Missing documentation', oldText: 'old text', newText: 'rewritten' });
    expect((await app.inject({ method: 'GET', url: '/api/backtest/lab', headers: { 'x-remote-user': 'austin' } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/api/backtest/lab/suggest', headers: { 'x-remote-user': 'austin', 'x-backtest-action': '1' }, payload: {} })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/api/backtest/lab/suggest', headers: zach, payload: {} })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/api/backtest/lab/run', headers: press, payload: { name: '../levers/answer-first' } })).statusCode).toBe(404);
    expect(launched).toEqual([]);
    expect((await app.inject({ method: 'POST', url: '/api/backtest/lab/run', headers: press, payload: { name: 'ask-once' } })).statusCode).toBe(200);
    expect(launched).toEqual([['run', '--name', 'ask-once', '--base', BASE]]);
    const running = (await app.inject({ method: 'GET', url: '/api/backtest/lab', headers: zach })).json().job;
    expect(running).toMatchObject({ kind: 'run', status: 'running', total: 12 });
    expect((await app.inject({ method: 'POST', url: '/api/backtest/lab/suggest', headers: press, payload: {} })).statusCode).toBe(409);
    expect(launched.length).toBe(1);
    expect((await app.inject({ method: 'POST', url: '/api/backtest/lab/discard', headers: press, payload: { name: 'ask-once' } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/api/backtest/lab', headers: zach })).json().proposals).toEqual([]);
  });
});
