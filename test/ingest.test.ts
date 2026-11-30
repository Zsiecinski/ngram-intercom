import { describe, expect, it } from 'vitest';
import { openDb, restoreMarkers } from '../src/db/schema.js';
import { loadBoilerplate, rebuildBoilerplate, rebuildNgramWeekly, rebuildWeeklyTotals } from '../src/ingest/aggregate.js';
import { AppMatcher } from '../src/ingest/apps.js';
import { bodyToText, isAutoReply, lineHash, removeBoilerplate, stripFormMetadata, stripQuotedReplies, stripSignature } from '../src/ingest/clean.js';
import { htmlToText } from '../src/ingest/html.js';
import { deriveSegment, extractMerchantMessages } from '../src/ingest/merchant.js';
import { conversationGrams, hasContentToken, stripGreetingsAndSignoffs, tokenize } from '../src/ingest/ngrams.js';
import { cxReasonsOf, processConversation, purgeConversation, upsertConversation, weekOf } from '../src/ingest/pipeline.js';
import { buildNamePatterns, hasUnredactedPii, hashContactId, redact } from '../src/ingest/redact.js';
import { T0, admin, appsConfig, bot, conv, ctx, fin, finAsAdmin, lead, lists, matcher, part, user } from './fixtures.js';

// Assembled at runtime so secret scanners do not mistake the fixture for a real credential.
const FAKE_KEY = ['shp', 'at_', '1a2b3c4d5e6f7a8b', '9c0d1e2f3a4b5c6d'].join('');

describe('merchant text allowlist', () => {
  it('keeps user, lead and contact comments and drops admin, bot, Fin, notes and system parts', () => {
    const c = conv({
      sourceBody: 'source from merchant',
      parts: [
        part('comment', user(), 'merchant comment', T0 + 10),
        part('comment', lead(), 'lead comment', T0 + 20),
        part('comment', { ...user(), type: 'contact' }, 'contact comment', T0 + 30),
        part('comment', admin(), 'ADMIN reply', T0 + 40),
        part('comment', bot(), 'BOT workflow message', T0 + 50),
        part('comment', fin(true), 'FIN answer', T0 + 60),
        part('comment', fin(false), 'FIN clarifying question', T0 + 70),
        part('comment', finAsAdmin(), 'FIN shown as admin', T0 + 80),
        part('note', admin(), 'INTERNAL note', T0 + 90),
        part('note', bot(), 'BOT note', T0 + 91),
        part('assignment', admin(), 'ASSIGNMENT text', T0 + 92),
        part('close', fin(false), 'FIN closing message', T0 + 93),
        part('conversation_summary', bot(), 'SUMMARY text', T0 + 94),
        part('quick_reply', fin(false), 'QUICK reply options', T0 + 95),
        part('comment', { ...admin(), type: 'team' }, 'TEAM text', T0 + 96),
        part('note', user(), 'USER authored note is not allowlisted', T0 + 97),
      ],
    });
    const texts = extractMerchantMessages(c).messages.map((m) => m.body);
    expect(texts).toEqual(['source from merchant', 'merchant comment', 'lead comment', 'contact comment']);
  });

  it('never trusts author.type alone: a user-typed author flagged as AI is dropped', () => {
    const c = conv({ parts: [part('comment', { ...user(), from_ai_agent: true }, 'AI text'), part('comment', { ...user(), is_ai_answer: true }, 'AI text 2')] });
    expect(extractMerchantMessages(c).messages).toHaveLength(1); // only the source
  });

  it('includes merchant replies that reopen a conversation (part_type open)', () => {
    const c = conv({ parts: [part('open', user(), 'it broke again after the update', T0 + 5), part('open', bot(), 'BOT reopen'), part('open', admin(), null)] });
    expect(extractMerchantMessages(c).messages.map((m) => m.body)).toContain('it broke again after the update');
    expect(extractMerchantMessages(c).messages).toHaveLength(2);
  });

  it('skips admin-authored sources, unknown part types and redacted parts', () => {
    const c = conv({
      sourceAuthor: admin(),
      sourceBody: 'OUTBOUND campaign text',
      parts: [part('unknown', user(), 'mystery'), part('comment', user(), 'hidden', T0, { redacted: true }), part('comment', user(), 'visible')],
    });
    const r = extractMerchantMessages(c);
    expect(r.messages.map((m) => m.body)).toEqual(['visible']);
    expect(r.unknownPartTypes).toEqual(['unknown']);
    expect(r.redactedParts).toBe(1);
  });
});

