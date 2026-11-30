# Backtest: the last 8 complete weeks

Generated on 2026-11-30 with `node dist/cli.js backtest --weeks=8` on the live data. Each week
lists the five highest ranked insights that at least 3 shops stand behind. No merchant text is in
this file: titles come from topic and theme names, numbers from counts.

To judge it: open `docs/backtest-eval.csv`, put `y` or `n` in the last column for each row
(is this a real thing you would want to know about?), then run `node scripts/precision.mjs`.
The target is at least 3 real insights a week in 6 of the 8 weeks.

## What to keep in mind when reading

- **The topics have seen the future.** Topics and themes were fitted once, on all 12 months. A
  live week only knows the past. Counts per week are honest, but a topic that only formed in
  November already has a tidy name in the October rows. The "New" detector is unaffected: it uses
  the first week a topic was seen.
- **The help article check uses today's articles** for every week, not the articles that existed
  then.
- **"Fin hands off" and "Repeat contact" look at 4 weeks**, so the same theme can appear several
  weeks running. On the home page those move to the "Continuing" section after their first week.
- **Volume is low**: about 180 to 330 merchant requests a week across all apps. Most weekly
  changes are a handful of requests. Anything under 10 is labelled "Small numbers".

## Week of 2026-10-05

327 merchant requests. 9 insights shown, 7 of them with 5 or more shops. Top 5:

1. **Rising: Enabling Kiwi app block and embed in theme** (Kiwi Size Chart & Recommender, 20 shops, high confidence, continuing)
   22 requests from 20 shops this week. The 8 weeks before point to about 13.
   Help articles cover this: 38 of 67 of these requests are close to a help article, most often "How do I enable the Kiwi size chart on my theme?".
   Suggested: Check that the help article and Fin actually answer this: an article exists, but the requests keep coming.

2. **Fin hands off: Size chart image and link not showing** (Kiwi Size Chart & Recommender, 29 shops, high confidence, continuing)
   Fin handed 31 of 32 of these to a person over the last 4 weeks (97%). Across Kiwi Size Chart & Recommender it is 54%.
   Possible knowledge gap: only 1 of 32 requests is close to any of the 250 Kiwi Size Chart & Recommender help articles.
   Suggested: Write a help article for this.

3. **Rising: Missing unit type for automatic unit conversions** (Kiwi Size Chart & Recommender, 4 shops, low confidence)
   4 requests from 4 shops this week. The 8 weeks before point to about 0.4. Small numbers.
   Help articles cover this: 4 of 6 of these requests are close to a help article, most often "Understanding Unit Conversion Display Options".
   Suggested: Watch next week before acting.

4. **Fin hands off: Exporting size charts to CSV or Excel** (Kiwi Size Chart & Recommender, 27 shops, high confidence)
   Fin handed 22 of 28 of these to a person over the last 4 weeks (79%). Across Kiwi Size Chart & Recommender it is 54%.
   Help articles cover this: 22 of 28 of these requests are close to a help article, most often "Can I Export My Size Charts From Kiwi?".
   Suggested: Check that the help article and Fin actually answer this: an article exists, but the requests keep coming.

5. **Repeat contact: Pre-order button not showing on product pages** (PreOrder Now, 30 shops, high confidence)
   9 of 38 requests over the last 4 weeks came from a merchant who had written about the same thing within 14 days (24%). Across PreOrder Now it is 6%.
   Help articles cover this only partly: 13 of 38 of these requests are close to a help article, most often "Enable Preorder with Product Tags".
   Suggested: Review the first replies: merchants are coming back about the same thing.

## Week of 2026-10-12

299 merchant requests. 9 insights shown, 8 of them with 5 or more shops. Top 5:

1. **Rising: Evey tickets with Shopify orders and products** (Evey Events & Tickets, 13 shops, high confidence)
   15 requests from 13 shops this week. The 8 weeks before point to about 6.7.
   Help articles cover this: 24 of 38 of these requests are close to a help article, most often "How to Connect Shopify Products to Evey Events".
   Suggested: Raise it with engineering as a possible bug.

