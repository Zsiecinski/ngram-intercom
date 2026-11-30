# Discovery on real data (Phase 2)

Run date: 2026-11-30. Sample: 300 conversations created in the last 12 months (25 per 30 day window,
5 random 2 day slices per window), each retrieved with `GET /conversations/{id}` on API version 2.18.
Plus 114 distinct contacts and 1 company. 0 fetch failures, 509 API calls.

Everything below is counts, key names, and values shared by at least 3 distinct contacts. No names,
emails, shop domains or message text are included. Admins are shown by ID only.

## 1. The headline finding: 94% of the workspace is automated GDPR email

| Live search count, last 365 days | Conversations |
|---|---|
| All | 391,691 |
| Tagged `gdpr_evey` | 366,921 |
| Not tagged `gdpr_evey` | **24,770** |
| Subject does not contain "GDPR" | 24,743 |

In the sample, 172 of 300 conversations carry the tag `gdpr_evey`. All 172 are emails from one single
contact, with subjects "GDPR customers redaction request received" (164), "GDPR shop redaction request
received" (4) and "GDPR requests summary for {date}" (4). None has an admin reply or a merchant
follow-up, all are closed, and all have `Brand = Staytuned`. They are Shopify webhook notifications,
not merchant messages.

Volume by 30 day window, newest first: 1,604 / 2,848 / 3,092 / 2,663 / 2,171 / 46,936 / 71,160 /
65,842 / 63,712 / 57,934 / 41,838 / 27,960. The GDPR mail mostly stops about five months ago.

**Proposal:** exclude them at enumeration time with the search filter `tag_ids NIN [gdpr tag id]`
(verified to work), and also skip any conversation carrying that tag at ingest. This cuts the backfill
from about 392k retrievals to about 25k.

## 2. Part types and authors

7,122 parts in 300 conversations. Author types: `bot` 5,795, `admin` 777, `user` 550. No `lead`,
`contact` or `team` authors appeared on parts (leads do appear as `source.author.type`).

Parts that carry a body (the only ones that can hold text):

| part_type | author.type | parts |
|---|---|---|
| comment | bot | 1,019 |
| comment | user | 501 |
| comment | admin | 247 |
| close | bot | 61 |
| note | bot | 60 |
| **open** | **user** | **38** |
| channel_and_reply_time_expectation | bot | 33 |
| note | admin | 25 |
| conversation_summary | bot | 21 |
| note_and_unsnooze | bot | 20 |
| merged_primary_conversation | admin | 1 |
| unknown_participant_for_email_conversation_note | bot | 1 |

**Difference from the brief:** when a merchant replies to a closed conversation, the reply arrives as
`part_type = "open"` authored by `user`, with the message in `body`. 38 such parts in the sample, none
a duplicate of a `comment` part (27 of 38 are 20 characters or longer). A `comment`-only allowlist
would silently drop about 7% of merchant messages. Proposed allowlist: `comment` and `open`, both only
when the author type is user, lead or contact and `from_ai_agent` is not true.

All part types seen (count): comment 1,767; operator_workflow_event 1,734;
conversation_attribute_updated_by_admin 845; default_assignment 470; fin_guidance_applied 450;
close 362; ticket_state_updated_by_admin 199; snoozed 160; custom_action_started 114;
custom_action_finished 114; fin_customisation_settings_applied 110; ai_agent_event 92;
conversation_tags_updated 88; note 85; timer_unsnooze 77; user_became_idle 66; open 53;
message_strategy_assignment 51; assignment 42; channel_and_reply_time_expectation 33;
assign_and_reopen 26; conversation_sla_applied_by_rule 24; conversation_summary 21;
note_and_unsnooze 20; language_detection_details 14; participant_added 14; fin_referenced_memory 11;
fin_referenced_personalised_attributes 11; auto_summarize_limit_reached 9; bulk_reassignment 8;
conversation_rating_changed 8; conversation_sla_target_missed 7; conversation_sla_unpaused 6;
participant_removed 4; company_updated 4; quick_reply 4; merged_secondary_conversation 3;
entity_linked 3; unsnoozed 2; rating_request_not_sent 2; conversation_rating_remark_added 2;
and single occurrences of merged_primary_conversation, conversation_sla_removed,
unknown_participant_for_email_conversation_note, message_assignment, releases_assigned,
assignment_not_actioned. No part came back as `unknown`.

Part keys: type, id, part_type, body, created_at, updated_at, notified_at, assigned_to,
admin_assignee_id, team_assignee_id, author, attachments, external_id, redacted, metadata,
email_message_metadata, state, tags, event_details, app_package_code, translations, user_ip, receipts.
`redacted` was `false` on all 7,122 parts.

