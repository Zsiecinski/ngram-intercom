# Feed review (2026-11-30)

The "What's moving" feed for Nov 23 to Nov 29 was not useful: most Rising and New rows came from
promotional newsletters in the support inbox, the rest were fragments, near-duplicates or German
filler. This is the diagnosis, with numbers, before anything is changed. Everything here was measured
from counts, signals and phrase strings. No message text was read off the server.

## 1. How much of the inbox is not a merchant writing to us

Detected with the conversation kind detector (`src/ingest/kind.ts`), run locally over the stored
12 months. It is a score, not a keyword:

| Signal (email only) | Points |
|---|---|
| Footer language: unsubscribe, manage preferences, view in browser, no longer wish to receive, "you are receiving this", legal footer | +2 each, max 4 |
| Promotional language: percent off, sitewide, sale ends, shop now, seasonal sale, discount code, free shipping, limited time | +1 each, max 3 |
| 4 or more links in the opening message (10 or more) | +1 (+2) |
| Opening message of 1,500 characters or more (4,000 or more) | +1 (+2) |
| Same opening body from 2 or 3 other contacts (4 or more) | +3 (+5) |
| Nobody replied (no admin, no Fin answer) | +1 |
| A teammate handled it | never bulk |
| 3 or more merchant messages | -2 |
| A later message asks us something | -3 |
| Opening message under 300 characters | -2 |
| The opening asks us something ("how do I", "my store", "can you") | -1 |

Bulk email needs a score of 5 or more plus hard evidence (a footer phrase, two promotional phrases,
or a shared body). Chat is never bulk. A merchant asking how to unsubscribe scores about 0.

Result for the 22,681 conversations with merchant text: **807 bulk email**, 13 system
notifications, 21,861 merchant requests. 801 of the 807 were never answered by anyone, 216 distinct
senders, and only 294 have a known shop.

Last 12 complete weeks:

| Week of | With text | Merchant requests | Bulk email | Notifications | Bulk share |
|---|---|---|---|---|---|
| Sep 7 | 393 | 380 | 13 | 0 | 3% |
| Sep 14 | 381 | 371 | 10 | 0 | 3% |
| Sep 21 | 371 | 361 | 10 | 0 | 3% |
| Sep 28 | 423 | 410 | 12 | 1 | 3% |
| Oct 5 | 392 | 384 | 8 | 0 | 2% |
| Oct 12 | 373 | 360 | 11 | 2 | 3% |
| Oct 19 | 367 | 356 | 11 | 0 | 3% |
| Oct 26 | 301 | 290 | 11 | 0 | 4% |
| Nov 2 | 297 | 290 | 7 | 0 | 2% |
| Nov 9 | 284 | 273 | 10 | 1 | 4% |
| Nov 16 | 310 | 292 | 18 | 0 | 6% |
| **Nov 23** | **300** | **256** | **44** | 0 | **15%** |

So a normal week has about 10 bulk emails (3%), and Black Friday week had 44 (15%). Because the feed
compares a week with its own past, a fourfold jump in newsletters is exactly what it surfaced. In
that week 26 of the 28 conversations still containing "unsubscribe" are classified as bulk; the 2
kept are merchants.

**Auto-replies.** They are dropped message by message at ingest and never reach the index: 6,229
messages during the backfill. An audit of 150 random email conversations found 21 of 248 merchant
messages dropped (8.5%), 20 of them the opening message. A conversation whose only merchant message
was an auto-reply is stored with no text and has never counted in any total. There are 1,126 such
empty email conversations (3 to 15 a week recently), but the stored data cannot say which were
auto-replies and which were admin-only threads, because that flag was not stored. They are `other`
for now.

**What the stored data cannot settle.** 742 emails scored 3 or 4 and were kept. Many carry
promotional signals (156 "percent off", 95 "shop now") but lack a footer, and one reason is that
an earlier pass already removed repeated footer lines from stored text as boilerplate. The detector
now reads the message before that pass, but only for conversations ingested from now on.
Recovering the evidence for the past needs a refetch of the 7,146 email conversations: about 7,200
API calls, roughly 20 minutes at the configured rate. Chat conversations (16,648) need no refetch.

## 2. Did the classifier ever run

