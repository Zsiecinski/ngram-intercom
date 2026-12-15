# ngram-intercom

Google Books Ngram Viewer, but for Intercom, with discovery first.

- **What's moving** (home): the phrases in merchant messages that rose, appeared for the first time,
  or fell in the last complete week, per app and for the whole portfolio, already filtered for noise.
- **Chart view**: type words or phrases and see how often merchants say them over time, as a share of
  conversations, split by app and by Fin outcome, with a click through to the conversations in
  Intercom. Every feed row opens this view prefilled.

It is a single user tool. It runs on one VPS, stores everything in one SQLite file, and is reachable
only over HTTPS behind a password.

## How it works

1. **Sync.** A nightly job asks Intercom for conversations updated since the last run, fetches each
   one, and keeps only what merchants wrote. A one-off backfill loaded the last 12 months.
2. **Clean and redact.** Each merchant message is converted to text, stripped of quoted replies,
   signatures, auto-replies and boilerplate, then redacted (see Privacy) before it is stored.
3. **Index.** Messages go into SQLite with two full text indexes: exact words, and word forms
   (stemmed). Each conversation is filed under the week of its first merchant message, with its app,
   shop, Fin outcome, language and CSAT.
4. **Count phrases.** For every week and app, the job counts 1 to 3 word phrases once per
   conversation (`ngram_weekly`), skipping greetings, sign-offs, stopwords and redaction markers.
5. **Score the feed.** The movers job compares each phrase's week with its own previous 12 weeks and
   stores the Rising, New and Falling lists, so the home page loads instantly.
6. **Serve.** A small Fastify server on `127.0.0.1` answers the web app. nginx adds HTTPS and the
   password.

What counts as merchant text: the opening message when the author is a user, lead or contact, plus
`comment` and `open` parts by those authors that are not from the AI agent. Admin, bot, team, Fin,
notes, assignments and all system parts are never read into the index. Conversations tagged
`gdpr_evey` (automated Shopify GDPR mail, most of the workspace) are skipped entirely.

Outcome segments: `fin_resolved`, `fin_escalated` (Fin escalated, got negative feedback, handed off,
or a human replied after Fin), `fin_unresolved` (Fin took part, no outcome, no human), `human_only`,
`no_reply`.

## How the feed is scored and filtered

For each phrase, in each app tab and for All, the job looks at the last complete week (Monday to
Sunday, UTC) against the 12 weeks before it.

- **Eligible** means at least 5 conversations from at least 3 different shops this week, with shops
  making up at least 40% of those conversations. One loud merchant cannot carry a phrase.
- **Rising** needs a share at least 1.5 times its expected level, a z-score of 3 or more against
  the phrase's own history, and a count that chance alone would produce less than once in 10,000
  phrases. The spread used for z is the widest of three measures, so a phrase that
  is routinely up and down has to jump much further than a steady one.
- **New** means at most 1 conversation in the prior 12 weeks, checked against the full text index.
- **Falling** needs a real history (20 or more conversations over at least 6 weeks) and a drop to
  half the expected level or less, with z of -3 or lower.
- **Watchlist** shows every pinned phrase, whatever its score.

Phrases are hidden, each with a recorded reason, when they are:

| Reason | Meaning |
|---|---|
| `content rule` | Every word is a stopword, politeness or filler word |
| `background` | In more than 5% of all conversations, or equally common in every app |
| `single shop` | Too few shops behind the count |
| `volatility` | Up, but within this phrase's normal swings |
| `filler label` | The classifier labelled it as filler |
| `overlap: x` | A longer or cleaner phrase `x` covers the same conversations |
| `muted` | You muted it |

The exact formula and every threshold are in `docs/DECISIONS.md` (Phase 7). Thresholds can be changed
in `config/movers.json` without touching code, then `npm run movers`.

Numbers on a feed row (this week n of N, baseline, shops, Fin escalation, CSAT) come from the same
query engine as the chart, so a row and its chart always agree.

