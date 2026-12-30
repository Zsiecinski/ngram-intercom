// HTTP server entry point. Binds to loopback only: public access goes through the reverse proxy.
import { loadConfig } from '../config.js';
import { dbPath, openDb } from '../db/schema.js';
import { loadAppsConfig, syncAppsToDb } from '../ingest/apps.js';
import { wordListsByLanguage } from '../ingest/ngrams.js';
import { claudeAsk } from '../insights/write.js';
import { IntercomClient } from '../intercom/client.js';
import { loadClassifierConfig } from '../movers/classify.js';
import { buildApp } from './app.js';
import { insightsRoutes } from './insights-routes.js';
import { meaningRoutes } from './meaning-routes.js';
import { moversRoutes } from './movers-routes.js';
import { reviewRoutes } from './review-routes.js';
import { replayRoutes } from './replay-routes.js';

async function main(): Promise<void> {
  // The server reads nothing from Intercom. With a token it can do one thing there: save an
  // unpublished draft article when the button is pressed. It needs the app id for links.
  const config = loadConfig(process.env, { requireSecrets: false });
  if (!config.intercomAppId) throw new Error('INTERCOM_APP_ID is not set');
  const db = openDb(dbPath(config.dataDir));
  syncAppsToDb(db, loadAppsConfig('config/apps.json'));
  // Optional abilities: saving draft articles needs the Intercom token, asking needs redacted_text mode.
  let authorId: string | null = null;
  const client = config.intercomToken ? new IntercomClient({ baseUrl: config.intercomBaseUrl, token: config.intercomToken, rps: 2, concurrency: 1 }) : null;
  const createDraftArticle = client
    ? async (title: string, html: string) => {
        authorId ??= String((await client.me()).id);
        const res = await client.request<{ id: string | number; url?: string | null }>('POST', '/articles', { body: { title, body: html, author_id: Number(authorId), state: 'draft' } });
        return { id: String(res.id), url: res.url ?? null };
      }
    : undefined;
  const ask = config.insightMode === 'redacted_text' && config.anthropicApiKey ? { fn: claudeAsk, model: loadClassifierConfig().model } : undefined;
  const app = buildApp(
    { createDraftArticle, ask, db, intercomAppId: config.intercomAppId, minDenominator: config.minDenominator, lists: wordListsByLanguage('config'), backgroundMaxShare: config.backgroundMaxShare, logLevel: config.logLevel },
    [moversRoutes, reviewRoutes, insightsRoutes(), meaningRoutes(config.dataDir), replayRoutes({ harnessDir: config.backtestDir, dataDir: config.backtestDataDir, user: config.backtestUser })],
  );
  const close = async () => {
    await app.close();
    db.close();
    process.exit(0);
  };
  process.once('SIGTERM', close);
  process.once('SIGINT', close);
  await app.listen({ host: config.host, port: config.port });
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? `${err.name}: ${err.message}` : 'unknown error');
  process.exit(1);
});