No. `ANTHROPIC_API_KEY` is present on the server, but the consent flag was never set and no label is
stored (`phrase_state` has 0 labels). The brief required a confirmation before the first run, I asked
for it at the end of the previous session, and every scoring run since used `--no-classify`. That is
why no label tags appear. The request to use the classifier to name stories is taken as that
confirmation, limited to phrase strings.

## 3. Why Falling is empty

For the week of Nov 23, All tab:

| Step | Phrases left |
|---|---|
| Have stored history in the prior 12 weeks | 9,424 |
| Enough history (20 or more conversations over 6 or more weeks) | 1,598 |
| This week's count is at most half of expected | 671 |
| Pass the smoothed lift rule (`(c + 2) / (expected + 2) <= 0.5`) | 420 |
| Also pass `z <= -3` | 1 |
| Also pass the content rule and the background rule | 0 |

Two design errors. First, the z-score uses a normal approximation, and with about 300 conversations
a week a share cannot fall far enough below its median to reach -3 standard errors: a phrase at 1%
that drops to zero is only at z = -2. Second, the `+2` smoothing in the lift, which protects Rising
from tiny counts, works against Falling: 1.7 expected and 0 seen is a lift of 0.54, just over the
cut. An exact test fixes both: 62 phrases have a count at most half of expected with a Poisson
lower-tail probability under 1%. Falling will use that test.

## 4. Why overlapping phrases were not collapsed