## 3. How Fin appears

Every part author has the keys `id, type, name, email, from_ai_agent, is_ai_answer`.

| part_type | author.type | from_ai_agent | is_ai_answer | parts |
|---|---|---|---|---|
| comment | bot | true | false | 431 |
| comment | bot | true | true | 354 |
| close | bot | true | false | 95 |
| note | bot | true | false | 15 |
| quick_reply | bot | true | false | 4 |

In this workspace Fin is always `author.type = "bot"` with `from_ai_agent = true`. No `admin` author
with `from_ai_agent = true` was seen, but the filter does not rely on that. `is_ai_answer` is true on
only some Fin comments, so `from_ai_agent` is the reliable flag. `source.author` has no
`from_ai_agent` key at all.

Conversation level Fin fields:

- `ai_agent_participated`: true 110, false 190 (true on 110 of the 128 non-GDPR conversations: 86%).
- `ai_agent` is `null` when Fin did not participate. Keys when present: content_sources,
  last_answer_type, rating, rating_remark, created_at, updated_at, resolution_state, source_type,
  source_title.
- `resolution_state`: assumed_resolution 53, escalated 30, null 19, confirmed_resolution 5,
  procedure_handoff 2, negative_feedback 1.
- `last_answer_type`: ai_answer 78, null 26, custom_answer 6.
- `source_type`: workflow 107, fin_preview 3 (previews also have `custom_attributes."Fin AI Agent:
  Preview" = true`).
- A human admin comment after a Fin part: 39 of 110 Fin conversations.
- `ai_agent.source_title` names the workflow, for example "Kiwi Size Chart chat widget" (42),
  "[Test] Kiwi (Email)" (19), "Evey Events chat widget" (16), "PON chat widget" (7),
  "Evey Events (Email)" (6).

## 4. Source and channel

- `source.author.type`: user 268, lead 23, admin 9.
- `source.type`: email 216 (172 of them GDPR), conversation 82, admin_initiated 2.
- `source.delivered_as`: customer_initiated 291, operator_initiated 6, admin_initiated 2, automated 1.
- `channel` is an object `{initial, current}`: email/email 216, messenger/messenger 81,
  messenger/email 3.
- Non-GDPR mix: conversation by user 75, email by lead 23, email by user 21, started by admin 9.
- `state`: closed 298, open 2. Tickets: 53 of 300 have a `ticket` object. Retrieval worked for all of
  them, so the token has the tickets scope.

`source.url` is present on 74 of 300 (58% of non-GDPR). Patterns:

| Host | Example path templates | Count |
|---|---|---|
| app.kiwisizing.com | /admin/app/dashboard, /settings, /plan, /create-sizing, /sizing/{n} | 46 |
| eveyapp.eveyevents.com | /, /events/{n}/edit, /events/new, /editor, /events/{n}/attendees | 17 |
| app.preordernowapp.com | /settings, /, /home, /products/{n}, /variants/{n}, /plans | 9 |
| app.intercom.com | /hosted_messenger/{workspace}/fin_demo_preview | 2 |

No URL contains the shop identifier (apps are not opened under admin.shopify.com paths here).

## 5. App identification

Candidate fields on the 128 non-GDPR conversations:

| Field | Coverage | Purity check |
|---|---|---|
| `custom_attributes.Brand` | 128/128 | 114 carry an app brand, 14 carry the generic "Staytuned" |
| tags (`kiwi_sizing`, `evey_events`, `preorder_now`, `adg_tab`, `wholesalepricing_now`) | 107/128 | 107/107 agree with Brand |
| `source.url` host | 74/128 | 72/72 agree with Brand (2 are Intercom preview URLs) |
| `ai_agent.source_title` | 107/128 | 107/107 agree with Brand |
| contact `custom_attributes.Application` (needs a contact fetch) | 88/128 | 82/85 agree where both exist |
| `team_assignee_id` | 49/128 | 48/49 agree with Brand |
| `custom_attributes.App` / `Application` on the conversation | 9/128 | agree, but too sparse |

Brand values in the sample: Staytuned 186 (172 GDPR + 14), Kiwi Size Chart & Recommender 73,
Evey Events & Tickets 25, PreOrder Now 11, ADU: Automatic Discounts 3, Wholesale Pricing Now 1,
Flash Announcement Bar 1. Bundle Builder and Bulk Discounts did not appear as a Brand in 300 samples
("Bulk Discounts Now WOD" appears only as a contact Application value).

`custom_attributes.Brand` is not searchable through the API (`invalid_field`), so it can only be
applied at ingest, which is fine.

Proposed ordered rules (`config/apps.json`, first match wins, `unknown` as fallback):

