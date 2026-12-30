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
  };
}
