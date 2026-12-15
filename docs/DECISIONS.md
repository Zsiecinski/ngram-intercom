# Decisions

Choices made without asking, newest last. Each entry: what, why.

## Phase 0

- **ESM TypeScript with NodeNext resolution.** Matches current Node LTS defaults; source imports use
  `.js` extensions. Development runs through `tsx`, production runs compiled output from `dist/`.
- **Node engine >= 22.** Developed on Node 24 (LTS). The VPS version is checked in Phase 9 and this
  floor is adjusted if the box runs something older.
- **One CLI entry (`src/cli.ts`) behind the npm scripts.** Keeps batch jobs discoverable and gives
  systemd units one stable command shape.
- **`HOST` is not configurable.** The server always binds 127.0.0.1 (hard rule 5), so a bad env value
  cannot expose it.
- **`loadConfig` rejects the literal placeholder `changeme`.** A copied but unedited `.env` fails fast
  instead of calling Intercom with a junk token.
- **Pre-commit hook never prints matched text.** It reports the pattern name and a count only, so a
  blocked secret does not end up in terminal scrollback or CI logs.
- **Default port 8787.** Provisional. Phase 9 checks for conflicts with the other services on the VPS.

## Phase 1

- **Token bucket with a one second burst** (capacity = floor(rps)), a concurrency semaphore, and one
  shared "pause until" gate. A 429 or a low remaining budget pauses every in-flight request path, not
  just the one that saw it.
- **Reserve 10% of the window.** When `X-RateLimit-Remaining` drops to 10% of `X-RateLimit-Limit` the
  client waits for the window reset, because other integrations share the workspace budget.
- **429s do not count toward the 5 attempt cap** for 5xx and network errors. They have their own cap
  (10 in a row) so a long throttle cannot mark a conversation as failed too early.
- **4xx other than 429 is never retried.** Only the Intercom error code is surfaced; response bodies
  are never put in error messages or logs.
- **Injectable clock, fetch and random** so retry and throttle timing is tested on a virtual clock.

## VPS conventions found (read-only inspection, 2026-11-30)

- Ubuntu 24.04, Node 24 at `/usr/bin/node`, 2 vCPU, 8 GB RAM, 65 GB free.
- Existing services run as **systemd units** in `/etc/systemd/system` with timers for scheduled jobs
  (one older app uses pm2). This project follows the systemd convention.
- The reverse proxy is **nginx with certbot**, one file per site in `/etc/nginx/sites-enabled`
  (for example `space-kbpulse.conf`). Caddy is installed but inactive. The brief prefers Caddy, but
  nginx owns ports 80 and 443, so the site will be an nginx server block with Let's Encrypt and
  `auth_basic`. Zach is asked before anything in nginx is touched.
- Port 8787 (the Phase 0 default) is taken. The app uses **127.0.0.1:8791**, which is free.
- Created so far: system user `ngram`, `/etc/ngram-intercom/ngram.env` (600, owned by `ngram`, with a
  server-generated `HASH_SECRET`), `/var/lib/ngram-intercom`, and `/usr/local/bin/ngram-set-key`
  (hidden-input helper for adding keys, source in `scripts/set-key.sh`).

## Phase 2 (confirmed by Zach on 2026-11-30)

- **GDPR webhook email is excluded** (tag `gdpr_evey`): at enumeration with a `tag_ids NIN` search
  filter and again at ingest through the `exclude` list in `config/apps.json`.
- **App = `custom_attributes.Brand`**, then source URL host, app tags, Fin workflow name, contact
  `Application`, team, then `unknown`.
- **Shop = contact `shopify_domain`**, then contact `external_id`, then the conversation's
  "Shopify Domain (confirmed)". One contact fetch per contact, cached in `contacts_cache` by hashed id.
- **Plan** = contact "Shopify Plan" (`plan`) and "Latest Subscription" (`app_plan`), current values.
- **Reverse proxy is nginx with certbot** (confirmed), not Caddy.
- Admin names are never written to docs. Samples were deleted from the VPS after confirmation.

## Phase 3

- **Extra segment `fin_unresolved`.** Fin took part live, left no resolution state, and no human
  replied. The brief's four segments had no honest home for these (about 15% of Fin conversations).
- **Redaction runs before boilerplate hashing** (the brief lists them the other way round). Stored
  line hashes and the post-backfill re-clean then work on the same redacted text, and no hash ever
  depends on raw PII. Redaction still happens before anything is written.