**Labels.** The top candidate phrases can be labelled `issue`, `feature`, `billing`, `how_to` or
`filler` by the Claude API. Only the phrase strings are sent, never message text. Each phrase is sent
once and the label is cached. This only runs when `ANTHROPIC_API_KEY` is set and you have turned it
on once with `npm run movers -- --confirm-classifier`. Turn it off again with
`npm run movers -- --confirm-classifier=false`. The model is set in `config/classifier.json`.

## Query syntax

| You type | You get |
|---|---|
| `refund` | One line: share of conversations that mention "refund" |
| `refund, cancel` | Two lines. A comma separates series |
| `charged twice + double charge + billed twice` | One line. `+` merges phrasings; a conversation counts once even if it uses several |
| `charged twice + double charge + billed twice, refund` | Two lines: the merged billing line and refund |
| `multi ticket & recurring` | AND: one line counting conversations where the merchant wrote both, in the same message or in different messages. `+` is OR, `&` is AND |
| `#billing & refund*` | `&` binds looser than `+`: `a + b & c` means (a or b) and c. Up to 4 parts. `Q&A` with no spaces stays one phrase |
| `#billing` | A saved term group, same as typing its phrases joined with `+` |
| `#billing + invoice, refund` | Groups mix with plain phrases |
| `refund*` | Prefix: refund, refunds, refunded, refunding |
| `"size chart"*` | Prefix on the last word of a phrase |
| `NEAR(refund charge, 8)` | Both words within 8 words of each other |
| `refund / cancel` | Ratio: conversations mentioning refund per conversation mentioning cancel. Needs a space on both sides of the slash |
| `size chart:kiwi` | Limits that one series to an app (`kiwi`, `evey`, `preorder`, `adu`, `wholesale`, `flash`, ...) |
| `"error: timeout"` | Quotes make a colon or comma plain text |

Phrases match whole words in order, ignoring case, punctuation and accents. Turn on **Word forms** to
match charge, charged and charges together.

Controls: date range, bucket (day, week, month), share or raw count, count conversations or distinct
shops, smoothing (a moving average of k buckets on each side), apps, split by app, Fin outcome,
language. Faded points have fewer than `MIN_DENOMINATOR` (20) conversations in the bucket. The whole
view lives in the URL, so a copied link reproduces it.

Click any point to list the conversations counted for it, each with a highlighted snippet and an
**Open in Intercom** link.

## Pin, mute and restore

On any feed row:

- **Pin** keeps the phrase in the Watchlist every week, on the current tab (or all tabs from All).
- **Mute** removes it from the feed for good. It survives every sync.
- **Unpin**, or **Restore** in the list under **Hidden as noise** at the bottom of the page, undoes
  either. Restoring a phrase that was hidden automatically also tells the filters to leave it alone
  from then on.

## Editing the word lists

The lists are plain text in `config/`, one entry per line, `#` starts a comment:

| File | Used for |
|---|---|
| `stopwords.txt` | Phrases made only of these words are never counted |
| `politeness.txt`, `filler.txt` | A phrase needs at least one word outside these and the stopwords to show in the feed |
| `greetings.txt` | Lines at the start of a message made of these words are skipped when counting |
| `signoffs.txt` | Lines at the end of a message made of these words are skipped when counting |

After editing on the VPS (or deploying an edit):

```
cd /opt/ngram-intercom
sudo -u ngram node --env-file=/etc/ngram-intercom/ngram.env dist/cli.js movers --rebuild-ngrams
```

`--rebuild-ngrams` recounts every week with the new lists (about a minute). Greeting and sign-off
lines stay in the full text index either way, so the chart still finds them.

## Events and term groups

Both live at the bottom of the chart view.

- **Events** (date, label, kind, optional app and link) appear as dashed vertical markers on every
  chart whose range includes the date.
- **Term groups** are named sets of phrasings, one per line, used in queries as `#name`. From the
  feed, **+ Group** on a row adds that phrase to a group.

## App mapping

`config/apps.json` holds ordered rules; the first match wins and the fallback is `unknown`:

