# ngram-intercom

Ngram viewer and "What's moving" feed for merchant messages in one Intercom workspace.
Single user tool. Node.js + TypeScript, better-sqlite3 (WAL, FTS5), Fastify, Vite + ECharts.

## Commands

- `npm run setup`: install the git pre-commit hook (run once after clone)
- `npm run dev`: run the server with reload
- `npm run build`: compile to `dist/` (and the web app once it exists)
- `npm test`: Vitest
- `npm run typecheck`: `tsc --noEmit`
- `npm run lint`: ESLint
- `npm run discover | sync:backfill | sync:incremental | remap | movers | backup`: batch jobs (`src/cli.ts`)

Run `npm run typecheck && npm run lint && npm test` before every commit.

## Hard rules

1. Never commit secrets, tokens, `.env` files, databases, or raw API samples. The pre-commit hook
   (`scripts/pre-commit`) blocks token-like strings and `*.db` files. Do not bypass it.
2. All config comes from environment variables (`src/config.ts`). `.env.example` holds placeholders only.
3. Redact PII on ingest, before anything is written to the main DB: emails to `[EMAIL]`, phone-like
   numbers to `[PHONE]`, URLs to `[URL:host]`, long tokens/keys/hex/base64 to `[TOKEN]`, contact names
   to `[NAME]`. Contact IDs are stored only as HMAC-SHA256(HASH_SECRET, id). No names, emails or raw
   payloads are stored. The Shopify shop identifier is a store, not a person, and is stored as is.
4. Raw JSON is allowed only in gitignored `samples/` during Phase 2 and is deleted at the end of Phase 2.
5. The app binds to 127.0.0.1 only. Public access only through the reverse proxy (nginx on this VPS) with HTTPS and basic auth.
6. Small commits with clear messages after each verified step. Push to `main` at the end of each phase.
7. Intercom request budget: default 8 req/s, concurrency 4 (`INTERCOM_RPS`, `INTERCOM_CONCURRENCY`).
   Respect `X-RateLimit-Remaining`; on 429 sleep until `X-RateLimit-Reset` plus jitter; exponential
   backoff on 5xx, max 5 attempts, then record as failed.
8. What may leave the VPS is set by `INSIGHT_MODE`. `phrases_only`: phrase strings, topic titles and
   counts only. `redacted_text` (on since 2026-11-30, at Zach's request): also up to 30 redacted
   excerpts of at most 600 characters per insight, to the Claude API, to write the insight text,
   plus up to 6 Fin and agent replies and 5 comments left with low ratings.
   Never shop identifiers, contact hashes or unredacted text, in either mode: everything sent
   passes through `forModel` in src/insights/write.ts.
9. Never use em dashes in any file, commit message, or message to Zach.
10. Never log tokens or message bodies.

## Config and secrets

- Local: `.env` (gitignored), copied from `.env.example`.
- VPS: `/etc/ngram-intercom/ngram.env` (chmod 600, owned by the service user), loaded via `EnvironmentFile`.
- Code in `/opt/ngram-intercom`, data in `/var/lib/ngram-intercom`, backups in `/var/backups/ngram-intercom`.
- Editable lists and rules live in `config/` (app rules, stopwords, politeness, filler).
- The Intercom API version is one constant: `src/intercom/constants.ts`.

## Merchant text definition (allowlist, not blocklist)

Merchant text is:

- `conversation.source` body when `source.author.type` is `user`, `lead` or `contact`, plus
- conversation parts with `part_type` = `comment` or `open` (a merchant reply that reopens a closed
  conversation) whose `author.type` is `user`, `lead` or `contact` AND `author.from_ai_agent` is not true.

Conversations tagged `gdpr_evey` (automated Shopify GDPR email, 94% of the workspace) are excluded.

Everything else is excluded: admin, bot, team, Fin (`from_ai_agent` / `is_ai_answer`), notes,
assignments and every system part type. Do not detect Fin by `author.type` alone. Unknown part types
arrive as `unknown` on 2.18: log and skip.

## Deploy and restart

- Deploy the committed HEAD: `NGRAM_DEPLOY_HOST=<ssh host> sh scripts/deploy.sh` (copies, `npm ci`,
  build, installs units, restarts the web app). It never touches nginx.
- `systemctl restart ngram-intercom`, `journalctl -u ngram-intercom -f`
- Nightly: `ngram-sync.timer` (sync, phrase feed, then `pipeline`: topics and insights), `ngram-backup.timer`. Mondays 13:00 UTC: `ngram-brief.timer` emails the brief. A failed job emails an alert (`ngram-alert@.service`). Test mail: `cli notify --test`. Hourly at :40: `ngram-watch.timer` (light sync, spike alert). Run by hand with
  `systemctl start ngram-sync.service`.
- CLI on the VPS: `cd /opt/ngram-intercom && sudo -u ngram node --env-file=/etc/ngram-intercom/ngram.env dist/cli.js <command>`
  Commands: check, sync:backfill, sync:incremental, sync:refetch, remap, movers, topics, insights, pipeline, backtest, watch, notify, backup, verify.
- nginx site `ngram-kbpulse` shares the server with other sites: run `nginx -t` and compare every
  site's status before and after any change. Reload, never restart.

## Learned the hard way

- Never run `npm ci` or deploy while a backfill is running: it replaces `node_modules` under it.
- Raw message text must not be printed over SSH. Inspect real data through counts, masked shapes
  (`npm run verify`) and hashes only.
- Intercom's `statistics.count_conversation_parts` is off by one. Page parts only at the 500 cap.
- GitHub push protection rejects token-shaped test fixtures: build them from pieces at runtime.
- A regex class with `s` crosses line breaks. Keep PII patterns on one line.
- After changing redaction, boilerplate or word lists: `movers --reclean` or
  `movers --rebuild-boilerplate` (both rebuild the weekly phrase counts).
- Long shell heredocs with JS full of backslashes get mangled: use the edit tools.

## Insight feed

- `src/topics/` (embeddings, topics, themes, noise flags), `src/insights/` (detectors, help article check, insight text, brief).
- Thresholds: `config/insights.json`. Help center to app mapping lives there too.
- Restore test: copy the newest file from `/var/backups/ngram-intercom` to a scratch folder and open it with `openDb`; compare counts with live.
- After changing topic naming or noise rules: `topics --reflag` (and `--rename` to rename everything), then `insights --weeks=9`.
- Topic and theme titles are the only model-written text. Phrase-based titles (no model) never lead an insight.

## Docs

- `docs/DECISIONS.md`: choices made without asking, with reasons
- `docs/API_NOTES.md`: where live Intercom behavior differs from the docs
- `docs/DISCOVERY.md`: Phase 2 findings on real data (no PII)
- `docs/BACKTEST.md`: top insights for the last 8 weeks, with `docs/backtest-eval.csv` and `scripts/precision.mjs`