- **Boilerplate flags are sticky.** Once a line is removed from stored text it can no longer be
  counted, so a flag is never cleared automatically. Line hashes ignore case, spacing and digits.
- **FTS indexes a transformed copy of the text** (view `messages_fts_src`) in which each redaction
  marker is one unusual token. Otherwise a chart query for "email" or "phone" would match every
  `[EMAIL]` and `[PHONE]` marker. Stored text keeps the readable markers; snippets are mapped back.
- **A conversation belongs to the week of its first merchant message** (`week` = Monday, UTC). A
  phrase match anywhere in the conversation counts in that week. Numerator and denominator then use
  the same unit, and a long thread is not counted in several weeks.
- **`shop_key`** = shop domain, else `c:` + hashed contact, else `v:` + conversation id. Distinct
  shop counts use it, so a sender with no known shop counts as one shop, not zero and not many.
- **`weekly_totals` and `ngram_weekly` include rollup rows** with `app_key = '*'` (and
  `segment = '*'`), because distinct shops cannot be summed across apps.
- **N-grams may span punctuation and line breaks inside one message**, exactly like an FTS5 phrase
  query, but never span two messages or a redaction marker.
- **Name redaction is case-aware**: a full contact name matches in any case, a single name word only
  in its capitalised or upper-case form, and common words are never treated as names.
- **Phone-like = 9 to 15 digits** with optional separators, excluding date shapes. Longer digit runs
  become `[TOKEN]`. Long Shopify numeric ids are therefore masked too, which is the safe side.
- **Language** = Intercom's `Language` attribute, else local detection for text over 40 characters,
  else `und`.
- **Auto-reply and signature stripping apply to email conversations only.** Quoted-reply stripping
  applies everywhere.
- **Extra columns** beyond the brief: `day`, `shop_key`, `app_plan`, `excluded`, and three inputs
  kept for `npm run remap` (`source_url_host`, `fin_source_title`, `contact_app`).
- **Rating honors the `ignore_csat` tag** and is null when a rating was requested but not given.

## Phase 4 and 5

- **Enumeration filters GDPR mail in the search itself** (`tag_ids NIN`), resolved from the
  `exclude` rules by tag name. 30 day windows overlap by one second; the queue is keyed by
  conversation id, so overlap can never create duplicates.
- **Each conversation is one transaction** (fetch, process, upsert, mark done). A hard kill loses at
  most the conversations in flight, and they are still `pending` on the next run.
- **Parts are paged only at the 500 part cap**, because Intercom's part statistic is off by one.
- **A killed run is marked `failed: interrupted`** when the next run of the same kind starts.
- **Incremental sync skips a conversation whose stored `updated_at` is not older** than the search
  result, so the two hour overlap costs no refetches and a second run is a no-op.
- **The checkpoint advances only when a run completes.** An interrupted run redoes its window.
- **Retention is measured from the first merchant message** (creation time when there is none).
- **Exit codes**: 0 ok, 1 when any conversation failed, 3 when stopped by a signal.

## Phase 6

- **Denominators come straight from `conversations`**, not from `weekly_totals`, so any filter
  (language, several apps, date range) gives an exact denominator. `weekly_totals` feeds the movers
  engine and the status page.
- **Smoothing pools the window for shares and ratios** (sum of numerators over sum of
  denominators, k buckets each side) and is a plain mean for counts. A thin week cannot swing the
  line. The unsmoothed value is returned next to it.
