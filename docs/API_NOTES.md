# Intercom API notes

Differences between the documented Intercom API (v2.18) and what real responses show. When they
disagree, the code follows the real responses and the difference is recorded here.

Nothing recorded yet. First entries arrive in Phase 1 (live call) and Phase 2 (discovery).

## Checked against the v2.18 reference (2026-11-30, before any live call)

- 2.18 is a released version and the latest listed.
- Search: default `per_page` is 20, max 150. `pages.next` is absent on the last page.
- Rate limits for private apps: 10,000 calls/min per workspace shared by all private apps (not per
  app), plus 25,000/min across all apps. Enforced in 10 second windows (limit / 6). So this tool
  shares its budget with the other private integrations in the workspace.
- `X-RateLimit-Reset` is "a UNIX timestamp"; the unit is not stated. The client accepts seconds or ms.
- No `Retry-After` header is documented, and some 429 responses carry no rate headers at all. The
  client falls back to exponential backoff in that case.
- `GET /conversations/deleted`: `page`, `per_page` (default 20, max 60), `order` asc or desc.
- Retrieve conversation: `per_page` default is 20 when `page` is sent (max 500), parts oldest first.
  `display_as=plaintext` is supported and affects body and subject.
- `ai_agent.last_answer_type`: `ai_answer`, `custom_answer`, null. `ai_agent.source_type` also lists
  `essentials_plan_setup`, `profile`, `workflow`.
- `author.from_ai_agent` and `is_ai_answer` are not described on the conversation reference pages.
  Phase 2 discovery must confirm how Fin parts look in real responses before the filter relies on them.

## Seen in real responses (Phase 1 live call and Phase 2 discovery, 2026-11-30)

- `GET /me` returns `app.id_code` and `app.region` ("US"). Search results do not include
  `conversation_parts` (confirmed on a real item). Search items do include
  `contacts.contacts[].external_id`.
- **Merchant replies that reopen a closed conversation arrive as `part_type = "open"`** authored by
  `user`, with the message in `body`. The brief's allowlist named `comment` only. The allowlist is
  `comment` and `open` for user, lead and contact authors.
- Fin parts in this workspace are always `author.type = "bot"` with `from_ai_agent = true`.
  `is_ai_answer` is true on only some Fin comments. Fin also authors `close`, `note` and `quick_reply`.
- `ai_agent` is `null` (not an object with null fields) when Fin did not participate.
- `channel` is an object `{initial, current}`, not a string.
- There is no brand object on conversations. The brand is `custom_attributes.Brand`, which is not a
  searchable field (`invalid_field` on search).
- `tag_ids` with `NIN` or `!=` works in search and is used to exclude the GDPR webhook emails.
- `display_as=plaintext` returns bodies with no HTML tags.
- `conversation_rating.rating` can be `null` inside a non-null rating object (requested, not given).
- Tickets are returned by `GET /conversations/{id}` with this token (no 401).
- No part came back with `part_type = "unknown"` in 7,122 parts.

## Part counts and paging (Phase 4 dry run, 2026-11-30)

- `statistics.count_conversation_parts` differs from the number of parts returned by one in either
  direction on live data. It cannot be used to decide whether parts are missing. The fetcher pages
  only when the default response holds 500 parts (the cap) or the statistic is above 501.
- Paging works on 2.18: `page` + `per_page` (default 20, max 500) returns parts oldest first.
  `conversation_parts.pages` is `{type, next, page, per_page, total_pages}` where `next` is a full
  URL string or null, and `conversation_parts.total_count` is the size of that page, not the total.
- Without `page`, the response has no `pages` key at all.
