import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { FastifyRequest } from 'fastify';
import { loadReport, type Report } from '../replay/results.js';
import { HttpError, type RouteModule } from './app.js';

export interface ReplayOptions {
  /** The replay harness folder (holds results/, setups/, levers/, settings/). */
  harnessDir: string;
  /** The redacted pull the harness replays (compact.jsonl, topics.json). */
  dataDir: string;
  /** The only login that may read the results. Empty switches the page off. */
  user: string;
  /** Starts a fixlab job and returns its process id. Tests pass a fake. */
  launch?: (args: string[]) => number;
}

/** Rough token cost of one press, shown on the page before the button. */
const COST = { suggest: 120_000, run: 2_750_000 };
const NAME = /^[a-z0-9][a-z0-9-]{2,40}$/;

interface JobState {
  kind: 'suggest' | 'run';
  name?: string;
  status: 'running' | 'done' | 'failed';
  started: string;
  finished?: string;
  pid?: number;
  usageFrom?: number;
  base?: string;
  version?: string;
  phase?: string;
  error?: string;
}

function readJson(path: string): Record<string, unknown> | null {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function alive(pid: number | undefined): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** The job runs with a bare environment: no API key, so the Claude Code CLI stays on its own login. */
function defaultLaunch(harnessDir: string, dataDir: string): (args: string[]) => number {
  return (args) => {
    mkdirSync(join(harnessDir, 'jobs'), { recursive: true });
    const log = openSync(join(harnessDir, 'jobs', 'fixlab.log'), 'a');
    const child = spawn('python3', [resolve('scripts/backtest/fixlab.py'), ...args], {
      cwd: harnessDir,
      env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: process.env.HOME ?? '', LANG: 'C.UTF-8', BACKTEST_HARNESS: resolve(harnessDir), BACKTEST_DATA: resolve(dataDir), PYTHONDONTWRITEBYTECODE: '1' },
      detached: true,
      stdio: ['ignore', log, log],
    });
    child.unref();
    return child.pid ?? 0;
  };
}

/**
 * Fin replay backtest results, for one login only. nginx sets X-Remote-User from the basic auth
 * login on this path and blanks it everywhere else, so the header cannot be forged from outside.
 */