- **A ratio series `a / b`** is matches of a over matches of b in the same bucket, null when b is 0.
- **`a & b` is AND per conversation** (2026-12-15, at Zach's request): one FTS5 subquery per side,
  so the sides may sit in different merchant messages of the same conversation. A single FTS5
  `AND` would need both in one message, like `NEAR`. `&` binds looser than `+`, allows up to 4
  parts, and stays plain text between two letters (`Q&A`). Group members cannot contain `&`.
- **The app suffix needs no space** (`size chart:kiwi`). A colon inside quotes is plain text.
- **Only letters and digits from user input reach FTS5**, always inside a quoted phrase, so query
  operators cannot be injected. `NEAR(...)` is rebuilt from its sanitised parts.
- **Fin escalation rate** = conversations in segment `fin_escalated` over conversations where Fin
  took part live. **Average CSAT** = mean rating over rated conversations. Baseline = the same
  figures for every conversation under the same filters and period.
- **Writes need JSON and a same-origin `Origin`**, because browsers send basic auth on cross-site
  requests automatically.
- **Cache key** = normalised query plus options. It is emptied when any sync or movers run finishes,
  and when a term group changes.

## Phase 7: the feed

Scored per app tab and for the whole portfolio (`*`), for one target week W against the 12 weeks
before it. All thresholds live in `config/movers.json` (defaults in `src/movers/score.ts`).

For a gram with `c` conversations this week out of `N`, and weekly history `c_w` out of `N_w`:

    baseShare = (sum(c_w) + 0.5) / (sum(N_w) + 250)
    expected  = baseShare * N
    lift      = (c + 2) / (expected + 2)
    spread    = max( 1.4826 * MAD(share_w),
                     (P90(share_w) - median(share_w)) / 1.2816,
                     sqrt(baseShare * (1 - baseShare) / N),
                     0.002 )
    z         = (c / N - median(share_w)) / spread
    score     = min(z, 12) * log2(lift) * ln(1 + (c - expected))

- **Why three spreads.** MAD alone is zero for a phrase that appears every other week. The gap to
  the 90th percentile catches that bursty pattern, so a routinely volatile phrase gets a wide spread
  and a low z. The binomial term stops a tiny week from looking significant.
- **Why the pseudo counts.** `+2` in the lift and `+0.5 / +250` in the baseline mean 3 conversations
  after none is a lift of about 2, not infinity.
- **Rising** needs `c >= 5`, `shops >= 3`, `shops >= 0.4 * c`, `lift >= 1.5`, `z >= 3`.
- **New** = at most 1 conversation in the prior 12 weeks, checked against the full text index
  (the stored table only keeps grams with 3 or more per week), with the same eligibility. Ranked by
  shops times ln(1 + c).
- **Falling** needs at least 20 conversations over the history in at least 6 weeks, `lift <= 0.5`
  and `z <= -3`, with the spread measured on the down side (median minus the 10th percentile).
- **Filters, in order**, each recorded as the hidden reason: muted, content rule (no token outside
  stopwords, politeness and filler), background (more than 5% of conversations over the history, or
  at least 1% and nearly the same share across three or more large apps, coefficient of variation
  under 0.25), single shop (the shop rules above), volatility (lift passes, z does not), filler
  label. A restored or pinned phrase skips all of them from then on (`phrase_state.allow`).
- **Extra hidden reason `single shop`** beyond the brief's list, so a loud merchant is visible in
  the hidden list instead of silently missing.
- **Overlap collapse**: a longer gram that only adds stopwords is dropped in favour of the shorter;
  otherwise when the longer keeps 80% of the shorter's conversations the shorter is dropped.
- **Row numbers come from the chart engine**, not from the n-gram table: each stored row runs the
  same exact-phrase query the chart would. Feed and chart therefore agree by construction. The
  n-gram table is only used to find and rank candidates.
- **Classifier**: `claude-opus-5-5` by default (`config/classifier.json`), structured output, batches
  of 100 phrases, one label per phrase cached forever in `phrase_state` on the all-apps row. Only
  phrases of up to 3 plain words are sent. It runs only when `ANTHROPIC_API_KEY` is set and Zach has
  confirmed (`npm run movers -- --confirm-classifier`). A refused or failed batch leaves its
  phrases unlabelled and the feed still works. No server-side refusal fallback is configured,
  because a short phrase list is not a plausible refusal case.
- **Older weeks are computed on first view** and stored; the nightly job covers the last complete
  week.

## Tuning on real data (2026-11-30)

Found by running the checks on the full backfill. All judged from counts and shapes, not from
reading message text.

- **Conversations started from Intercom's own preview surface are excluded** (`source.url` on
  `app.intercom.com` or `widget.intercom.io`). One contact had about 710 conversations, 380 of them
  from there: internal testing. It had pushed the `unknown` app to 28% of some weeks.
- **New apps from hosts and brands the 300 conversation sample missed**: `flash` (Flash Announcement
  Bar, Countdown Timer, AI Chatbot) and `free_gift` (Free Gift With Order, zenapps hosts).
- **A URL marker only keeps a real hostname.** Auto-linked phone numbers arrive as URLs whose host
  is the number, and the first version kept them as `[URL:555-...]`. Anything that is not a
  hostname becomes `[PHONE]`, `[URL:ip-address]` or `[URL:unknown]`.
