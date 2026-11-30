import { describe, expect, it } from 'vitest';
import { openDb } from '../src/db/schema.js';
import { reclassifyKinds } from '../src/ingest/aggregate.js';
import { bodyFingerprint, classifyKind, decideKind, extractKindFeatures, type KindInput } from '../src/ingest/kind.js';
import { processConversation, upsertConversation } from '../src/ingest/pipeline.js';
import { admin, conv, ctx, part, user } from './fixtures.js';

// Masked fixtures shaped like what the support inbox really receives. All content is invented.
const NEWSLETTER = [
  'BLACK FRIDAY STARTS NOW',
  'Our biggest sale of the year is here: 40% off sitewide, no code needed.',
  'Shop now [URL:shop.example-brand.com] before the sale ends at midnight on Monday.',
  'New arrivals [URL:shop.example-brand.com] Best sellers [URL:shop.example-brand.com] Gift cards [URL:shop.example-brand.com]',
  'Free shipping on every order over $50. Discount applied automatically at checkout.',
  'You are receiving this email because you signed up at [URL:example-brand.com].',
  'No longer want to receive these emails? Unsubscribe [URL:example-brand.com] or manage your preferences [URL:example-brand.com].',
  'Copyright 2026 Example Brand, all rights reserved.',
].join('\n');

const base = (o: Partial<KindInput>): KindInput => ({ isEmail: true, messages: [], segment: 'no_reply', autoRepliesDropped: 0, sameBodyContacts: 0, ...o });