```json
{ "field": "custom_attributes.Brand", "match": "regex", "pattern": "kiwi", "app": "kiwi" }
```

Fields: `custom_attributes.Brand`, `source.url`, `tags`, `ai_agent.source_title`,
`contact.Application`, `team_assignee_id`, `source.subject`. Match types: `regex`, `equals`,
`contains` (all case-insensitive). The `exclude` list drops conversations from the corpus entirely.

To change the mapping, edit the file, deploy, then:

```
cd /opt/ngram-intercom
sudo -u ngram node --env-file=/etc/ngram-intercom/ngram.env dist/cli.js remap
sudo -u ngram node --env-file=/etc/ngram-intercom/ngram.env dist/cli.js movers
sudo systemctl restart ngram-intercom
```

`remap` reapplies the rules to stored conversations without calling Intercom.

## Rerunning the backfill

The backfill is checkpointed and idempotent. It can be stopped and started at any time.

```
sudo systemd-run --unit=ngram-backfill --uid=ngram --gid=ngram \
  --working-directory=/opt/ngram-intercom \
  -p EnvironmentFile=/etc/ngram-intercom/ngram.env -p Environment=HOME=/var/lib/ngram-intercom \
  /usr/bin/node dist/cli.js sync:backfill
journalctl -u ngram-backfill -f
```

Flags: `--since=2026-01-01 --until=2026-02-01` for a window, `--restart` to enumerate again from the
start. Conversations that are already stored and unchanged are not fetched again.

## Operations

Everything runs on the VPS as the `ngram` user.

| What | Where |
|---|---|
| Code | `/opt/ngram-intercom` |
| Database | `/var/lib/ngram-intercom/ngram.db` |
| Secrets and settings | `/etc/ngram-intercom/ngram.env` (mode 600) |
| Backups | `/var/backups/ngram-intercom` (mode 700) |
| Web app | `ngram-intercom.service`, `127.0.0.1:8791` |
| Nightly sync, then feed scoring | `ngram-sync.timer`, 03:15 server time |
| Nightly backup | `ngram-backup.timer`, 04:45 server time |
| Public site | nginx site `ngram-kbpulse`, HTTPS by certbot, basic auth |

**Status**

```
systemctl status ngram-intercom
systemctl list-timers 'ngram-*'
curl -s http://127.0.0.1:8791/api/status
```

The footer of every page shows the last sync, the counts and the number of failed conversations.

**Logs** (journald)

```
journalctl -u ngram-intercom -f          # web app
journalctl -u ngram-sync -n 200          # last nightly sync and feed run
journalctl -u ngram-backup -n 50         # last backup
journalctl -u ngram-sync --since yesterday -p warning
```

Logs never contain tokens or message text. A sync that fails exits non-zero and leaves a `sync_runs`
row with the error; a run where single conversations failed exits 1 and lists them.

**Run a job by hand**

```
sudo systemctl start ngram-sync.service
sudo systemctl start ngram-backup.service
```

**Deploy** (from a checkout, deploys the committed HEAD)

```
NGRAM_DEPLOY_HOST=root@<vps> scripts/deploy.sh
```

It copies the code, runs `npm ci` and `npm run build` as `ngram`, installs the systemd units and
restarts the web app. It never touches nginx.

**Backups and restore**

Each night `VACUUM INTO` writes `ngram-YYYYMMDD-HHMMSS.db`, checks it with `PRAGMA integrity_check`,
and deletes backups older than 14 days. To restore:

```
sudo systemctl stop ngram-intercom ngram-sync.timer
sudo -u ngram cp /var/lib/ngram-intercom/ngram.db /var/lib/ngram-intercom/ngram.db.before-restore
sudo -u ngram rm -f /var/lib/ngram-intercom/ngram.db-wal /var/lib/ngram-intercom/ngram.db-shm
sudo -u ngram cp /var/backups/ngram-intercom/ngram-<stamp>.db /var/lib/ngram-intercom/ngram.db
sudo -u ngram sqlite3 /var/lib/ngram-intercom/ngram.db 'PRAGMA integrity_check;'
sudo systemctl start ngram-intercom ngram-sync.timer
sudo systemctl start ngram-sync.service     # catches up from the backup's checkpoint
```