- **Phone matching stays on one line**, digit runs over 15 digits become `[TOKEN]`, and text is
  redacted a second time after boilerplate lines are removed.
- **Grams carrying 7 or more digits in numeric tokens are dropped.** They are ids, amounts or the
  two halves of a phone number.
- **Template rule for boilerplate**: besides the brief's rule (more than 25 conversations, over 20
  characters), a line of 40 or more characters repeated in 5 or more conversations is boilerplate
  (`BOILERPLATE_LONG_MIN_CONVS`). In email, 21% of long lines repeat across 3 or more conversations,
  against 3% in chat: newsletters, solicitations and automated notices. This flagged 873 lines and
  changed 3,115 messages.
- **Rising also needs an exact Poisson tail probability below 0.0001** (`pMax`). About 40,000
  phrases are tested every week, and with the z-score alone "5 conversations where 1 is expected"
  passed, which happens by chance about once in 270 phrases. Typical weeks went from 24 to 33
  Rising rows down to 13 to 16.
- **Auto-reply filter audit**: on 150 random email conversations it dropped 21 of 248 merchant
  messages (8.5%). 20 of the 21 were the opening message and left the conversation with no text,
  which is the shape of an auto-responder answering outbound mail, not of a false positive.
- **Known gap**: split by app computes every app line separately (about 1.1 s uncached for 3 series
  across 9 apps, 5 ms cached). The plain 3 series query is 180 ms at p95.

## Feed rebuild, phases 2 and 3 (2026-11-30)

- **Conversation kind** (`merchant_request`, `bulk_email`, `auto_reply`, `notification`, `other`)
  is decided by a score from combined signals, never one keyword. The signal table is in
  `docs/FEED_REVIEW.md`. A teammate reply always keeps a conversation as a merchant request.
- **The detector reads the message before boilerplate removal** and stores only its features
  (`kind_features`: which footer and promotional patterns matched, link count, length, flags). The
  kind can then be recomputed later without the text, for example when more senders of the same
  body arrive. The text itself is never kept in that form.
- **Body fingerprint** = the first 400 normalised characters of the opening message. The same
  fingerprint from 2 or more other contacts is strong evidence of a template; from 4 or more it is
  decisive on its own.
- **Only `merchant_request` counts** in weekly totals, phrase counts, the feed and outcome stats
  (`CORPUS`). The chart has an "Include non-merchant email" toggle, off by default (`all=1`).
- **Email was refetched once** (7,146 conversations, about 7,200 calls) because footer lines had
  already been stripped from stored text and the auto-reply flag was never stored. Chat needed no
  refetch.
- **Conversation language stays Intercom's `Language` attribute first**, then local detection. The
  new brief asked for the majority of per-message detection, but on this data the local detector
  mislabels short messages and agrees with Intercom on 90% of longer ones, so Intercom's value is the
  better conversation label. Per-message language is stored (`messages.lang`); messages of 40
  characters or fewer inherit the conversation language. A hand-check sample is on `/review`.
- **Everything in the feed is per language.** `weekly_totals` and `ngram_weekly` carry a `lang`
  column; a phrase is only ever compared with conversations in the same language. The feed is
  English by default and every other language with enough history has its own feed.
- **Function words are learned**: a token in more than 10% of a language's conversations over the
  trailing 12 weeks (`functionWordShare`). The shipped lists are a supplement. Because shipped
  stopwords are never counted as single-word phrases, learning adds what the lists lack, which is
  exactly the case for German and Dutch.
- **Fragment rule**: a phrase that starts or ends with a function word, a stopword or a bare number
  is not a candidate ("are receiving", "to 40", "the size chart"). The clean form is counted
  separately, so nothing is lost. Hidden reason `fragment`.
- **A language needs 30 conversations in an app over 12 weeks** (`langMinHistory`) before anything
  in it can rank. The tab says so instead of showing an empty list.
- **Falling uses an exact Poisson lower tail** (`fallPMax` 0.01, with the count at most half of
  expected). The z-score version could not fire at this volume (see FEED_REVIEW section 3).
- **The baseline prior is capped at 5% of the real volume.** The fixed 250 pseudo-conversations
  suited English (about 4,500 per 12 weeks) but swamped German (72), making every word look new.
- **Derived tables were dropped and recreated** by migration 5 (`weekly_totals`, `ngram_weekly`,
  `movers`). They are rebuilt from `conversations` and `messages`. The old feed for Nov 23 was
  copied to `movers_before` first, for the before and after comparison.

