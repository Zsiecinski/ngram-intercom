// HTTP server entry point. Binds to loopback only: public access goes through the reverse proxy.
import { loadConfig } from '../config.js';
import { dbPath, openDb } from '../db/schema.js';
import { loadAppsConfig, syncAppsToDb } from '../ingest/apps.js';
import { wordListsByLanguage } from '../ingest/ngrams.js';
import { buildApp } from './app.js';
import { insightsRoutes } from './insights-routes.js';
import { meaningRoutes } from './meaning-routes.js';
import { moversRoutes } from './movers-routes.js';
import { reviewRoutes } from './review-routes.js';

async function main(): Promise<void> {
  // The server never calls Intercom, so it does not need the token. It does need the app id for links.
  const config = loadConfig(process.env, { requireSecrets: false });
  if (!config.intercomAppId) throw new Error('INTERCOM_APP_ID is not set');
  const db = openDb(dbPath(config.dataDir));
  syncAppsToDb(db, loadAppsConfig('config/apps.json'));
  const app = buildApp(
    { db, intercomAppId: config.intercomAppId, minDenominator: config.minDenominator, lists: wordListsByLanguage('config'), backgroundMaxShare: config.backgroundMaxShare, logLevel: config.logLevel },
    [moversRoutes, reviewRoutes, insightsRoutes(), meaningRoutes(config.dataDir)],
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