1. `custom_attributes.Brand` matched by regex: kiwi -> `kiwi`; evey -> `evey`; preorder -> `preorder`;
   ADU or automatic discount -> `adu`; wholesale -> `wholesale`; bundle -> `bundle_builder`;
   bulk discount -> `bulk_discounts`; flash announcement -> `flash_bar`.
2. `source.url` host: kiwisizing -> `kiwi`; eveyevents -> `evey`; preordernowapp -> `preorder`.
3. Tag name: kiwi_sizing -> `kiwi`; evey_events or Evey -> `evey`; preorder_now -> `preorder`;
   adg_tab -> `adu`; wholesalepricing_now -> `wholesale`.
4. `ai_agent.source_title` regex: Kiwi, Evey, PON, ADU, WPN.
5. Contact `Application` attribute (same regexes as rule 1).
6. `team_assignee_id`: 7953655 -> `kiwi`; 7906972 -> `evey`; 7953676 -> `preorder`;
   10545774 -> `flash_bar`.
7. Otherwise `unknown`. Expected to be roughly 10% (the conversations whose Brand is "Staytuned" and
   that have no other signal, mostly inbound email from leads).

## 6. Shop identification

| Field | Coverage on 128 non-GDPR conversations | Extra API call |
|---|---|---|
| `contacts.contacts[0].external_id` when it is a `*.myshopify.com` value | 96 (75%) | none (also present in search results) |
| contact `custom_attributes.shopify_domain` | 106 (83%) | `GET /contacts/{id}` |
| conversation `custom_attributes."Shopify Domain (confirmed)"` | 27 (21%) | none |
| Any of the above | 107 (84%) | |

Where both exist, `external_id` equals the contact `shopify_domain` in 96 of 96 cases. The 21
conversations with no shop are mostly leads (16), meaning inbound email from an address that is not
tied to an app install.

Cost of the contact fetch: about one call per distinct contact (113 contacts for 128 conversations),
so roughly 22k extra calls for the 12 month backfill, about 45 minutes at 8 req/s, and a handful per
night after that. The same call also returns plan data (section 7) and the Application fallback for
app rules.

**Proposal:** `shop_id` = contact `shopify_domain`, else `external_id` when it is a myshopify domain,
else the conversation "Shopify Domain (confirmed)" attribute, else null. Conversations with no shop
count as their own pseudo shop (keyed by the hashed contact id) when counting distinct shops, so a
single anonymous sender cannot look like many shops.

## 7. Plan

Plan is available, on the contact only (current value, not the value at conversation time):

- contact `custom_attributes."Shopify Plan"`: 84/128 (66%). Values include Basic, Advanced, Shopify,
  Shopify Plus, Grow, Plus.
- contact `custom_attributes."Latest Subscription"` (the app plan): 71/128 (55%). Values include
  Lite, Standard, Growth, Ultimate Subscription (monthly), Plus Subscription (monthly), Premium
  Subscription (monthly).
- conversation `custom_attributes."Shopify Plan"`: 22/128 (17%).

Other contact attributes present (not stored unless asked): Install Status, Shopify Billing Status,
Shopify Theme, LTV, AMR, last30, Latest Subscription Charge, App ID, Priority, Shopify Review.
The single company record has only `Shopify domain`; companies are effectively unused (113 of 114
contacts have no company).

## 8. CSAT

`conversation_rating` is `null` on 226 of 300. When present it is an object with keys
`rating` (integer 1 to 5, or null when a rating was requested but not given), `remark` (string or
null), `created_at`, `updated_at`, `contact {type, id}`, `teammate {type, id}`.
74 objects, of which 7 have a rating (5, 5, 5, 4, 4, 3, 1) and 2 have a remark. So real CSAT coverage
is low: about 5% of non-GDPR conversations. Fin has its own `ai_agent.rating` (5 of 110).
A tag `ignore_csat` exists (2 uses) and will be honored.

## 9. Custom attributes on conversations

Coverage on 300 (GDPR conversations only carry the system flags):

- Always present: Brand, Auto-translated, Copilot used, Has attachments, Imported via standalone,
  "Fin AI Agent: Image used in reply", "Fin AI Agent: Preview".
- Language 294 (English 87 by distinct contact, then Dutch, Spanish, Simplified Chinese; 11 values).
- Fin settings: AI Answer Length 110, AI Tone of Voice 110, AI Pronoun Formality 110,
  "Fin AI Agent resolution state" 91, "Fin AI Agent escalated reason" 19 (User requested, Workspace
  guidance applied), "Fin awaiting teammate input" 175, SDR Success Counted 195.