## Feed rebuild, phase 4: topics (2026-11-30)

Zach answered "do what you think is best" to the three open questions, so:

- **INSIGHT_MODE is `phrases_only`.** Only phrase strings and aggregate numbers go to the Claude
  API. Set explicitly in `/etc/ngram-intercom/ngram.env`. Switching to `redacted_text` stays his call.
- **Embedding model: `Xenova/multilingual-e5-small`, 8 bit, run locally** with transformers.js.
  Measured on the VPS (2 vCPU, 8 GB): 27.5 requests per second, about 12.5 minutes for the whole
  corpus, 1.3 to 1.8 GB of memory at peak. The nightly job only embeds new requests (seconds).
  The model is downloaded once to `/var/lib/ngram-intercom/models`. No text leaves the server.
- **New app rules and both exclusions were applied** (`config/apps.json`): kiwi_variants,
  kiwi_returns, ultimate_upsell, flash, free_gift; internal tester and Intercom preview hosts excluded.
- **One vector per conversation, not per message.** The first four merchant messages, with
  greetings and sign-offs removed, are joined and embedded. A request is usually spread over the
  first few messages, and per-message vectors made "ok" and "thanks" into topics.
- **Vectors are centered per language.** The small model puts every German request near every
  other German request. Subtracting the mean of the request's own language (40 requests minimum,
  otherwise the overall mean) lets requests group by subject across languages.
- **Clustering**: spherical k-means per app, k = 1.3 * sqrt(n) clamped to 4..160, centroids merged
  at cosine 0.8, a request joins a topic only at similarity 0.3 or more. Topic ids are stable: the
  centroid is fixed at fit time, new requests are assigned nightly, and leftovers are clustered
  into new topics when enough of them agree.
- **Merge threshold stays at 0.8.** Measured the nearest-neighbour similarity between topics
  (median 0.65 for Kiwi). Merging at 0.75 removes only 6 of 141 Kiwi topics; merging at 0.70
  chains 15 unrelated topics into one. So near-duplicates ("not showing" has 13 variants, most
  below 0.7 to each other) are not merged in storage. Instead the insight step will fold related
  topics under one card when their centroids are at 0.7 or more and they move together.
- **Topic names come from Claude, from phrases only**: the top TF-IDF phrases and counts per
  topic (72,865 characters for 348 topics in one run), never message text. Topics the model
  cannot name from phrases are titled "Unclear: ..." (57 of 368) and will not lead an insight.
- **Content-free button echoes are removed** ("Proceed", "This was helpful"): a whole short
  message seen in 30 or more conversations with no subject word. 13,707 messages dropped.
  Contact-form footers (IP, user agent lines) and mail header blocks without a From line are
  stripped too. All three had formed their own topics.
- **Result**: 368 topics, 18,786 of 19,256 merchant requests assigned (97.6%), median cohesion
  0.54. Some topics are filler by nature (requests for a human, acknowledgement replies, guest
  post pitches, marketing outreach). They are kept as topics so they stay countable, and will be
  flagged as noise in phase 5 so they cannot become insights.

## Feed rebuild, phases 5 to 10: detectors, insights, brief (2026-11-30)

Zach said to use my judgement on the topic grouping, so these were decided without asking.

- **Themes on top of topics.** About 200 merchant requests a week spread over 368 topics leaves
  one or two requests per topic per week: in the week of Nov 23 no topic had 5 shops. Topics are
  therefore grouped into themes (average-linkage on topic centres, join at 0.45, at most 40 per
  app; 111 themes). Detectors run on themes. When one clearly named topic is at least 60% of a
  theme's requests, the insight carries that topic's name.
- **Topics that are not merchant requests leave the corpus.** Topics labelled filler are sorted
  by the naming model (from the title and phrase strings only) into request, vague, wants a
  human, outreach, automated. Conversations in outreach and automated topics (868) get kind
  bulk_email or notification, so the chart, totals and feed all leave them out the same way.
  `topics --reflag` undoes and redoes this. Vague, wants-a-human and filler topics stay in the
  totals but are not part of any theme.
- **Phrases need 3 shops.** A phrase describes a topic only if at least 3 shops used it. This
  came from finding a person's name and a store's name as phrase-based topic titles. Topics were
  renamed once after the change. Phrase-based titles never lead an insight.