describe('segment derivation', () => {
  const ai = (resolution_state: string | null, source_type = 'workflow') => ({ resolution_state, source_type, last_answer_type: 'ai_answer' });
  it('fin_resolved for assumed and confirmed resolution', () => {
    expect(deriveSegment(conv({ aiParticipated: true, aiAgent: ai('assumed_resolution'), parts: [part('comment', fin(), 'a')] }))).toBe('fin_resolved');
    expect(deriveSegment(conv({ aiParticipated: true, aiAgent: ai('confirmed_resolution'), parts: [part('comment', fin(), 'a')] }))).toBe('fin_resolved');
  });
  it('fin_escalated for escalated, negative feedback, handoff, or a human reply after Fin', () => {
    for (const s of ['escalated', 'negative_feedback', 'procedure_handoff']) {
      expect(deriveSegment(conv({ aiParticipated: true, aiAgent: ai(s), parts: [part('comment', fin(), 'a')] }))).toBe('fin_escalated');
    }
    const humanAfter = conv({ aiParticipated: true, aiAgent: ai('assumed_resolution'), parts: [part('comment', fin(), 'a', T0 + 10), part('comment', admin(), 'human', T0 + 20)] });
    expect(deriveSegment(humanAfter)).toBe('fin_escalated');
    const finAsAdminOnly = conv({ aiParticipated: true, aiAgent: ai('assumed_resolution'), parts: [part('comment', fin(), 'a', T0 + 10), part('comment', finAsAdmin(), 'still Fin', T0 + 20)] });
    expect(deriveSegment(finAsAdminOnly)).toBe('fin_resolved');
  });
  it('fin_unresolved when Fin took part but left no outcome and no human replied', () => {
    expect(deriveSegment(conv({ aiParticipated: true, aiAgent: ai(null), parts: [part('comment', fin(false), 'q')] }))).toBe('fin_unresolved');
  });
  it('ignores Fin previews', () => {
    expect(deriveSegment(conv({ aiParticipated: true, aiAgent: ai('assumed_resolution', 'fin_preview') }))).toBe('no_reply');
    expect(deriveSegment(conv({ aiParticipated: true, aiAgent: ai(null, 'workflow_preview'), parts: [part('comment', admin(), 'hi')] }))).toBe('human_only');
  });
  it('human_only and no_reply without Fin', () => {
    expect(deriveSegment(conv({ parts: [part('comment', admin(), 'hello')] }))).toBe('human_only');
    expect(deriveSegment(conv({ parts: [part('note', admin(), 'note only'), part('comment', bot(), 'bot')] }))).toBe('no_reply');
  });
});