- AI classification: "AI Topic and Subtopic" 92 (topics such as Size chart display, Chart appearance,
  Ticketing, External service integration, Billing actions, Events), AI Issue summary 99, AI Title 65,
  Query Type 97 (Informational, Investigative, Actions, Personalized), Sentiment 67, Priority 85,
  CX Score rating 71, Spam Detection 102.
- Shop and plan: "Shopify Domain (confirmed)" 39, "Shopify dashboard URL" 27, "Shopify Plan" 34.
- Tickets: Ticket category 53, `_default_title_` 29, `_default_description_` 11, plus sparse ticket
  form fields (Report Type, Theme Name, Steps to Reproduce, Refund fields; 2 each).

Free text attributes (AI Issue summary, AI Title, CX Score explanation, ticket title and description)
are derived from message content and will not be stored.

## 10. Tags, teams, admins, brand

Tags (17 distinct): gdpr_evey 172, kiwi_sizing 69, evey_events 35, hannah_review_ask 26,
manual_review_requested 17, Hannah Issue 17, Pending-Merchant-Close 15, Evey 12, preorder_now 11,
tickets_inbox 7, unwarranted sla 4, adg_tab 3, hannah_onboarding 2, ignore_csat 2,
wholesalepricing_now 1, influencer_collaboration 1, CXQA 1.

`team_assignee_id` (names from `GET /teams`): 0 / unassigned 239, Kiwi (7953655) 32, Evey (7906972)
19, PON (7953676) 7, Technical Support (Jira) (8159284) 2, Flash Announcement Bar (10545774) 1.

`admin_assignee_id`: 0 / unassigned 180; then twelve admins with 67, 12, 10, 8, 5, 4, 4, 4, 2, 2, 1
and 1 conversations. The admin with 67 is the Fin persona seat. Names resolve through `GET /admins`
and are deliberately not written here.

There is no `brand` object or `brand_id` on the conversation in 2.18 responses. The only brand signal
is `custom_attributes.Brand`. `brand_id` in the schema will hold that string.

## 11. Size, language, boilerplate

- Parts per conversation: 0 to 10: 171; 11 to 50: 85; 51 to 200: 41; 201 to 500: 3; over 500: 0.
  Largest: 262. No conversation looked truncated. Paging parts will be rare but stays implemented.
- Merchant messages per non-GDPR conversation: 1 to 2 in most, 3 to 5 in 26, 6 or more in 35.
- Language: Intercom's own `custom_attributes.Language` covers 294/300 and is more reliable than
  local detection on short messages (a local detector labelled 10 short English messages as Latin).
  Non-GDPR mix by that attribute: English 101, Dutch 7, Spanish 4, Simplified Chinese 3, and one each
  of Italian, Portuguese, Brazilian Portuguese, Polish, German, Turkish, Japanese; 6 unset.
  Proposal: use the Intercom attribute, fall back to local detection only for messages over 40
  characters, else `und`.
- `display_as=plaintext` works on 2.18: 0 of 126 bodies contained HTML tags, against 195 of 195
  without it. The ingest will request plaintext and still run the HTML converter as a safety net.

Boilerplate and greetings found in merchant text (masked, lower-cased, shared by 3 or more contacts):

- Quick reply button echoes as whole messages: "proceed" (7), "yes" (4), "no" (3), "si" (3), "hi" (3).
- Greetings: "hi [agent name]," (4). Sign-offs: "kind regards," (4), "best regards," (3),
  "thank you!" (3), and a bare "[NAME]" line as a signature (9).
- Quoted email footers from our own outbound mail: "no longer want to receive these emails?
  unsubscribe ." (4), "view more great apps" (3), "kiwi size chart & recommender" (3).
- A line that is only "[EMAIL]" (4) or only "{shop}.myshopify.com" (3).
- Quoted replies ("On ... wrote:" or lines starting with ">"): 3 messages, all email.
- Auto-responders: 2 messages, both email. Masked shape: "Dear [agent] from [app], Thank you for
  reaching out to us. We understand that you are c..." and "[greeting] [app], Thank you for reaching
  out to us! We have received your message, and our team will get back to y...".

With a corpus of about 25k conversations the default `BOILERPLATE_MIN_CONVS = 25` looks reasonable.

## 12. What this changes in the plan

1. Exclude `gdpr_evey` conversations (section 1). Backfill size drops to about 25k conversations.
2. Merchant text allowlist gains `open` parts by user authors (section 2).
3. App comes from `custom_attributes.Brand` first, with fallbacks (section 5).
4. Shop and plan come from one cached contact fetch per contact (sections 6 and 7).
5. Language comes from Intercom's `Language` attribute first (section 11).
6. `brand_id` stores the Brand string; there is no brand object in the API response.
