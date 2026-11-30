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