- **Windows.** "Usual" is the 8 weeks before the scored week. Volume (rising, new, falling, app
  volume, language mix) compares one week. Handling (Fin hand-off, CSAT, repeat contact) looks at
  the 4 weeks ending with the scored week, against the app's rate over the 8 weeks before that,
  because one week has too few Fin conversations or ratings per theme to say anything.
- **Expected volume follows the app.** A theme's expected count is its share of the app over the
  baseline times the app's requests this week, so a quiet or busy week for the whole app does not
  make every theme fall or rise. The app-level change is its own insight.
- **Tests.** Rising and falling use exact Poisson tails (p at most 0.02), Fin hand-off and
  language mix exact binomial tails. Thresholds are in `config/insights.json` /
  `DEFAULT_INSIGHT_PARAMS`.
- **Impact score.** Extra requests a week behind all of an insight's signals (handling signals
  as excess hand-offs, bad ratings times 1.5, excess repeats, each per week; app volume at 0.15),
  times sqrt(shops / 10) capped at 1, halved when one shop has half or more of the requests.
- **Floors.** 5 shops on the All tab, 3 on an app tab, applied when the page is requested.
  Below 3 shops an insight is stored as hidden and listed under "Hidden as noise" with the reason.
- **Calendar.** Black Friday, Cyber Monday and the year end are seeded as events (kind calendar).
  They are mentioned only on insights about volume, and in the brief.
- **Help article check.** Published articles are read from the Articles API (read only, 1,299 of
  1,711) and embedded locally. Both sides are mean-centred per app (otherwise one generic article
  matched everything). Each request looks for its own closest article; a theme is covered when
  half of its requests have one within 0.30, partly covered from a quarter. The wording stays
  hedged ("possible knowledge gap") because this is a similarity measure, not a reading of the
  article. The API list does not expose translations, so the language of an article is taken from
  its URL; every help center is English only by that measure.
- **Insight text is templates.** In phrases_only mode every sentence is built from stored counts.
  The redacted_text mode (Claude-written text with sentence checking) is not built; the setting
  is read but changes nothing yet.
- **Suggested actions** come from a fixed list of 11 (`ACTIONS` in src/insights/build.ts).
- **Search by meaning** embeds the query in the web process (model loads on first use, about 2
  seconds) and counts requests at least 0.40 similar.
- **Nightly order.** sync, kinds, phrase feed, then `pipeline`: topics (embed, place, name,
  flag, themes), insights (articles, detectors, insights, brief). Measured on the VPS with no new
  requests: topics 5 s at 732 MB, insights 39 s at 972 MB. A full re-embed is about 12.5 minutes.

## redacted_text mode (2026-11-30)

Zach asked for Claude-written insight text and for the help articles to be actually read, and
said the earlier network-capture and name concerns do not worry him. `INSIGHT_MODE=redacted_text`
is now set on the VPS.

- **What is sent, per insight:** the app name, the working title, the count sentences already on
  the card, up to 30 excerpts (first merchant message, redacted at ingest, cut to 600 characters,
  with language and outcome), and the text of up to 3 closest help articles (public content, cut
  to 3,500 characters each). No shop identifiers, contact hashes or conversation ids.
- **What comes back:** what merchants are asking (at most 2 sentences), a likely cause (1), an
  article verdict (answers, partly, does not answer, no article) with one sentence on what is
  missing, one action from the fixed list, and one concrete next step.
- **Sentence check:** a sentence is dropped if it contains a digit, a quotation mark, a redaction
  marker, or is too long. So the model cannot introduce numbers or quote a merchant; every number
  on a card still comes from the counts. If the main sentence does not survive, the card keeps
  its template text. On the first real run, 9 insights were written and 0 sentences dropped.
- **The verdict replaces the similarity guess.** Similarity only picks which 3 articles Claude
  reads. Rule-based actions stay in two cases that rest on counts: "reach out to the few shops"
  and "watch" on low confidence.
- **Scope and cost:** only the newest week is written nightly, at most 15 insights, about 160
  excerpts in total. Results are cached by the exact payload, so re-scoring the same week sends
  nothing. Older weeks keep template text unless `insights --write-all` is used.
- **Model:** `claude-opus-5-5` (config/classifier.json), structured output.

## Follow-ups after the insight feed (2026-11-30)

- **Feedback changes ranking.** Each "not useful" on the same theme in the 8 weeks before halves
  its rank. Two or more hide it, with the reason shown under "Hidden as noise". A "useful" lifts
  it by a quarter. Feedback on the current week does not reorder the page under your finger.