export function replayRoutes(opts: ReplayOptions): RouteModule {
  return (app, ctx) => {
    let cached: { at: number; report: Report } | null = null;
    const check = (req: FastifyRequest) => {
      if (!opts.user) throw new HttpError(404, 'Not found');
      if (req.headers['x-remote-user'] !== opts.user) throw new HttpError(403, 'This page is limited to one login');
    };
    // Lets the page header decide whether to show the Backtest link.
    app.get('/api/backtest/access', async (req) => {
      check(req);
      return { ok: true };
    });
    app.get('/api/backtest', async (req) => {
      check(req);
      const now = ctx.now();
      if (!cached || now - cached.at > 30) cached = { at: now, report: loadReport(opts.harnessDir, opts.dataDir) };
      return { intercomAppId: ctx.deps.intercomAppId, ...cached.report };
    });

    // Fix lab: suggest the next fix, or run one. Only ever started by a button press, one job at a time.
    const stateFile = join(opts.harnessDir, 'jobs', 'state.json');
    const launch = opts.launch ?? defaultLaunch(opts.harnessDir, opts.dataDir);
    const usageLines = (): string[] => {
      try {
        return readFileSync(join(opts.harnessDir, 'results', 'usage.jsonl'), 'utf8').split('\n').filter(Boolean);
      } catch {
        return [];
      }
    };
    const count = (dir: string, scored = false): number => {
      try {
        const files = readdirSync(dir).filter((f) => f.endsWith('.json'));
        return scored ? files.filter((f) => readJson(join(dir, f))?.score).length : files.length;
      } catch {
        return 0;
      }
    };
    /** A run of several fixes in a row plays only the fixable chats; the list is written by scripts/backtest/chain.py. */
    const chainIds = (): number => {
      const ids = readJson(join(opts.harnessDir, 'jobs', 'fixable_ids.json')) as unknown;
      const st = readJson(stateFile) as JobState | null;
      return Array.isArray(ids) && st?.name !== 'top-up' && existsSync(join(opts.harnessDir, 'results', 'chain.json')) && !(readJson(join(opts.harnessDir, 'results', 'chain.json')) as Record<string, unknown> | null)?.finished ? ids.length : 0;
    };
    const job = (): (JobState & { played: number; scored: number; total: number; tokens: number }) | null => {
      const state = readJson(stateFile) as JobState | null;
      if (!state) return null;
      if (state.status === 'running' && !alive(state.pid)) {
        // The job may have just written its own ending; read once more before calling it stopped.
        const again = readJson(stateFile) as JobState | null;
        if (again && again.status !== 'running') Object.assign(state, again);
        else {
          Object.assign(state, { status: 'failed', finished: new Date().toISOString(), error: 'The job stopped before it finished (the site may have restarted). Press the button again: chats already played are kept.' });
          writeFileSync(stateFile, JSON.stringify(state, null, 1));
        }
      }
      const tokens = usageLines().slice(state.usageFrom ?? 0).reduce((n, line) => {
        try {
          const u = JSON.parse(line) as Record<string, number>;
          return n + (u.in ?? 0) + (u.cw ?? 0) + (u.cr ?? 0) + (u.out ?? 0);
        } catch {
          return n;
        }
      }, 0);
      const runDir = state.version ? join(opts.harnessDir, 'results', state.version, 'run1') : '';
      return { ...state, played: runDir ? count(runDir) : 0, scored: runDir ? count(runDir, true) : 0, total: chainIds() || (state.base ? count(join(opts.harnessDir, 'results', state.base, 'run1')) : 0), tokens };
    };
    const proposals = () => {
      const dir = join(opts.harnessDir, 'proposals');
      const guidance = (readJson(join(opts.harnessDir, 'settings', 'guidance', 'all_guidance.json')) ?? []) as unknown as Array<{ i: number; title: string; text: string }>;
      const list = (): string[] => {
        try {
          return readdirSync(dir).filter((f) => f.endsWith('.json'));
        } catch {
          return [];
        }
      };
      return list().flatMap((f) => {
        const p = readJson(join(dir, f));
        const name = f.slice(0, -5);
        if (!p || !NAME.test(name)) return [];
        const entries = Object.entries((p.replace ?? {}) as Record<string, string>);
        const [target, newText] = entries[0] ?? ['', ''];
        const find = (key: string) => (Array.isArray(guidance) ? guidance.find((g) => `guidance:${g.i}` === key) : undefined);
        const old = find(target);
        const changes = entries.map(([key, text]) => ({ kind: 'guidance', title: String(find(key)?.title ?? key), oldText: String(find(key)?.text ?? ''), newText: String(text) }));
        for (const a of Array.isArray(p.articles) ? (p.articles as Array<Record<string, unknown>>) : []) changes.push({ kind: a.replaces ? 'article' : 'new article', title: String(a.title ?? ''), oldText: String(a.before ?? ''), newText: String(a.cited ?? a.text ?? '') });
        const extra = { gaps: Array.isArray(p.gaps) ? p.gaps.map(String).slice(0, 12) : [], grounded: p.grounded === true, testable: p.testable !== false, needs: String(p.needs ?? ''), considered: Number(p.considered ?? 0) };
        const combines = Array.isArray(p.combines) ? p.combines.map(String) : [];
        return [{ ...extra, changes, combines, name, title: String(p.title ?? name), summary: String(p.summary ?? ''), why: String(p.why ?? ''), target, targetTitle: old?.title ?? target, oldText: old?.text ?? '', newText, proposedAt: String(p.proposed_at ?? ''), casesRead: Number(p.cases_read ?? 0), rank: Number(p.rank ?? 0), of: Number(p.of ?? 0), likely: Number(p.likely ?? 0) }];
      }).sort((x, y) => y.proposedAt.localeCompare(x.proposedAt) || x.rank - y.rank);
    };
    /** The last guidance-by-guidance review: counts and model-written causes only, no chat text. */
    const review = () => {
      const r = readJson(join(opts.harnessDir, 'results', 'review.json'));
      if (!r || !Array.isArray(r.guidance)) return null;
      const rows = (r.guidance as Array<Record<string, unknown>>).map((g) => ({ title: String(g.title ?? ''), applied: Number(g.applied ?? 0), wrong: Number(g.wrong ?? 0), wrongBad: Number(g.wrong_and_went_badly ?? 0), causes: Array.isArray(g.causes) ? g.causes.map(String).slice(0, 3) : [] }));
      return { at: String(r.at ?? ''), chatsRead: Number(r.chats_read ?? 0), gaps: Array.isArray(r.gaps) ? r.gaps.length : 0, guidance: rows };
    };
    const start = (req: FastifyRequest, kind: 'suggest' | 'run', name?: string) => {
      check(req);
      // A custom header cannot be sent by another site's form or link, so a press can only come from this page.
      if (req.headers['x-backtest-action'] !== '1') throw new HttpError(400, 'Missing action header');
      if (job()?.status === 'running') throw new HttpError(409, 'A job is already running. Wait for it to finish.');
      const base = loadReport(opts.harnessDir, opts.dataDir).baseline;
      if (!base) throw new HttpError(409, 'There is no baseline run to compare with yet.');
      if (kind === 'run' && (!name || !NAME.test(name) || !existsSync(join(opts.harnessDir, 'proposals', `${name}.json`)))) throw new HttpError(404, 'No such proposal');
      if (kind === 'run' && readJson(join(opts.harnessDir, 'proposals', `${name}.json`))?.testable === false) throw new HttpError(400, 'This idea cannot be tested yet');
      mkdirSync(join(opts.harnessDir, 'jobs'), { recursive: true });
      const state: JobState = { kind, name, status: 'running', started: new Date().toISOString(), usageFrom: usageLines().length, base };
      writeFileSync(stateFile, JSON.stringify(state, null, 1));
      state.pid = launch(kind === 'run' ? ['run', '--name', name!, '--base', base] : ['suggest', '--base', base]);
      // The job may already have written its ending; only add the pid to a state that is still ours.
      const current = (readJson(stateFile) as JobState | null) ?? state;
      writeFileSync(stateFile, JSON.stringify({ ...current, pid: state.pid }, null, 1));
      cached = null;
      return { ok: true };
    };
    app.get('/api/backtest/lab', async (req) => {
      check(req);
      const j = job();
      if (j && j.status !== 'running') cached = null;
      return { job: j, proposals: proposals(), review: review(), cost: COST };
    });
    app.post('/api/backtest/lab/suggest', async (req) => start(req, 'suggest'));
    app.post<{ Body: { name?: string } }>('/api/backtest/lab/run', async (req) => start(req, 'run', req.body?.name));
    app.post<{ Body: { name?: string } }>('/api/backtest/lab/discard', async (req) => {
      check(req);
      if (req.headers['x-backtest-action'] !== '1') throw new HttpError(400, 'Missing action header');
      const name = req.body?.name ?? '';
      const file = join(opts.harnessDir, 'proposals', `${name}.json`);
      if (!NAME.test(name) || !existsSync(file)) throw new HttpError(404, 'No such proposal');
      mkdirSync(join(opts.harnessDir, 'proposals', 'discarded'), { recursive: true });
      renameSync(file, join(opts.harnessDir, 'proposals', 'discarded', `${name}.json`));
      return { ok: true };
    });
  };
}