2. **Fin hands off: Size chart image and link not showing** (Kiwi Size Chart & Recommender, 25 shops, high confidence, continuing)
   Fin handed 28 of 28 of these to a person over the last 4 weeks (100%). Across Kiwi Size Chart & Recommender it is 53%.
   Possible knowledge gap: only 1 of 28 requests is close to any of the 250 Kiwi Size Chart & Recommender help articles.
   Suggested: Write a help article for this.

3. **Rising: Changing size chart popup link position** (Kiwi Size Chart & Recommender, 4 shops, low confidence)
   4 requests from 4 shops this week. The 8 weeks before point to about 0.8. Small numbers.
   Help articles cover this only partly: 4 of 9 of these requests are close to a help article, most often "How to Change the Pop-Up Header Text for Specific Size Charts?".
   Suggested: Watch next week before acting.

4. **Repeat contact: Pre-order button not showing on product pages** (PreOrder Now, 29 shops, high confidence, continuing)
   10 of 38 requests over the last 4 weeks came from a merchant who had written about the same thing within 14 days (26%). Across PreOrder Now it is 7%.
   Help articles cover this only partly: 14 of 38 of these requests are close to a help article, most often "Enable Preorder with Product Tags".
   Suggested: Review the first replies: merchants are coming back about the same thing.

5. **Fin hands off: Exporting size charts to CSV or Excel** (Kiwi Size Chart & Recommender, 29 shops, high confidence, continuing)
   Fin handed 23 of 30 of these to a person over the last 4 weeks (77%). Across Kiwi Size Chart & Recommender it is 53%.
   Help articles cover this: 22 of 30 of these requests are close to a help article, most often "Can I Export My Size Charts From Kiwi?".
   Suggested: Check that the help article and Fin actually answer this: an article exists, but the requests keep coming.

## Week of 2026-10-19

293 merchant requests. 14 insights shown, 13 of them with 5 or more shops. Top 5:

1. **Rising: PHP vulnerability and implementation inquiry** (PreOrder Now, 6 shops, medium confidence)
   6 requests from 6 shops this week. The 8 weeks before point to about 0.2. Small numbers.
   Help articles cover this: 4 of 7 of these requests are close to a help article, most often "Will the upgrade impact any existing third-party plugins or extensions used with the app?". The PreOrder Now help center has no Japanese articles (6 of 6 of these requests are in Japanese).
   Suggested: Check that the help article and Fin actually answer this: an article exists, but the requests keep coming.

2. **Language: Japanese-language requests in PreOrder Now** (PreOrder Now, 6 shops, medium confidence)
   6 of 17 requests this week were in Japanese (35%). Over the 8 weeks before it was 7%. Small numbers.
   Help articles cover this only partly: 3 of 9 of these requests are close to a help article, most often "Will the upgrade impact any existing third-party plugins or extensions used with the app?". The PreOrder Now help center has no Japanese articles (6 of 6 of these requests are in Japanese).
   Suggested: Add this to the help center in the language merchants are writing in.

3. **Falling: Size chart placement with Swatch King swatches** (Kiwi Size Chart & Recommender, 10 shops, low confidence)
   3 requests this week, where the 8 weeks before point to about 9.6. Small numbers.
   Help articles cover this: 23 of 31 of these requests are close to a help article, most often "How to Move the Size Chart Inside Swatch King".
   Suggested: No action needed.

4. **Fin hands off: Refund requests for app subscription charges** (Kiwi Size Chart & Recommender, 25 shops, high confidence)
   Fin handed 22 of 28 of these to a person over the last 4 weeks (79%). Across Kiwi Size Chart & Recommender it is 53%.
   Help articles cover this: 23 of 29 of these requests are close to a help article, most often "What Are Shopify App Credits?".
   Suggested: Check that the help article and Fin actually answer this: an article exists, but the requests keep coming.