**Rotating tokens**

```
ssh -t root@<vps> ngram-set-key INTERCOM_TOKEN       # prompts, input hidden
ssh -t root@<vps> ngram-set-key ANTHROPIC_API_KEY
sudo systemctl restart ngram-intercom
```

The timers read the file on each run, so they pick up the new value on their own. Do not rotate
`HASH_SECRET`: stored contact hashes would stop matching, and repeat contacts would look new.

**Changing the dashboard password**

```
ssh -t root@<vps> htpasswd -B /etc/nginx/ngram-intercom.htpasswd <user>
```

No nginx reload is needed.

## Privacy

- Only merchant-written text is stored. No admin, Fin, bot or note text.
- Before anything is written, emails become `[EMAIL]`, phone-like numbers `[PHONE]`, URLs
  `[URL:host]` (path and query dropped), long keys and ids `[TOKEN]`, and the names of the
  conversation's contacts `[NAME]`.
- Contact ids are stored only as an HMAC-SHA256 hash. No names, emails or raw API payloads are kept.
  CSAT remark text is not stored, only whether one exists.
- The Shopify shop domain is stored as is: it identifies a store, not a person.
- Message text never leaves the VPS. The only outbound data is the optional list of short phrase
  strings sent to the classifier, after your confirmation.
- The app listens on `127.0.0.1` only. Public access is HTTPS with a password, `noindex`, and
  `Referrer-Policy: no-referrer` so chart URLs are not passed to Intercom when you click through.
- Conversations deleted in Intercom are purged on the next sync, redacted parts are dropped, and
  anything older than `RETENTION_MONTHS` (13) is removed.

## Development

```
npm install
npm run setup          # installs the pre-commit hook that blocks secrets and databases
cp .env.example .env   # local values only, never committed
npm run typecheck && npm run lint && npm test
npm run build && npm run test:ui   # browser smoke test on synthetic data, screenshots in test-results/
npm run dev            # API on 127.0.0.1:8791
npm run dev:web        # Vite dev server, proxies /api
```

`CLAUDE.md` has the hard rules. `docs/DISCOVERY.md` describes the real data, `docs/API_NOTES.md` lists
where Intercom's API differs from its docs, and `docs/DECISIONS.md` records every design choice.

## Roadmap

Deliberately not built yet:

- Before and after comparison around an event marker
- Slack alerts for watchlist spikes
- AI summaries of the conversations behind a spike
- Suggested similar phrasings for term groups
- A weekly digest
- Plan segmentation (the Shopify plan and app plan are already stored per conversation)
- Webhooks for same-hour freshness

## The insight feed

The home page is "This week in support": a short brief, then insight cards ranked by impact.

- Requests are grouped by meaning on the server (local embedding model, no text leaves it) into
  topics, and topics into themes.
- Detectors compare the last complete week with the 8 weeks before: rising, new and falling
  themes, Fin handing off more than usual, low CSAT, repeat contact within 14 days, app volume,
  language mix.
- Each card has what happened, the numbers, how the requests were handled, why, whether a help
  article covers it, one suggested action and a confidence level. Small numbers are labelled.
- `INSIGHT_MODE=phrases_only` (default): only phrase strings, topic titles and counts go to the
  Claude API, for naming. `INSIGHT_MODE=redacted_text`: Claude also reads up to 30 redacted
  excerpts per insight plus the closest help articles, and writes what merchants are asking, the
  likely cause, whether an article really answers it, and a concrete next step. Sentences with
  numbers, quotes or redaction markers are dropped; the numbers on a card always come from counts.
- Commands: `topics`, `insights`, `pipeline` (both, timed), `backtest`. See
  `docs/BACKTEST.md` and `docs/DECISIONS.md`.