- **The brief is written by Claude** in redacted_text mode, from the template bullets plus each
  insight's summary and next step. A bullet is dropped if it contains a number that is not in
  those facts. With fewer than 3 surviving bullets the template brief is kept.
- **Leftover requests.** A request that fits no topic's radius joins its nearest topic at 0.20
  similarity once it is 14 days old (younger ones stay free so they can form a new topic). This
  placed 340 of 470. The 130 left have no usable text, belong to apps too small for topics, or
  are unlike everything else.
- **Search by meaning goes through topics.** Measured with 60 topic titles as queries: a direct
  cut-off at 0.40 found 19% of the topic's requests at 49% precision. Now a request matches when
  it is in a topic whose centre is at least 0.50 similar to the query (and within 0.20 of the
  best topic for that app), or is itself at least 0.50 similar.
- **Charts split by app** first ask which apps have any match, then build lines only for those,
  and take conversation totals from the bucket counts instead of extra queries.
- **Restore test.** The latest backup was copied to a scratch folder and opened with the current
  code: integrity ok, migrated to the current schema, 24,774 conversations and 136,996 messages
  (same as live), full-text search working.
- **Backtest scoring** stays with Zach: whether an insight is "real" is his call. The feedback
  buttons on the cards now collect the same judgement week by week.

## Email and the Handled button (2026-11-30)

- **Mail goes through the mail service already on the VPS** (`SMTP_URL` defaults to
  `smtp://127.0.0.1:25`). A test message was accepted by the recipient's mail server. Mail from
  a plain server can land in spam; if it does, set `SMTP_URL` to a real mailbox with
  `ngram-set-key SMTP_URL`. `MAIL_TO`, `MAIL_FROM` and `PUBLIC_URL` live in the env file, not in
  the repository.
- **Monday brief:** `ngram-brief.timer`, Mondays 13:00 UTC, sends the all-apps brief and a
  "what to do" list (insights with 5 or more shops, without volume lines, "no action" items and
  anything marked handled). Counts and theme-level summaries only, no merchant text.
- **Failure alert:** `ngram-sync.service` and `ngram-backup.service` have
  `OnFailure=ngram-alert@%n.service`, which mails the latest job records. A failed topics or
  insights step does not fail the job, so the pipeline sends the same alert itself.
- **Handled:** marking a card stores the group's requests a week and Fin hand-off rate at that
  moment. For 12 weeks the group stays out of the lists and the brief mail, and a "Handled"
  section shows then against now, measured the same way (4 weeks ending with the viewed week).
  Volume cards cannot be marked. Undo removes the mark.

## Using more of Intercom and Claude (2026-11-30)

Zach approved all of this, including storing replies and writing draft articles to Intercom.

- **Replies are stored.** Comments by Fin and by agents are kept in `replies` (at most 12 per
  conversation, 1,500 characters each), redacted with the same rules as merchant text. They are
  not part of the corpus: no phrase counts, no search, no topics. A deleted conversation loses
  its replies too. Conversations from 2026-08-31 on were refetched to fill them in.
- **Also stored per conversation:** seconds to the first reply, seconds to the first reply by a
  person, Intercom's time to first close, and the redacted comment left with a rating.
- **Plan.** A shop counts as paid when its app plan is on record and does not contain "free".
  Insights say how many requests come from paid shops and name the top plans. Many shops have
  no plan on record, so the share is a lower bound.
- **Wait for a person** is the median time from the merchant's first message to the first reply
  by an agent, over requests an agent replied to. Shown when there are at least 3.
- **Claude drafts the fix.** For up to 6 requests that an agent answered, Claude gets Fin's last
  answer and the agent's replies, plus comments left with low ratings. It returns one sentence
  on what agents said that Fin did not, and, when the answers are repeatable, a draft article of
  at most 220 words built only from those answers and the existing articles. A draft with a
  redaction marker is discarded. Drafts are marked as needing a human check.
- **Saving to Intercom** creates a new article with `state: draft` through `POST /articles`,
  only when the button is pressed. Nothing published is ever changed. This is the tool's only
  write to Intercom.
- **Ask box.** A question is embedded locally, matched like search by meaning over the last 90
  days, and the 30 closest requests go to Claude with counted facts. Sentences whose numbers are
  not in those facts are dropped. Available only in redacted_text mode.