5. **Fin hands off: Size chart images and button placement** (Kiwi Size Chart & Recommender, 34 shops, high confidence, continuing)
   Fin handed 25 of 34 of these to a person over the last 4 weeks (74%). Across Kiwi Size Chart & Recommender it is 53%.
   Possible knowledge gap: only 1 of 34 requests is close to any of the 250 Kiwi Size Chart & Recommender help articles.
   Suggested: Write a help article for this.

## Week of 2026-10-26

246 merchant requests. 11 insights shown, 10 of them with 5 or more shops. Top 5:

1. **Volume: Kiwi Size Chart & Recommender: fewer requests than usual** (Kiwi Size Chart & Recommender, 121 shops, high confidence)
   147 merchant requests from 121 shops this week, 25% below the 8-week average of 197.
   Suggested: No action needed.

2. **Fin hands off: Size chart images and button placement** (Kiwi Size Chart & Recommender, 36 shops, high confidence, continuing)
   Fin handed 29 of 36 of these to a person over the last 4 weeks (81%). Across Kiwi Size Chart & Recommender it is 52%.
   Possible knowledge gap: only 3 of 36 requests are close to any of the 250 Kiwi Size Chart & Recommender help articles.
   Suggested: Write a help article for this.

3. **Fin hands off: Refund requests for app subscription charges** (Kiwi Size Chart & Recommender, 24 shops, high confidence, continuing)
   Fin handed 22 of 28 of these to a person over the last 4 weeks (79%). Across Kiwi Size Chart & Recommender it is 52%.
   Help articles cover this: 24 of 29 of these requests are close to a help article, most often "What Are Shopify App Credits?".
   Suggested: Check that the help article and Fin actually answer this: an article exists, but the requests keep coming.

4. **Fin hands off: Size chart image and link not showing** (Kiwi Size Chart & Recommender, 13 shops, high confidence, continuing)
   Fin handed 14 of 14 of these to a person over the last 4 weeks (100%). Across Kiwi Size Chart & Recommender it is 52%.
   Possible knowledge gap: none of the 14 requests is close to any of the 250 Kiwi Size Chart & Recommender help articles.
   Suggested: Write a help article for this.

5. **Fin hands off: Size chart placement with Swatch King swatches** (Kiwi Size Chart & Recommender, 30 shops, high confidence, continuing)
   Fin handed 23 of 32 of these to a person over the last 4 weeks (72%). Across Kiwi Size Chart & Recommender it is 52%.
   Help articles cover this: 24 of 32 of these requests are close to a help article, most often "How can I customize the Kiwi Size Chart placement and alignment using the Swatch King app?".
   Suggested: Check that the help article and Fin actually answer this: an article exists, but the requests keep coming.

## Week of 2026-11-02

243 merchant requests. 17 insights shown, 15 of them with 5 or more shops. Top 5:

1. **Rising: Setting up the size recommender** (Kiwi Size Chart & Recommender, 9 shops, high confidence, continuing)
   11 requests from 9 shops this week. The 8 weeks before point to about 4.6.
   Help articles cover this: 18 of 32 of these requests are close to a help article, most often "Which Type of Size Recommender Should I Use?".
   Suggested: Check that the help article and Fin actually answer this: an article exists, but the requests keep coming.

2. **Rising: Exporting size charts to CSV or Excel** (Kiwi Size Chart & Recommender, 11 shops, high confidence, continuing)
   11 requests from 11 shops this week. The 8 weeks before point to about 5.2.
   Help articles cover this: 19 of 31 of these requests are close to a help article, most often "Can I Export My Size Charts From Kiwi?".
   Suggested: Check that the help article and Fin actually answer this: an article exists, but the requests keep coming.

3. **Rising: Booking calendar stuck loading between months** (Evey Events & Tickets, 6 shops, medium confidence)
   9 requests from 6 shops this week. The 8 weeks before point to about 2.2. Small numbers.
   Possible knowledge gap: only 2 of 15 requests are close to any of the 315 Evey Events & Tickets help articles.
   Suggested: Write a help article for this.

