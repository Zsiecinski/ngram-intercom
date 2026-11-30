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