describe('conversation kind', () => {
  it('a promotional newsletter is bulk_email', () => {
    const r = classifyKind(base({ messages: [NEWSLETTER] }));
    expect(r.kind).toBe('bulk_email');
    expect(r.signals.join(' | ')).toMatch(/footer: unsubscribe/);
    expect(r.signals.join(' | ')).toMatch(/promo: percent off/);
  });

  it('a merchant asking how to unsubscribe from our emails stays a merchant_request', () => {
    for (const text of [
      'Hi, how do I unsubscribe from your emails? I keep getting them every day.',
      'Please unsubscribe me from the newsletter, I no longer want to receive these emails. Thanks',
      'Can you help me? My customers say the unsubscribe link in the ticket confirmation email is not working on my store.',
      'I want to add a manage preferences link and a 20% off code to the emails my event attendees get. How do I do that?',
    ]) {
      expect(classifyKind(base({ messages: [text] })).kind, text).toBe('merchant_request');
      expect(classifyKind(base({ messages: [text], segment: 'fin_resolved' })).kind).toBe('merchant_request');
    }
  });

  it('one keyword alone never decides it', () => {
    expect(classifyKind(base({ messages: ['Is there a Black Friday discount on the yearly plan? Shop now button on my page is broken too.'] })).kind).toBe('merchant_request');
    const longReal = `${'My size chart stopped showing after I changed the theme. '.repeat(40)}Also where is the unsubscribe option for your product updates?`;
    expect(classifyKind(base({ messages: [longReal], segment: 'fin_escalated' })).kind).toBe('merchant_request');
  });

  it('a newsletter that a teammate actually answered, or that became a thread, is kept', () => {
    expect(classifyKind(base({ messages: [NEWSLETTER], segment: 'human_only' })).kind).toBe('merchant_request');
    expect(classifyKind(base({ messages: [NEWSLETTER.slice(0, 500), 'Sorry, wrong address. But while I have you, how do I export attendees?', 'Thanks!'], segment: 'fin_resolved' })).kind).toBe('merchant_request');
  });

  it('the same body from several different contacts is a strong bulk signal', () => {
    const pitch = `We help Shopify stores grow organic traffic. ${'Our team has ten years of experience building links and content for brands like yours. '.repeat(6)}Reply to schedule a call. [URL:agency.example.com] [URL:agency.example.com] [URL:agency.example.com] [URL:agency.example.com]`;
    expect(classifyKind(base({ messages: [pitch] })).kind).toBe('merchant_request'); // once: could be a real person
    expect(classifyKind(base({ messages: [pitch], sameBodyContacts: 6 })).kind).toBe('bulk_email');
  });

  it('chat can never be bulk mail', () => {
    expect(classifyKind(base({ isEmail: false, messages: [NEWSLETTER] })).kind).toBe('merchant_request');
  });

  it('system notifications are notification', () => {
    const receipt = 'This is an automated message, please do not reply.\nYour payment has been received. Invoice # 48213 for your subscription is attached.\nView your billing history [URL:billing.example.com]';
    expect(classifyKind(base({ messages: [receipt] })).kind).toBe('notification');
    const bounce = 'Delivery Status Notification (Failure)\nYour message could not be delivered to [EMAIL]. The address could not be found.';
    expect(classifyKind(base({ messages: [bounce] })).kind).toBe('notification');
    // a merchant quoting the same words while asking for help is not
    const ask = 'My customer got an email saying "your order has been shipped" twice and the invoice number was wrong. Can you check why the app sends it twice?';
    expect(classifyKind(base({ messages: [ask], segment: 'fin_escalated' })).kind).toBe('merchant_request');
    expect(classifyKind(base({ messages: [ask] })).kind).toBe('merchant_request');
  });

  it('auto_reply when every merchant message was an auto-reply, other when there is simply no text', () => {
    expect(classifyKind(base({ messages: [], autoRepliesDropped: 1 })).kind).toBe('auto_reply');
    expect(classifyKind(base({ messages: [] })).kind).toBe('other');
  });

  it('unattributed, unanswered email that asks nothing is other; one that asks stays a merchant request', () => {
    const f = (text: string) => extractKindFeatures({ isEmail: true, messages: [text], autoRepliesDropped: 0 });
    const pitch = 'Hello, we are a design agency with ten years of experience and would love to show you our portfolio of storefront themes and brand work for growing shops.';
    expect(decideKind(f(pitch), 'no_reply', 0, { unattributed: true }).kind).toBe('other');
    expect(decideKind(f(pitch), 'no_reply', 0, { unattributed: false }).kind).toBe('merchant_request');
    expect(decideKind(f(pitch), 'human_only', 0, { unattributed: true }).kind).toBe('merchant_request');
    const ask = 'Hello, I installed the size chart yesterday but it is not showing on my product pages. Can you help me fix it please? I tried reinstalling twice already and nothing changed.';
    expect(decideKind(f(ask), 'no_reply', 0, { unattributed: true }).kind).toBe('merchant_request');
  });

  it('a contact with no shop and dozens of conversations is internal testing, chat included', () => {
    const chat = extractKindFeatures({ isEmail: false, messages: ['testing the widget again'], autoRepliesDropped: 0 });
    const r = decideKind(chat, 'no_reply', 0, { heavyContact: 301 });
    expect(r.kind).toBe('other');
    expect(r.signals[0]).toMatch(/internal testing.*301/);
    expect(decideKind(chat, 'no_reply', 0, {}).kind).toBe('merchant_request');
  });

  it('fingerprints ignore names, numbers and links, and need enough text', () => {
    const a = `Dear [NAME], order 1234 ${'is part of our seasonal catalogue which you can browse at any time online '.repeat(4)}[URL:a.example.com]`;
    const b = `Dear [NAME], order 9876 ${'is part of our seasonal catalogue which you can browse at any time online '.repeat(4)}[URL:b.example.org]`;
    expect(bodyFingerprint(a)).toBe(bodyFingerprint(b));
    expect(bodyFingerprint('thanks, that worked')).toBeNull();
    expect(bodyFingerprint(a)).not.toBe(bodyFingerprint(a.replace('seasonal', 'winter')));
  });

  it('the pipeline stores the kind, and a local reclassify finds bodies shared across contacts', () => {
    const db = openDb(':memory:');
    const email = (id: string, body: string, contactId: string, extra: Parameters<typeof conv>[0] = {}) =>
      upsertConversation(db, processConversation(conv({ id, sourceType: 'email', sourceBody: body, contactId, externalId: null, url: null, brand: 'Staytuned', ...extra }), null, ctx()));
    email('n1', NEWSLETTER, 'brand-a');
    email('q1', 'Hi, how do I unsubscribe from your emails?', 'merchant-1');
    email('q2', 'The ticket scanner app shows an error when I scan a QR code at the door. Please help, the event is on Friday.', 'merchant-2', { parts: [part('comment', admin(), 'On it')] });
    email('a1', 'I am currently out of the office until Monday.', 'merchant-3', { subject: 'Automatic reply: hello' });
    const pitch = `We help Shopify stores grow organic traffic. ${'Our team has ten years of experience building links and content for brands like yours. '.repeat(6)}Reply to schedule a call.`;
    for (let i = 0; i < 5; i++) email(`p${i}`, pitch, `agency-${i}`);
    upsertConversation(db, processConversation(conv({ id: 'c1', sourceBody: 'my size chart is not showing', parts: [part('comment', user(), 'still broken')] }), null, ctx()));

    const kind = (id: string) => (db.prepare('SELECT kind FROM conversations WHERE id = ?').get(id) as { kind: string }).kind;
    expect(kind('n1')).toBe('bulk_email');
    expect(kind('q1')).toBe('merchant_request');
    expect(kind('q2')).toBe('merchant_request');
    expect(kind('a1')).toBe('auto_reply');
    expect(kind('c1')).toBe('merchant_request');
    expect(kind('p0')).toBe('other'); // unattributed, unanswered, asks nothing; not yet known to be a template

    const counts = reclassifyKinds(db);
    expect(['p0', 'p1', 'p2', 'p3', 'p4'].map(kind)).toEqual(new Array(5).fill('bulk_email'));
    expect(counts).toEqual({ bulk_email: 6, merchant_request: 3, auto_reply: 1 });
    const stored = db.prepare("SELECT kind_score, kind_signals FROM conversations WHERE id = 'p0'").get() as { kind_score: number; kind_signals: string };
    expect(stored.kind_score).toBeGreaterThanOrEqual(5);
    expect(JSON.parse(stored.kind_signals).join(' ')).toMatch(/same body from 4 other contacts/);
  });
});