The collapse only handles one case: a shorter phrase that is a contiguous part of a longer one
("friday" inside "black friday"). It removed 21 such rows. It does nothing for different phrases that
come from the same conversations. Clustering the 40 Rising rows by the conversations behind them
(a row joins a cluster when 60% of its conversations are in the cluster leader's) gives **16
clusters**, the largest holding 12 rows from the same 13 conversations. "black friday", "sitewide",
"40 off", "no code", "code needed", "midnight" and "unsubscribe" are one newsletter story, shown as
seven rows.

Fragments ("are receiving", "read the", "to 40") survive because the only stopword rule is "drop a
phrase made entirely of stopwords". A phrase that merely starts or ends with one is kept.
German words ("diese", "bitte", "werden") rank because the stopword and filler lists are English
only and the feed mixes languages.

## 5. Conversations mapped to the Unknown app

1,495 of 21,821 merchant requests (6.9%) have no app. They fall into three patterns:

| Pattern | Conversations | Distinct senders | Notes |
|---|---|---|---|
| Email, Brand "Staytuned", no URL, no Fin workflow, no contact app, no shop | 1,177 | 985 | 982 carry the tag `tickets_inbox`. Nobody replied to almost any of them |
| Chat, Brand "Staytuned", no shop, from one single contact | 301 | 1 | The rest of the internal tester found earlier (its preview-URL conversations are already excluded) |
| Everything else | 17 | | Includes 2 with Brand "Ultimate Upsell & Cross-Sell" |

Of the 1,495, 1,479 are in segment `no_reply` and 16 were handled by a teammate. No field ties the
1,177 emails to an app: they are mail sent to the general inbox by senders with no install.

Brand values that the current rules get wrong or miss:

| Brand value | Conversations | Mapped today | Proposed |
|---|---|---|---|
| Kiwi Product Variants | 67 | `kiwi` (wrong: the rule matches "kiwi") | new app `kiwi_variants` |
| Kiwi Return Saver | 18 | `kiwi` (wrong) | new app `kiwi_returns` |
| Flash Free Gift Upsell | 4 | `flash` | `free_gift` |
| Ultimate Upsell & Cross-Sell | 2 | `unknown` | new app `ultimate_upsell` |

Proposed rules, to confirm:

1. Brand "Kiwi Product Variants" maps to `kiwi_variants`, and "Kiwi Return Saver" to `kiwi_returns`,
   both placed before the general "kiwi" rule.
2. Brand containing "free gift" maps to `free_gift`, placed before the "flash" rule.
3. Brand "Ultimate Upsell" maps to `ultimate_upsell`.
4. A contact with no shop and more than 50 conversations is treated as internal testing and its
   conversations become kind `other`. Today that is one contact with 301 conversations.
5. Email with no shop, no app signal and no reply from anyone becomes kind `other`
   ("unattributed inbound email"). That is about 1,170 conversations. They stay searchable behind
   the toggle. This one changes the weekly totals the most, so it is the one to look at on the
   review page (the "Unclear" group overlaps with it).

## 6. Language mix per app

Share of merchant requests by the conversation language Intercom assigned:

| App | English | Next languages |
|---|---|---|
| Kiwi | 68% | Dutch 14%, Spanish 5%, Portuguese 3%, undetermined 3% |
| Evey | 86% | German 4%, Spanish 3%, Japanese 1%, French 1% |
| PreOrder | 91% | Japanese 2%, Spanish 1%, Italian 1% |
| ADU | 94% | Spanish 2%, Portuguese 1%, German 1% |
| Wholesale | 93% | Dutch 2% |
| Bulk Discounts | 90% | Japanese 2%, French 2% |
| Bundle Builder | 96% | French 3% |
| Flash | 86% | undetermined 8%, Spanish 4% |
| Unknown | 79% | German 7%, French 3%, Spanish 3% |

Evey by week shows why "den" and "eine" ranked: German conversations were 2, 1, 2, 3 in the four
weeks before and 8 in the week of Nov 23, while English fell from 50 to 46. A fourfold jump in one
language lifts every common word of that language. Per-message detection agrees with the
conversation language on 64,596 of 72,038 messages over 40 characters (90%); the rest are mostly
mixed-language threads and short text.

## 7. What changes

1. Conversation kind: only `merchant_request` counts in totals, phrase counts, the feed and outcome
   stats. Other kinds stay searchable behind a toggle.
2. English-only feed by default, with per-language lists and a language selector.
3. Stories: cluster phrases by shared conversations, prefer 2 and 3 word phrases, drop
   stopword-edged fragments, name each story with the classifier.
4. Falling uses an exact test.
5. Rank by impact (shops, size of change, escalation above baseline), not only unusualness.

## 8. After the email refetch and rebuild (same day)

Confirmed by Zach, then done: the 7,146 email conversations were fetched again (7,226 API calls,
0 failures) so the detector could read footers that an earlier cleanup had stripped from stored
text. The numbers in section 1 were measured before that and understate bulk mail.

| Kind | Before refetch | After refetch |
|---|---|---|
| merchant_request | 21,861 | 20,737 |
| bulk_email | 807 | 2,041 |
| auto_reply (every merchant message was an auto-reply) | not separable | 933 |
| notification | 13 | 13 |
| other (no merchant text, or excluded) | 2,093 | 1,050 |

Last 12 complete weeks, after the refetch:

| Week of | Merchant requests | Bulk email | Bulk share |
|---|---|---|---|
| Sep 7 | 361 | 32 | 8% |
| Sep 14 | 354 | 27 | 7% |
| Sep 21 | 345 | 26 | 7% |
| Sep 28 | 404 | 18 | 4% |
| Oct 5 | 373 | 19 | 5% |
| Oct 12 | 349 | 22 | 6% |
| Oct 19 | 344 | 23 | 6% |
| Oct 26 | 279 | 22 | 7% |
| Nov 2 | 272 | 25 | 8% |
| Nov 9 | 236 | 48 | 17% |
| Nov 16 | 270 | 40 | 13% |
| **Nov 23** | **227** | **73** | **24%** |

So bulk mail was about 6% of the inbox in a normal week and a quarter of it in Black Friday week.

The feed for Nov 23 to Nov 29 on the rebuilt, English-only corpus (166 English merchant requests
out of 227 in all languages): Rising went from 40 rows to 9, New from 8 to 0, Falling from 0 to 8.
Every promotional phrase is gone ("unsubscribe", "sitewide", "40 off", "no code", "midnight",
"receive these emails"). On the Evey tab "den" and "eine" no longer rank (hidden as background and
content rule), and no German word ranks on any English tab. Feed and chart agree on all 17 rows
checked. The PII scan is still zero.

What is still weak, and why phases 4 to 6 are needed: the surviving rows are mostly single words
("longer", "gift", "badge", "four", "builder"). A word is not an insight. Grouping messages by
meaning, then describing each group, is the next step.

## 9. Topics (phase 4)

Requests are now grouped by meaning with a local embedding model. 368 topics cover 18,786 of
19,256 merchant requests (97.6%). Topics mix languages after per-language centering, so a German
and an English question about the same thing land together. 57 topics could not be named from
their phrases alone and are marked "Unclear". A handful are filler (asking for a human,
acknowledgements, outreach pitches) and will be kept out of insights. The review page at `/review`
shows 15 topics with 5 redacted snippets each. Parameters and measurements are in DECISIONS.md.
