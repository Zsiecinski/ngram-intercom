import type { FastifyRequest } from 'fastify';
import type { RouteModule } from './app.js';

interface Row {
  id: string;
  day: string | null;
  app: string;
  segment: string;
  source: string | null;
  score: number | null;
  signals: string | null;
  messages: number;
}

/**
 * Samples for reviewing the conversation kind detector. Snippets are stored, redacted merchant
 * text and are only ever served to the logged-in dashboard.
 */
export const reviewRoutes: RouteModule = (app, ctx) => {
  const { db } = ctx;
  const live = 'deleted = 0 AND excluded IS NULL';
  const cols = "id, day, app_key AS app, segment, source_type AS source, kind_score AS score, kind_signals AS signals, merchant_msg_count AS messages";
  const UNCLEAR = `kind = 'merchant_request' AND source_type = 'email' AND merchant_msg_count = 1 AND kind_score < 3
    AND kind_signals LIKE '%nobody replied%' AND kind_signals NOT LIKE '%asks us something%' AND kind_signals NOT LIKE '%short message%'`;
  const firstText = db.prepare('SELECT text FROM messages WHERE conversation_id = ? ORDER BY seq LIMIT 1');
  const present = (r: Row) => {
    const text = (firstText.get(r.id) as { text: string } | undefined)?.text ?? '';
    return {
      id: r.id,
      date: r.day,
      app: r.app,
      segment: r.segment,
      source: r.source,
      score: r.score,
      signals: r.signals ? (JSON.parse(r.signals) as string[]) : [],
      messages: r.messages,
      length: text.length,
      snippet: text.replace(/\s*\n\s*/g, ' / ').slice(0, 420),
      intercomUrl: ctx.intercomUrl(r.id),
    };
  };

  /** 15 topics with example requests, for judging whether the grouping is coherent. */
  app.get('/api/review/topics', async () => {
    const cols = 'id, app_key AS app, size, cohesion, title, label, title_source AS titleSource, phrases_json AS phrases, first_week AS firstWeek, last_week AS lastWeek';
    const big = db.prepare(`SELECT ${cols} FROM topics ORDER BY size DESC LIMIT 5`).all() as Array<Record<string, unknown>>;
    const random = db.prepare(`SELECT ${cols} FROM topics WHERE size >= 8 AND id NOT IN (SELECT id FROM topics ORDER BY size DESC LIMIT 5) ORDER BY random() LIMIT 10`).all() as Array<Record<string, unknown>>;
    const closest = db.prepare("SELECT id FROM conversations WHERE topic_id = ? AND deleted = 0 AND kind = 'merchant_request' ORDER BY topic_sim DESC LIMIT 2");
    const others = db.prepare("SELECT id FROM conversations WHERE topic_id = ? AND deleted = 0 AND kind = 'merchant_request' AND id NOT IN (SELECT id FROM conversations WHERE topic_id = ? ORDER BY topic_sim DESC LIMIT 2) ORDER BY random() LIMIT 3");
    const conv = db.prepare("SELECT id, day, COALESCE(language, 'und') AS lang, topic_sim AS sim FROM conversations WHERE id = ?");
    const topics = [...big, ...random].map((t) => {
      const ids = [...(closest.all(t.id) as Array<{ id: string }>), ...(others.all(t.id, t.id) as Array<{ id: string }>)].map((r) => r.id);
      return {
        ...t,
        phrases: JSON.parse(String(t.phrases)) as unknown,
        examples: ids.map((id, i) => {
          const c = conv.get(id) as { id: string; day: string; lang: string; sim: number };
          const text = (firstText.get(id) as { text: string } | undefined)?.text ?? '';
          return { date: c.day, lang: c.lang, closeness: Number((c.sim ?? 0).toFixed(2)), picked: i < 2 ? 'closest to the centre' : 'random member', snippet: text.replace(/\s*\n\s*/g, ' / ').slice(0, 300), intercomUrl: ctx.intercomUrl(id) };
        }),
      };
    });
    const coverage = db.prepare(`SELECT COUNT(*) AS conversations, SUM(topic_id IS NOT NULL) AS withTopic FROM conversations WHERE ${live} AND kind = 'merchant_request' AND merchant_msg_count > 0`).get();
    return { coverage, topicCount: (db.prepare('SELECT COUNT(*) AS n FROM topics').get() as { n: number }).n, topics };
  });

  app.get('/api/review/kinds', async (req: FastifyRequest<{ Querystring: { n?: string } }>) => {
    const n = Math.min(60, Math.max(5, Number(req.query.n ?? 20) || 20));
    const sample = (where: string, order = 'random()') => (db.prepare(`SELECT ${cols} FROM conversations WHERE ${live} AND merchant_msg_count > 0 AND ${where} ORDER BY ${order} LIMIT ?`).all(n) as Row[]).map(present);
    return {
      counts: db.prepare(`SELECT kind, COUNT(*) AS n FROM conversations WHERE ${live} GROUP BY kind ORDER BY n DESC`).all(),
      weeks: db
        .prepare(
          `SELECT week,
                  SUM(CASE WHEN kind = 'merchant_request' THEN 1 ELSE 0 END) AS merchant_request,
                  SUM(CASE WHEN kind = 'bulk_email' THEN 1 ELSE 0 END) AS bulk_email,
                  SUM(CASE WHEN kind = 'notification' THEN 1 ELSE 0 END) AS notification
           FROM conversations WHERE ${live} AND merchant_msg_count > 0 AND week IS NOT NULL
           GROUP BY week ORDER BY week DESC LIMIT 13`,
        )
        .all(),
      // 20 random conversations classified as bulk email.
      bulk: sample("kind = 'bulk_email'"),
      // Borderline: email kept as a merchant request although it scored close to the threshold.
      borderline: sample("kind = 'merchant_request' AND source_type = 'email' AND kind_score >= 3"),
      notification: sample("kind = 'notification'"),
      // Unclear: one unanswered email of some length that asks us nothing. Kept for now.
      unclear: sample(UNCLEAR),
      // 50 random messages with the language stored for them, for a hand check of the detector.
      languages: (db.prepare(`SELECT m.lang AS messageLang, c.language AS conversationLang, length(m.text) AS length, substr(replace(m.text, char(10), ' / '), 1, 180) AS snippet
           FROM messages m JOIN conversations c ON c.id = m.conversation_id
           WHERE c.deleted = 0 AND c.excluded IS NULL AND c.kind = 'merchant_request' AND m.rid IN (SELECT rid FROM messages ORDER BY random() LIMIT 400)
           ORDER BY (m.lang != 'en') DESC, random() LIMIT 50`).all()),
      unclearTotal: (db.prepare(`SELECT COUNT(*) AS n FROM conversations WHERE ${live} AND merchant_msg_count > 0 AND ${UNCLEAR}`).get() as { n: number }).n,
    };
  });
};