describe('cleaning', () => {
  it('converts HTML to text and leaves plaintext alone', () => {
    expect(htmlToText('<p>Hello&nbsp;there</p><p>Line <b>two</b> &amp; more<br>three</p>')).toBe('Hello there\n\nLine two & more\nthree');
    expect(bodyToText('price < 5 and > 3\nsecond line')).toBe('price < 5 and > 3\nsecond line');
    expect(bodyToText('<p>tagged</p>')).toBe('tagged');
  });

  it('strips quoted email replies in several styles', () => {
    expect(stripQuotedReplies('Still broken.\n\nOn Mon, Nov 2, 2026 at 9:14 AM Support <x> wrote:\n> old text\n> more')).toBe('Still broken.');
    expect(stripQuotedReplies('Thanks\n-----Original Message-----\nFrom: someone\nold')).toBe('Thanks');
    expect(stripQuotedReplies('Yes please\n\nFrom: Support\nSent: Monday\nTo: me\nSubject: Re: chart\n\nold body')).toBe('Yes please');
    expect(stripQuotedReplies('Le lun. 2 nov. 2026 a 09:14, Support a écrit :\nancien')).toBe('');
    expect(stripQuotedReplies('reply line\n> quoted line\nanother reply')).toBe('reply line\nanother reply');
    expect(stripQuotedReplies('From: my supplier I get the sizes\nand they are wrong')).toBe('From: my supplier I get the sizes\nand they are wrong');
    expect(stripQuotedReplies('On my store the chart wrote nothing useful')).toBe('On my store the chart wrote nothing useful');
  });

  it('strips a mail header block that has no From line, and contact-form footers', () => {
    expect(stripQuotedReplies('Please check again.\n\nSent: Monday, February 3, 2026 10:12 AM\nTo: Support\nSubject: Re: event tickets\n\nold text')).toBe('Please check again.');
    expect(stripQuotedReplies('Reply here\n*From:* Support Team\n*Sent:* 3 March 2026\n*To:* me\nolder')).toBe('Reply here');
    expect(stripQuotedReplies('Date: the 5th works for me\nplease confirm')).toBe('Date: the 5th works for me\nplease confirm');
    const form = 'My tickets do not show the seat number.\n\nDate: April 3, 2026\nTime: 4:15 pm\nPage URL: [URL:example.com]\nUser Agent: Mozilla 5.0\nRemote IP: [URL:ip-address]';
    expect(stripFormMetadata(form)).toBe('My tickets do not show the seat number.');
    expect(stripFormMetadata('Date: May 4 is when the event starts\nCan I change it?')).toBe('Date: May 4 is when the event starts\nCan I change it?');
  });

  it('drops content-free button echoes but keeps common short messages that name a subject', () => {
    const db = openDb(':memory:');
    const add = (id: string, parts: string[]) => upsertConversation(db, processConversation(conv({ id, contactId: `e${id}`, sourceBody: parts[0]!, parts: parts.slice(1).map((p, i) => part('comment', user(), p, T0 + 10 + i)) }), null, ctx()));
    for (let i = 0; i < 32; i++) add(`a${i}`, [`my popup looks wrong case ${String.fromCharCode(97 + (i % 26))}${String.fromCharCode(97 + ((i * 3) % 26))}`, 'Proceed', 'This was helpful']);
    for (let i = 0; i < 32; i++) add(`b${i}`, ['Chart not showing', `details ${String.fromCharCode(97 + (i % 26))}${String.fromCharCode(97 + ((i * 5) % 26))}`]);
    const result = rebuildBoilerplate(db, 25, T0, 5, lists);
    expect(result.messagesChanged).toBe(64);
    expect(db.prepare("SELECT COUNT(*) n FROM messages WHERE text IN ('Proceed', 'This was helpful')").get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT COUNT(*) n FROM messages WHERE text = 'Chart not showing'").get()).toEqual({ n: 32 });
    expect(db.prepare("SELECT COUNT(*) n FROM messages_fts WHERE messages_fts MATCH 'proceed'").get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT merchant_msg_count n FROM conversations WHERE id = 'a0'").get()).toEqual({ n: 1 });
    // new conversations are cleaned at ingest with the stored set
    const p = processConversation(conv({ sourceBody: 'the chart is cut off on mobile', parts: [part('comment', user(), 'proceed')] }), null, ctx({ boilerplate: loadBoilerplate(db) }));
    expect(p.messages.map((x) => x.text)).toEqual(['the chart is cut off on mobile']);
  });

  it('strips signatures but keeps the sign-off line', () => {
    expect(stripSignature('The widget is gone.\n\nKind regards,\nDana Whitfield\nDemo Store Ltd\n+1 555 010 9999')).toBe('The widget is gone.\n\nKind regards,');
    expect(stripSignature('Please fix.\n-- \nDana\nCEO')).toBe('Please fix.');
    expect(stripSignature('Works now\nSent from my iPhone')).toBe('Works now');
    expect(stripSignature('Thanks for the help, the second chart is still wrong on mobile and I need it today')).toContain('second chart');
  });

  it('detects auto-responders by subject and by body', () => {
    expect(isAutoReply('whatever', 'Automatic reply: Your request')).toBe(true);
    expect(isAutoReply('I am currently out of the office until Monday.')).toBe(true);
    expect(isAutoReply('Thank you for contacting us. We will get back to you within 24 hours.')).toBe(true);
    expect(isAutoReply('This is an automated message, please do not reply to this email.')).toBe(true);
    expect(isAutoReply('The auto sizing feature gives the wrong recommendation')).toBe(false);
    expect(isAutoReply('My size chart is not showing up, can you reply today?')).toBe(false);
  });

  it('drops auto-replies only on email conversations', () => {
    const body = 'Thank you for contacting us. We will respond within 2 business days.';
    const email = processConversation(conv({ sourceType: 'email', sourceBody: body, parts: [part('comment', user(), 'actual question about preorder badge')] }), null, ctx());
    expect(email.messages.map((m) => m.text)).toEqual(['actual question about preorder badge']);
    expect(email.dropped.autoReplies).toBe(1);
    const chat = processConversation(conv({ sourceBody: body }), null, ctx());
    expect(chat.messages).toHaveLength(1);
  });

  it('removes boilerplate lines longer than 20 characters and keeps short ones', () => {
    const footer = 'No longer want to receive these emails? Unsubscribe.';
    const set = new Set([lineHash(footer), lineHash('ok')]);
    expect(removeBoilerplate(`Real question here\n${footer}\nok`, set)).toBe('Real question here\nok');
    expect(removeBoilerplate('order 1234567 has shipped to you today', new Set([lineHash('order 7654321 has shipped to you today')]))).toBe('');
  });

  it('marks duplicate messages within a conversation', () => {
    const p = processConversation(conv({ sourceBody: 'Hello??', parts: [part('comment', user(), 'hello??', T0 + 5), part('comment', user(), 'different', T0 + 6)] }), null, ctx());
    expect(p.messages.map((m) => m.is_dup)).toEqual([0, 1, 0]);
  });
});

describe('redaction', () => {
  const names = buildNamePatterns(['Dana Whitfield']);
  it('redacts emails', () => {
    expect(redact('write to dana.w+shop@example-shop.co.uk please')).toBe('write to [EMAIL] please');
  });
  it('redacts URLs to host only, including bare domains', () => {
    expect(redact('see https://Demo-Store.myshopify.com/admin/products/123?x=secret now')).toBe('see [URL:demo-store.myshopify.com] now');
    expect(redact('my site is www.example-shop.com/collections/all and it fails')).toBe('my site is [URL:example-shop.com] and it fails');
    expect(redact('store: demo-store.myshopify.com.')).toBe('store: [URL:demo-store.myshopify.com].');
    expect(redact('http://user:pw@host.example.org/path')).toBe('[URL:host.example.org]');
  });
  it('redacts phone-like numbers but not dates, prices or short numbers', () => {
    expect(redact('call +1 (555) 010-9999 or 0044 20 7946 0958')).toBe('call [PHONE] or [PHONE]');
    expect(redact('charged 29.99 on 2026-11-02 for order 10423, 3 times')).toBe('charged 29.99 on 2026-11-02 for order 10423, 3 times');
    expect(redact('ticket from 02/11/2026 10:30 still open')).toBe('ticket from 02/11/2026 10:30 still open');
  });
  it('a URL marker only ever holds a real hostname', () => {
    // Auto-linked phone numbers arrive as URLs whose "host" is the number.
    expect(redact('call me (http://555-123-4567) today')).toBe('call me ([PHONE]) today');
    expect(redact('old marker [URL:555-123-4567] here')).toBe('old marker [PHONE] here');
    expect(redact('server http://192.168.10.20:8080/admin up')).toBe('server [URL:ip-address] up');
    expect(redact('see https://localhost/x')).toBe('see [URL:unknown]');
    expect(redact('[URL:demo-store.myshopify.com] stays')).toBe('[URL:demo-store.myshopify.com] stays');
    expect(hasUnredactedPii(redact('tel http://555-123-4567 or [URL:555-123-4567]'))).toBeNull();
  });
  it('phone matching stays on one line and never leaves a long digit run behind', () => {
    // The next line starts with digits: the phone must still be caught on its own line.
    expect(redact('Ph:555-123-4567\n90210 Main Street')).toBe('Ph:[PHONE]\n90210 Main Street');
    expect(redact('ref 1234 5678 9012 3456 7890 end')).toBe('ref [TOKEN] end');
    expect(hasUnredactedPii(redact('Ph:555-123-4567\n12345 67890 12345'))).toBeNull();
    const numeric = [...conversationGrams(['call 07911 123456 today or ticket 1234567'], lists).keys()];
    // Grams carrying 7 or more digits in numeric tokens are dropped: no split phone number, no long id.
    expect(numeric.some((k) => /07911 123456|1234567/.test(k))).toBe(false);
    expect(numeric).toContain('call');
  });
  it('redacts long tokens, keys, hex and base64', () => {
    expect(redact(`key ${FAKE_KEY} ok`)).toBe('key [TOKEN] ok');
    expect(redact('hash 9f86d081884c7d659a2feaa0c55ad015 here')).toBe('hash [TOKEN] here');
    expect(redact('uuid 123e4567-e89b-12d3-a456-426614174000.')).toBe('uuid [TOKEN].');
    expect(redact('b64 QWxhZGRpbjpvcGVuIHNlc2FtZTEyMzQ1Njc4OTA= end')).toBe('b64 [TOKEN] end');
    expect(redact('id 12345678901234567890 end')).toBe('id [TOKEN] end');
    expect(redact('internationalization and Donaudampfschifffahrtsgesellschaft stay')).toBe('internationalization and Donaudampfschifffahrtsgesellschaft stay');
  });
  it('redacts contact names, full and partial, case-aware', () => {
    expect(redact('Regards, Dana Whitfield', names)).toBe('Regards, [NAME]');
    expect(redact('This is Dana from the store', names)).toBe('This is [NAME] from the store');
    expect(redact('whitfield is lower case and stays', names)).toBe('whitfield is lower case and stays');
    const mark = buildNamePatterns(['Mark Will']);
    expect(redact('Mark here, please mark it as paid, it will work', mark)).toBe('[NAME] here, please mark it as paid, it will work');
  });
  it('never redacts inside an existing marker and is idempotent', () => {
    const once = redact('mail a@b.io, site https://x.example.com/p?q=1, tel +44 20 7946 0958', names);
    expect(redact(once, names)).toBe(once);
    expect(once).toBe('mail [EMAIL], site [URL:x.example.com], tel [PHONE]');
  });
  it('scan helper finds leftovers and passes clean text', () => {
    expect(hasUnredactedPii('reach me at a@b.io')).toBe('email');
    expect(hasUnredactedPii('reach me at 555 010 9999 1')).toBe('phone');
    expect(hasUnredactedPii('mail [EMAIL] tel [PHONE] on 2026-11-02 order 10423')).toBeNull();
  });
  it('hashes contact ids with HMAC and stores no raw id', () => {
    const h = hashContactId('secret', 'contact-1');
    expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect(h).not.toBe(hashContactId('other', 'contact-1'));
    const p = processConversation(conv({ contactId: 'contact-XYZ-raw' }), null, ctx());
    expect(JSON.stringify(p)).not.toContain('contact-XYZ-raw');
    expect(p.row.contact_hash).toBe(hashContactId('unit-test-secret', 'contact-XYZ-raw'));
  });
  it('the pipeline output contains no name, email or raw URL', () => {
    const body = '<p>Hi, this is Dana Whitfield (dana@example-shop.test).</p><p>See https://demo-store.myshopify.com/admin/x?token=abc and call 555-010-9999-12</p>';
    const p = processConversation(conv({ sourceBody: body }), { shopId: null, plan: null, appPlan: null, application: null, name: 'Dana Whitfield' }, ctx());
    const out = JSON.stringify(p.messages);
    expect(out).not.toMatch(/Dana|Whitfield|example-shop\.test|token=abc|010-9999/);
    expect(p.messages[0]!.text).toContain('[NAME]');
    expect(p.messages[0]!.text).toContain('[EMAIL]');
    expect(p.messages[0]!.text).toContain('[URL:demo-store.myshopify.com]');
    expect(p.messages[0]!.text).toContain('[PHONE]');
  });
});

describe('app rules', () => {
  const input = (o: Partial<Parameters<AppMatcher['match']>[0]> = {}) => ({ brand: null, sourceUrl: null, tags: [], finSourceTitle: null, contactApplication: null, teamAssigneeId: null, ...o });
  it('matches Brand first', () => {
    expect(matcher.match(input({ brand: 'Kiwi Size Chart & Recommender', sourceUrl: 'https://eveyapp.eveyevents.com/' }))).toBe('kiwi');
    expect(matcher.match(input({ brand: 'Evey Events & Tickets' }))).toBe('evey');
    expect(matcher.match(input({ brand: 'PreOrder Now' }))).toBe('preorder');
    expect(matcher.match(input({ brand: 'ADU: Automatic Discounts' }))).toBe('adu');
    expect(matcher.match(input({ brand: 'Wholesale Pricing Now' }))).toBe('wholesale');
    expect(matcher.match(input({ brand: 'Flash Announcement Bar' }))).toBe('flash');
    expect(matcher.match(input({ brand: 'Kiwi Product Variants' }))).toBe('kiwi_variants');
    expect(matcher.match(input({ brand: 'Kiwi Return Saver' }))).toBe('kiwi_returns');
    expect(matcher.match(input({ brand: 'Flash Free Gift Upsell' }))).toBe('free_gift');
    expect(matcher.match(input({ brand: 'Ultimate Upsell & Cross-Sell' }))).toBe('ultimate_upsell');
  });
  it('falls back through url, tags, Fin workflow, contact application and team when Brand is generic', () => {
    expect(matcher.match(input({ brand: 'Staytuned', sourceUrl: 'https://app.preordernowapp.com/settings' }))).toBe('preorder');
    expect(matcher.match(input({ brand: 'Staytuned', tags: ['hannah_review_ask', 'evey_events'] }))).toBe('evey');
    expect(matcher.match(input({ brand: 'Staytuned', finSourceTitle: '[Test] WPN (Email)' }))).toBe('wholesale');
    expect(matcher.match(input({ brand: 'Staytuned', contactApplication: 'Bulk Discounts Now WOD' }))).toBe('bulk_discounts');
    expect(matcher.match(input({ brand: 'Staytuned', teamAssigneeId: '7953655' }))).toBe('kiwi');
    expect(matcher.match(input({ brand: 'Staytuned' }))).toBe('unknown');
    expect(matcher.match(input())).toBe('unknown');
  });
  it('excludes GDPR webhook email and keeps no text for it', () => {
    expect(matcher.excluded(input({ tags: ['gdpr_evey'] }))).toMatch(/GDPR/);
    expect(matcher.excluded(input({ tags: ['evey_events'] }))).toBeNull();
    const p = processConversation(conv({ tags: ['gdpr_evey'], brand: 'Staytuned', sourceBody: 'GDPR customers redaction request received' }), null, ctx());
    expect(p.row.excluded).toMatch(/GDPR/);
    expect(p.messages).toHaveLength(0);
  });
  it('rejects rules that point at unknown apps or fields', () => {
    expect(() => new AppMatcher({ apps: [], exclude: [], rules: [{ field: 'tags', match: 'equals', pattern: 'x', app: 'nope' }] })).toThrow(/unknown app/);
    expect(() => new AppMatcher({ apps: [{ key: 'a', name: 'A' }], exclude: [], rules: [{ field: 'bogus', match: 'equals', pattern: 'x', app: 'a' }] })).toThrow(/unknown field/);
    expect(appsConfig.rules.length).toBeGreaterThan(10);
  });
});

describe('greeting stripping and n-grams', () => {
  it('tokenizes like FTS5 unicode61: lower-case, no diacritics, split on punctuation', () => {
    expect(tokenize("Don't ÉVÉNEMENT pre-order café_bar 42")).toEqual(['don', 't', 'evenement', 'pre', 'order', 'cafe', 'bar', '42']);
  });
  it('strips greeting lines at the start and sign-offs at the end, but not in the middle', () => {
    const text = 'Hi Hannah,\nGood morning team\nThe size chart popup does not open.\nThanks for your patience earlier.\nPlease advise\nKind regards,\n[NAME]';
    expect(stripGreetingsAndSignoffs(text, lists)).toBe('The size chart popup does not open.\nThanks for your patience earlier.');
    expect(stripGreetingsAndSignoffs('Hello, the popup is broken', lists)).toBe('the popup is broken');
    expect(stripGreetingsAndSignoffs('Merry Christmas!\nrefund please\nHave a nice day', lists)).toBe('refund please');
    expect(stripGreetingsAndSignoffs('Thanks', lists)).toBe('');
  });
  it('counts each gram once per conversation, across messages', () => {
    const grams = conversationGrams(['charged twice this month', 'I was charged twice again, charged twice!'], lists);
    expect(grams.get('charged twice')).toBe(2);
    expect([...grams.keys()].filter((g) => g === 'charged twice')).toHaveLength(1);
    expect(grams.has('charged')).toBe(true);
    expect(grams.has('charged twice this')).toBe(true);
  });
  it('drops stopword-only grams, grams touching redaction markers, numbers and greetings', () => {
    const grams = conversationGrams(['Hi there,\nit is not the refund for [EMAIL] order 12345 on [URL:demo.myshopify.com] page\nThanks!'], lists);
    const keys = [...grams.keys()];
    expect(keys).toContain('refund');
    expect(keys).toContain('the refund');
    expect(keys).not.toContain('it is');
    expect(keys).not.toContain('is not the');
    expect(keys).not.toContain('12345');
    expect(keys).not.toContain('hi');
    expect(keys).not.toContain('thanks');
    expect(keys.some((k) => /email|url|myshopify|zzbreakzz|demo/.test(k))).toBe(false);
    expect(keys).not.toContain('for order'); // would bridge the [EMAIL] marker
    expect(keys).toContain('order 12345');
  });
  it('content rule needs a token outside stopwords, politeness and filler', () => {
    expect(hasContentToken('thank you so much', lists)).toBe(false);
    expect(hasContentToken('please help', lists)).toBe(false);
    expect(hasContentToken('charged twice', lists)).toBe(true);
    expect(hasContentToken('the refund', lists)).toBe(true);
  });
});

describe('database upsert and aggregates', () => {
  it('stores the CX Score and its reason labels, and nothing free-form', () => {
    const db = openDb(':memory:');
    const attrs = { 'CX Score rating': 2, 'CX Score explanation': 'Dana was unhappy about the refund', 'CX Score reasons': [{ name: 'user_effort', value: 'high' }, { name: 'answer_quality_bot', value: 'low' }, { name: 'Dana Whitfield', value: 'high' }, { name: 'product_feedback', value: 'the chart was broken' }, 'text'] };
    upsertConversation(db, processConversation(conv({ id: 'cx1', sourceBody: 'the size chart does not show on my product page', attrs }), null, ctx()));
    expect(db.prepare('SELECT cx_score, cx_reasons FROM conv_extra WHERE conversation_id = ?').get('cx1')).toEqual({ cx_score: 2, cx_reasons: '["user_effort:high","answer_quality_bot:low"]' });
    expect(cxReasonsOf('user_effort')).toEqual([]);
    upsertConversation(db, processConversation(conv({ id: 'cx2', sourceBody: 'how do I change the size chart colour please', attrs: { 'CX Score rating': 9 } }), null, ctx()));
    expect(db.prepare('SELECT cx_score, cx_reasons FROM conv_extra WHERE conversation_id = ?').get('cx2')).toEqual({ cx_score: null, cx_reasons: null });
  });

  it('upserts idempotently and replaces messages on change', () => {
    const db = openDb(':memory:');
    const c = conv({ id: 'c1', sourceBody: 'first message about bundles', parts: [part('comment', user(), 'second message', T0 + 60)] });
    const first = upsertConversation(db, processConversation(c, null, ctx()));
    expect(first.changed).toBe(true);
    expect(first.weeks).toEqual([weekOf(T0)]);
    const again = upsertConversation(db, processConversation(c, null, ctx({ now: T0 + 9999 })));
    expect(again.changed).toBe(false);
    expect(again.weeks).toEqual([]);
    expect(db.prepare('SELECT COUNT(*) n FROM messages').get()).toEqual({ n: 2 });

    c.conversation_parts!.conversation_parts!.push(part('comment', user(), 'third message', T0 + 120));
    const third = upsertConversation(db, processConversation(c, null, ctx()));
    expect(third.changed).toBe(true);
    expect(db.prepare('SELECT COUNT(*) n FROM messages').get()).toEqual({ n: 3 });
    expect(db.prepare('SELECT COUNT(*) n FROM conversations').get()).toEqual({ n: 1 });
    expect(db.prepare("SELECT COUNT(*) n FROM messages_fts WHERE messages_fts MATCH 'third'").get()).toEqual({ n: 1 });

    expect(purgeConversation(db, 'c1', T0)).toBe(weekOf(T0));
    expect(db.prepare('SELECT COUNT(*) n FROM messages').get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT COUNT(*) n FROM messages_fts WHERE messages_fts MATCH 'third'").get()).toEqual({ n: 0 });
    expect(db.prepare('SELECT deleted FROM conversations').get()).toEqual({ deleted: 1 });
  });

  it('FTS: redaction markers never match the plain words email, phone, name, token or url', () => {
    const db = openDb(':memory:');
    upsertConversation(db, processConversation(conv({ sourceBody: 'contact a@b.io or +1 555 010 9999 via https://x.example.com/p key ' + FAKE_KEY }), null, ctx()));
    upsertConversation(db, processConversation(conv({ sourceBody: 'the confirmation email never arrives on my phone' }), null, ctx()));
    const count = (q: string) => (db.prepare('SELECT COUNT(*) n FROM messages_fts WHERE messages_fts MATCH ?').get(q) as { n: number }).n;
    expect(count('email')).toBe(1);
    expect(count('phone')).toBe(1);
    expect(count('url')).toBe(0);
    expect(count('token')).toBe(0);
    expect(count('example')).toBe(1); // the URL host stays searchable
    const snip = db.prepare("SELECT snippet(messages_fts, 0, '<b>', '</b>', '...', 20) s FROM messages_fts WHERE messages_fts MATCH 'contact'").get() as { s: string };
    expect(restoreMarkers(snip.s)).toContain('[EMAIL]');
    expect(restoreMarkers(snip.s)).not.toContain('xq');
    expect((db.prepare("SELECT COUNT(*) n FROM messages_fts_stem WHERE messages_fts_stem MATCH 'arrive'").get() as { n: number }).n).toBe(1);
  });

  it('weekly totals count conversations and distinct shops, with rollups', () => {
    const db = openDb(':memory:');
    const add = (o: Parameters<typeof conv>[0]) => upsertConversation(db, processConversation(conv(o), null, ctx()));
    add({ externalId: 'a.myshopify.com', contactId: 'a' });
    add({ externalId: 'a.myshopify.com', contactId: 'a' });
    add({ externalId: 'b.myshopify.com', contactId: 'b', brand: 'Evey Events & Tickets', url: null, parts: [part('comment', admin(), 'human')] });
    add({ externalId: null, contactId: 'anon-1', brand: 'Evey Events & Tickets', url: null });
    add({ tags: ['gdpr_evey'], brand: 'Staytuned' }); // excluded
    add({ sourceAuthor: admin(), sourceBody: 'outbound only' }); // no merchant text
    rebuildWeeklyTotals(db);
    const get = (app: string, segment: string) => db.prepare("SELECT conversations, shops FROM weekly_totals WHERE app_key = ? AND segment = ? AND lang = '*'").get(app, segment);
    expect(get('*', '*')).toEqual({ conversations: 4, shops: 3 });
    expect(get('kiwi', '*')).toEqual({ conversations: 2, shops: 1 });
    expect(get('evey', '*')).toEqual({ conversations: 2, shops: 2 });
    expect(get('evey', 'human_only')).toEqual({ conversations: 1, shops: 1 });
    expect(get('*', 'no_reply')).toEqual({ conversations: 3, shops: 2 });
  });

  it('ngram_weekly keeps grams with at least 3 conversations and tracks shops, escalations and ratings', () => {
    const db = openDb(':memory:');
    const add = (o: Parameters<typeof conv>[0]) => upsertConversation(db, processConversation(conv(o), null, ctx()));
    const escalated = { aiParticipated: true, aiAgent: { resolution_state: 'escalated', source_type: 'workflow' } };
    add({ sourceBody: 'I was charged twice', externalId: 'a.myshopify.com', ...escalated, rating: { rating: 2 } });
    add({ sourceBody: 'charged twice again!! charged twice', externalId: 'a.myshopify.com', rating: { rating: 4 } });
    add({ sourceBody: 'Hello,\nwhy was I charged twice?', externalId: 'b.myshopify.com', brand: 'Evey Events & Tickets', url: null });
    add({ sourceBody: 'the popup is slow', externalId: 'c.myshopify.com' });
    add({ sourceBody: 'popup slow', externalId: 'd.myshopify.com' });
    const result = rebuildNgramWeekly(db, lists);
    expect(result.weeks).toBe(1);
    const row = db.prepare("SELECT * FROM ngram_weekly WHERE gram = 'charged twice' AND app_key = '*'").get();
    expect(row).toMatchObject({ n: 2, conv_count: 3, shop_count: 2, fin_escalated_count: 1, rated_count: 2, rating_sum: 6 });
    expect(db.prepare("SELECT COUNT(*) n FROM ngram_weekly WHERE gram = 'charged twice' AND app_key = 'kiwi'").get()).toEqual({ n: 0 }); // only 2 kiwi conversations
    expect(db.prepare("SELECT COUNT(*) n FROM ngram_weekly WHERE gram = 'popup'").get()).toEqual({ n: 0 }); // 2 conversations
    expect(db.prepare("SELECT COUNT(*) n FROM ngram_weekly WHERE gram LIKE '%hello%'").get()).toEqual({ n: 0 });
    rebuildNgramWeekly(db, lists, [weekOf(T0)]);
    expect(db.prepare("SELECT COUNT(*) n FROM ngram_weekly WHERE gram = 'charged twice'").get()).toEqual({ n: 1 });
  });

  it('a long line repeated in a handful of conversations is a template and is removed', () => {
    const db = openDb(':memory:');
    const template = 'We help Shopify stores grow their organic traffic with proven SEO packages.';
    for (let i = 0; i < 5; i++) upsertConversation(db, processConversation(conv({ sourceBody: `${template}
reply number ${i} with something of my own`, contactId: `t${i}` }), null, ctx()));
    // a short line repeated just as often is not a template
    for (let i = 0; i < 5; i++) upsertConversation(db, processConversation(conv({ sourceBody: `size chart not showing
extra words ${'x'.repeat(i + 1)}`, contactId: `s${i}` }), null, ctx()));
    const result = rebuildBoilerplate(db, 25, T0, 5);
    expect(result.flagged).toBe(1);
    expect(db.prepare("SELECT COUNT(*) n FROM messages WHERE text LIKE '%SEO packages%'").get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT COUNT(*) n FROM messages WHERE text LIKE '%size chart not showing%'").get()).toEqual({ n: 5 });
    expect(db.prepare("SELECT COUNT(*) n FROM messages WHERE text LIKE '%something of my own%'").get()).toEqual({ n: 5 });
  });
  it('boilerplate rebuild flags lines seen in many conversations and re-cleans stored messages', () => {
    const db = openDb(':memory:');
    const footer = 'This email and any attachments are confidential.';
    const topics = ['size chart hidden on mobile', 'refund for last month', 'ticket scanner offline', 'preorder badge colour', 'bundle price is wrong', 'import a csv of sizes'];
    for (let i = 0; i < 6; i++) {
      upsertConversation(db, processConversation(conv({ sourceBody: `${topics[i]} and more words here\n${footer}`, contactId: `c${i}` }), null, ctx()));
    }
    upsertConversation(db, processConversation(conv({ sourceBody: footer, contactId: 'only-footer' }), null, ctx()));
    const result = rebuildBoilerplate(db, 5, T0, 99);
    expect(result.flagged).toBe(1);
    expect(result.messagesChanged).toBe(7);
    expect(db.prepare("SELECT COUNT(*) n FROM messages WHERE text LIKE '%confidential%'").get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT COUNT(*) n FROM messages_fts WHERE messages_fts MATCH 'confidential'").get()).toEqual({ n: 0 });
    expect(db.prepare('SELECT COUNT(*) n FROM messages').get()).toEqual({ n: 6 });
    expect(db.prepare('SELECT COUNT(*) n FROM conversations WHERE merchant_msg_count = 0').get()).toEqual({ n: 1 });
    // new conversations are cleaned at ingest with the stored set
    const p = processConversation(conv({ sourceBody: `new one\n${footer}` }), null, ctx({ boilerplate: loadBoilerplate(db) }));
    expect(p.messages[0]!.text).toBe('new one');
  });
});