4. **Rising: Cancelling subscriptions and upgrading plans** (Kiwi Size Chart & Recommender, 9 shops, medium confidence)
   9 requests from 9 shops this week. The 8 weeks before point to about 3.5. Small numbers.
   Help articles cover this: 11 of 22 of these requests are close to a help article, most often "How to uninstall Kiwi". The Kiwi Size Chart & Recommender help center has no Dutch articles (4 of 9 of these requests are in Dutch).
   Suggested: Check for a billing or plan change behind this.

5. **Fin hands off: Enabling Kiwi app block and embed in theme** (Kiwi Size Chart & Recommender, 47 shops, high confidence)
   Fin handed 40 of 54 of these to a person over the last 4 weeks (74%). Across Kiwi Size Chart & Recommender it is 53%.
   Help articles cover this: 36 of 54 of these requests are close to a help article, most often "“Liquid Doesn’t Support Blocks or Sections” Error in Shopify".
   Suggested: Check that the help article and Fin actually answer this: an article exists, but the requests keep coming.

## Week of 2026-11-09

205 merchant requests. 12 insights shown, 11 of them with 5 or more shops. Top 5:

1. **Volume: Kiwi Size Chart & Recommender: fewer requests than usual** (Kiwi Size Chart & Recommender, 96 shops, high confidence)
   105 merchant requests from 96 shops this week, 44% below the 8-week average of 187.
   Suggested: No action needed.

2. **Rising: Using custom SMTP provider for ticket emails** (Evey Events & Tickets, 8 shops, medium confidence)
   9 requests from 8 shops this week. The 8 weeks before point to about 3.8. Small numbers.
   Help articles cover this: 14 of 20 of these requests are close to a help article, most often "How do I configure and troubleshoot SMTP settings for sending ticket emails in Evey?".
   Suggested: Check that the help article and Fin actually answer this: an article exists, but the requests keep coming.

3. **Fin hands off: Enabling Kiwi app block and embed in theme** (Kiwi Size Chart & Recommender, 42 shops, high confidence, continuing)
   Fin handed 35 of 47 of these to a person over the last 4 weeks (74%). Across Kiwi Size Chart & Recommender it is 52%.
   Help articles cover this: 33 of 47 of these requests are close to a help article, most often "“Liquid Doesn’t Support Blocks or Sections” Error in Shopify".
   Suggested: Check that the help article and Fin actually answer this: an article exists, but the requests keep coming.

4. **Fin hands off: Event calendar time zone and errors** (Evey Events & Tickets, 11 shops, high confidence, continuing)
   Fin handed 10 of 14 of these to a person over the last 4 weeks (71%). Across Evey Events & Tickets it is 34%.
   Possible knowledge gap: only 2 of 15 requests are close to any of the 315 Evey Events & Tickets help articles.
   Suggested: Write a help article for this.

5. **Fin hands off: Size chart placement with Swatch King swatches** (Kiwi Size Chart & Recommender, 21 shops, high confidence, continuing)
   Fin handed 17 of 23 of these to a person over the last 4 weeks (74%). Across Kiwi Size Chart & Recommender it is 52%.
   Help articles cover this: 13 of 23 of these requests are close to a help article, most often "How to position the Kiwi size chart when using Swatch King".
   Suggested: Check that the help article and Fin actually answer this: an article exists, but the requests keep coming.

## Week of 2026-11-16

229 merchant requests. 7 insights shown, 7 of them with 5 or more shops. Top 5:

1. **Rising: Subscription cancellation, refunds and usage fees** (Kiwi Size Chart & Recommender, 11 shops, high confidence)
   11 requests from 11 shops this week. The 8 weeks before point to about 4.7.
   Help articles cover this: 20 of 25 of these requests are close to a help article, most often "What Are Shopify App Credits?".
   Suggested: Check that the help article and Fin actually answer this: an article exists, but the requests keep coming.