- **Hourly watch** instead of webhooks. Webhooks need a public endpoint without the login, which
  means changing the reverse proxy. `ngram-watch.timer` runs a light sync at :40 every hour
  except 03:40, places new requests into topics and mails a spike: an app at 8 or more requests
  in 3 hours and 3 times its usual for those hours, or a theme at 5 or more from 4 shops in 24
  hours and 4 times its usual, each at p of 0.001 or less. The same spike is not mailed again
  for 12 hours.

## Audit (2026-11-30)

An independent review pass read the code written that day and reported 15 findings. All were
fixed. The ones that change behaviour:

- **Before anything goes to the model** a last pass (`forModel`) replaces `[URL:host]` with
  `[URL]`, any myshopify address with `[SHOP]`, and digit runs of 7 or more with `[NUMBER]`.
  Stored text keeps the link host and the shop address; they are just never sent.
- **Agent names are redacted in stored replies**, like merchant names.
- **Output checks are stricter.** A redaction marker is tested on the whole text before it is
  split into sentences. Numbers written as words, single-quoted spans and backticks are
  rejected. Brief and answer numbers must come from the counted facts only, not from list
  numbering or titles. Cache keys carry `PROMPT_VERSION`: raise it when a prompt or check changes.
- **Theme ids are never reused** (`nextThemeId`), because feedback, handled marks and alert
  history are keyed by them.
- **"New" reports the new topic's own counts**, and a theme can be both new and rising.
- **Repeat contact** is measured over themed requests on both sides of the comparison.
- **Drafts saved to Intercom** are tracked in `insight_drafts`, with a pending row written before
  the call, so a second click or the nightly rebuild cannot create a second article.
- **A spike is marked as mailed only after the mail went out.**
- **One job at a time:** the nightly job and the hourly watch take the same file lock; the
  watch skips its hour when the nightly holds it.
- **A failed phrase feed no longer stops topics and insights**, and sends its own alert.
- **Topics first seen by the hourly watch** are flagged again by the nightly job with the model.
- **An app with fewer than 3 help articles** reports "not checked" instead of a false gap.
- **Files created by the services are not world-readable** (`UMask=0027`; the database is 640).

## "Expected" mark (2026-11-30)

Some flagged things are by design: exports have to be done by a person, so Fin handing most of
them off is correct. A card can be marked **Expected**. It then leaves the lists, the brief and
the Monday mail for good, and is listed under "Hidden as noise" with a "Flag it again" button.
Unlike Handled (12 weeks, tracks then against now) and Not useful (lowers rank), it is permanent
and says the true thing. Volume cards cannot be marked.

## CX Score as the satisfaction signal (2026-11-30)

Zach compared the feed with Intercom's own weekly trends. The topics mostly matched, but one of
Intercom's items rested on its CX Score, which the tool did not collect.

- Intercom's AI scores most closed conversations from 1 to 5. The score is on the conversation
  as custom attributes: "CX Score rating", "CX Score reasons" and "CX Score explanation". In a
  sample of 40 closed merchant requests, 34 had one. Ratings left by merchants run at about one
  a week per theme, which is too few to detect anything.
- Stored per conversation in `conv_extra`: the score, and the reason labels as "name:value"
  (for example "user_effort:high"). Only short lower-case identifiers are accepted, so no free
  text can arrive through that field. The explanation is free text about the conversation and
  is not stored.
- New signal `low_cx`: over the 4-week window, the share of scored conversations at 3 or lower
  is compared with the app's share over the 8 weeks before, with an exact binomial test. Needs
  8 scored and 4 low in the theme, 30 scored in the app, a gap of 15 points and p of 0.05 or
  less (`cx` in `config/insights.json`). "3 or lower" follows Intercom's own percentage, which
  counts 4 and 5 as positive, so the tile on a card can be read against Intercom's reports.
- `low_csat` is no longer raised. The kind stays so insights stored earlier still render.
- The card names the reasons Intercom gave most often on the low conversations, limited to the
  six labels that point at a problem. Labels this code does not know are not shown.
- Limits, from Intercom's help page: only closed chat or email conversations with at least 2
  merchant messages and 2 replies get a score, and it can take a few hours to appear. A
  conversation closed shortly before the nightly sync has no score yet. Whether a later sync picks
  it up depends on Intercom changing `updated_at` when it adds the score, which is not verified.
  Check the share of scored conversations per week after a few nights; if recent weeks lag, add
  a weekly refetch of the last two weeks.