2. **Rising: Purchased tickets and event pages displaying wrongly** (Evey Events & Tickets, 6 shops, medium confidence)
   6 requests from 6 shops this week. The 8 weeks before point to about 1.3. Small numbers.
   Help articles cover this: 5 of 9 of these requests are close to a help article, most often "Ticket Showing as “This Event Page Is No Longer Available”".
   Suggested: Raise it with engineering as a possible bug.

3. **Rising: App script slowing product page load** (Kiwi Size Chart & Recommender, 5 shops, medium confidence)
   5 requests from 5 shops this week. The 8 weeks before point to about 0.6. Small numbers.
   Help articles cover this: 3 of 5 of these requests are close to a help article, most often "How do I enable the Kiwi size chart on my theme?".
   Suggested: Raise it with engineering as a possible bug.

4. **Fin hands off: Exporting size charts to CSV or Excel** (Kiwi Size Chart & Recommender, 33 shops, high confidence)
   Fin handed 23 of 33 of these to a person over the last 4 weeks (70%). Across Kiwi Size Chart & Recommender it is 52%.
   Help articles cover this: 23 of 34 of these requests are close to a help article, most often "Can I Export My Size Charts From Kiwi?".
   Suggested: Check that the help article and Fin actually answer this: an article exists, but the requests keep coming.

5. **Fin hands off: Size chart image and link not showing** (Kiwi Size Chart & Recommender, 10 shops, high confidence, continuing)
   Fin handed 11 of 11 of these to a person over the last 4 weeks (100%). Across Kiwi Size Chart & Recommender it is 52%.
   Possible knowledge gap: only 2 of 11 requests are close to any of the 250 Kiwi Size Chart & Recommender help articles.
   Suggested: Write a help article for this.

## Week of 2026-11-23

180 merchant requests. 10 insights shown, 9 of them with 5 or more shops. Top 5:

1. **Volume: Kiwi Size Chart & Recommender: fewer requests than usual** (Kiwi Size Chart & Recommender, 71 shops, high confidence)
   83 merchant requests from 71 shops this week, 50% below the 8-week average of 167.
   Suggested: No action needed.

2. **Rising: Creating, sending and refunding event tickets** (Evey Events & Tickets, 14 shops, high confidence)
   16 requests from 14 shops this week. The 8 weeks before point to about 8.
   Help articles cover this only partly: 18 of 37 of these requests are close to a help article, most often "How do we allow customers to transfer their tickets?".
   Suggested: Check that the help article and Fin actually answer this: an article exists, but the requests keep coming.

3. **Fin hands off: Size chart not showing on product pages** (Kiwi Size Chart & Recommender, 48 shops, high confidence)
   Fin handed 33 of 48 of these to a person over the last 4 weeks (69%). Across Kiwi Size Chart & Recommender it is 52%.
   Help articles cover this only partly: 14 of 48 of these requests are close to a help article, most often "My size chart is not showing where I expect. What should I check?".
   Suggested: Check that the help article and Fin actually answer this: an article exists, but the requests keep coming.

4. **Language: German-language requests in Evey Events & Tickets** (Evey Events & Tickets, 4 shops, low confidence)
   8 of 53 requests this week were in German (15%). Over the 8 weeks before it was 3%. Small numbers.
   Help articles cover this only partly: 4 of 14 of these requests are close to a help article, most often "How to Translate Custom Attendee Fields in Evey". The Evey Events & Tickets help center has no German articles (8 of 8 of these requests are in German).
   Suggested: Add this to the help center in the language merchants are writing in.

5. **Fin hands off: Exporting size charts to CSV or Excel** (Kiwi Size Chart & Recommender, 29 shops, high confidence, continuing)
   Fin handed 22 of 28 of these to a person over the last 4 weeks (79%). Across Kiwi Size Chart & Recommender it is 52%.
   Help articles cover this: 20 of 29 of these requests are close to a help article, most often "Can I Export My Size Charts From Kiwi?".
   Suggested: Check that the help article and Fin actually answer this: an article exists, but the requests keep coming.


