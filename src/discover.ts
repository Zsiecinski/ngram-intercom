/* eslint-disable @typescript-eslint/no-explicit-any */
// Phase 2 discovery. `fetch` saves raw JSON under samples/ (gitignored, deleted at the end of
// Phase 2). `analyze` prints aggregates only: counts, key names, and values that are safe to show
// (masked, short, and shared by at least MIN_CONTACTS distinct contacts).
import { mkdirSync, readdirSync, readFileSync, writeFileSync, existsSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { detect } from 'tinyld';
import type { Config } from './config.js';
import { htmlToText } from './ingest/html.js';
import { IntercomClient, IntercomError } from './intercom/client.js';
import type { Logger } from './logger.js';

type J = Record<string, any>;

const SAMPLES = 'samples';
const MIN_CONTACTS = 3;
const MERCHANT_TYPES = new Set(['user', 'lead', 'contact']);

// ---------------------------------------------------------------- fetch

export async function discoverFetch(config: Config, logger: Logger, target = 300): Promise<void> {
  const client = new IntercomClient({
    baseUrl: config.intercomBaseUrl,
    token: config.intercomToken,
    rps: config.intercomRps,
    concurrency: config.intercomConcurrency,
    logger,
  });
  for (const dir of [SAMPLES, join(SAMPLES, 'conversations'), join(SAMPLES, 'plaintext'), join(SAMPLES, 'contacts'), join(SAMPLES, 'companies')]) {
    mkdirSync(dir, { recursive: true });
    chmodSync(dir, 0o700);
  }
  const save = (rel: string, data: unknown) => writeFileSync(join(SAMPLES, rel), JSON.stringify(data), { mode: 0o600 });

  save('admins.json', await client.listAdmins().catch((e) => ({ error: String(e.message) })));
  save('teams.json', await client.listTeams().catch((e) => ({ error: String(e.message) })));

  // 12 monthly windows, several random 2 day slices in each, so the sample is spread over the year.
  const now = Math.floor(Date.now() / 1000);
  const month = 30 * 24 * 3600;
  const perMonth = Math.ceil(target / 12);
  const slices = 5;
  const perSlice = Math.ceil(perMonth / slices);
  const ids = new Map<string, number>();
  const monthly: Array<{ month_index: number; from: number; to: number; total: number | null }> = [];
  for (let m = 0; m < 12; m++) {
    const to = now - m * month;
    const from = to - month;
    const whole = await client.searchConversations({
      query: { operator: 'AND', value: [{ field: 'created_at', operator: '>', value: from }, { field: 'created_at', operator: '<', value: to }] },
      pagination: { per_page: 1 },
    });
    monthly.push({ month_index: m, from, to, total: whole.total_count ?? null });
    for (let s = 0; s < slices; s++) {
      const start = from + Math.floor(Math.random() * (month - 2 * 86400));
      const page = await client.searchConversations({
        query: { operator: 'AND', value: [{ field: 'created_at', operator: '>', value: start }, { field: 'created_at', operator: '<', value: start + 2 * 86400 }] },
        pagination: { per_page: perSlice },
        sort: { field: 'created_at', order: 'ascending' },
      });
      for (const c of page.conversations) ids.set(String(c.id), m);
    }
  }
  save('monthly.json', monthly);
  logger.info({ sampled: ids.size }, 'discover: ids selected');

  const failures: Array<{ kind: string; status: number; code: string | null }> = [];
  const contactIds = new Set<string>();
  const companyIds = new Set<string>();
  const run = async <T>(items: T[], fn: (item: T, index: number) => Promise<void>) => {
    await Promise.all(items.map((item, index) => fn(item, index)));
  };

  await run([...ids.keys()], async (id, index) => {
    try {
      const conv = (await client.getConversation(id)) as J;
      save(join('conversations', `${id}.json`), conv);
      const first = conv.contacts?.contacts?.[0]?.id;
      if (first) contactIds.add(String(first));
      if (index % 15 === 0) {
        save(join('plaintext', `${id}.json`), await client.getConversation(id, { display_as: 'plaintext' }));
      }
    } catch (e) {
      const err = e as IntercomError;
      failures.push({ kind: 'conversation', status: err.status ?? 0, code: err.code ?? null });
    }
  });
  await run([...contactIds], async (id) => {
    try {
      const contact = await client.request<J>('GET', `/contacts/${encodeURIComponent(id)}`);
      save(join('contacts', `${id}.json`), contact);
      const company = contact.companies?.data?.[0]?.id;
      if (company) companyIds.add(String(company));
    } catch (e) {
      const err = e as IntercomError;
      failures.push({ kind: 'contact', status: err.status ?? 0, code: err.code ?? null });
    }
  });
  await run([...companyIds], async (id) => {
    try {
      save(join('companies', `${id}.json`), await client.request<J>('GET', `/companies/${encodeURIComponent(id)}`));
    } catch (e) {
      const err = e as IntercomError;
      failures.push({ kind: 'company', status: err.status ?? 0, code: err.code ?? null });
    }
  });
  save('failures.json', failures);
  console.log(JSON.stringify({ conversations: ids.size, contacts: contactIds.size, companies: companyIds.size, failures: failures.length, calls: client.calls }));
}

// ---------------------------------------------------------------- analyze helpers

class Counter {
  private readonly map = new Map<string, number>();
  add(key: unknown, n = 1): void {
    const k = key === undefined ? '(missing)' : key === null ? '(null)' : String(key);
    this.map.set(k, (this.map.get(k) ?? 0) + n);
  }
  top(n = 20): Array<[string, number]> {
    return [...this.map.entries()].sort((a, b) => b[1] - a[1]).slice(0, n);
  }
  get size(): number {
    return this.map.size;
  }
}

/** Counts distinct owners (contacts) per value so that only widely shared values are ever shown. */
class OwnerCounter {
  private readonly map = new Map<string, Set<string>>();
  add(value: string, owner: string): void {
    let set = this.map.get(value);
    if (!set) this.map.set(value, (set = new Set()));
    set.add(owner);
  }
  top(n: number, min = MIN_CONTACTS): Array<[string, number]> {
    return [...this.map.entries()]
      .map(([k, v]) => [k, v.size] as [string, number])
      .filter(([, c]) => c >= min)
      .sort((a, b) => b[1] - a[1])
      .slice(0, n);
  }
  get distinct(): number {
    return this.map.size;
  }
}

export function mask(text: string): string {
  return text
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[EMAIL]')
    .replace(/\bhttps?:\/\/([^\s/?#"'<>]+)[^\s"'<>]*/gi, (_m, host: string) => `[URL:${shopHost(host)}]`)
    .replace(/\b[a-z0-9][a-z0-9-]*\.myshopify\.com\b/gi, '{shop}.myshopify.com')
    .replace(/\b[A-Za-z0-9_-]{28,}\b/g, '[TOKEN]')
    .replace(/(?<![\w.])\+?\d[\d\s().-]{7,}\d(?![\w.])/g, '[PHONE]');
}

function shopHost(host: string): string {
  const h = host.toLowerCase();
  return h.endsWith('.myshopify.com') ? '{shop}.myshopify.com' : h;
}

function classify(v: unknown): string {
  if (v === null || v === undefined) return 'null';
  if (typeof v === 'boolean') return 'bool';
  if (typeof v === 'number') return v > 1e9 && v < 4e9 ? 'unix_time' : 'number';
  if (typeof v !== 'string') return typeof v;
  if (v === '') return 'empty';
  if (/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/i.test(v.trim())) return 'myshopify_domain';
  if (/myshopify\.com/i.test(v)) return 'contains_myshopify';
  if (/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(v)) return 'email';
  if (/^https?:\/\//i.test(v)) return 'url';
  if (/^\d{4}-\d{2}-\d{2}/.test(v)) return 'date';
  if (/^\+?[\d\s().-]{8,}$/.test(v)) return 'phone_like';
  if (/^\d+$/.test(v)) return 'numeric_string';
  return v.length <= 40 ? 'short_text' : 'long_text';
}

const NEVER_SHOW = /(^|\.)(name|email|phone|body|subject|avatar|image_url|title|remark|rating_remark|first_name|last_name|owner|city|region|postal_code|country_code|continent_code|referrer|external_id|user_id|email_domain|browser_version|os|[a-z_]*ip|android_[a-z_]*|ios_[a-z_]*)$/i;

interface PathStat {
  present: number;
  classes: Counter;
  values: OwnerCounter;
}

class Profiler {
  readonly paths = new Map<string, PathStat>();
  total = 0;
  addRecord(obj: J, owner: string, skip: (path: string) => boolean = () => false): void {
    this.total += 1;
    const seen = new Set<string>();
    const walk = (value: unknown, path: string, depth: number) => {
      if (skip(path) || depth > 6) return;
      if (Array.isArray(value)) {
        for (const item of value.slice(0, 50)) walk(item, `${path}[]`, depth + 1);
        return;
      }
      if (value !== null && typeof value === 'object') {
        for (const [k, v] of Object.entries(value)) walk(v, path ? `${path}.${k}` : k, depth + 1);
        return;
      }
      let stat = this.paths.get(path);
      if (!stat) this.paths.set(path, (stat = { present: 0, classes: new Counter(), values: new OwnerCounter() }));
      const cls = classify(value);
      stat.classes.add(cls);
      if (cls === 'null' || cls === 'empty') return;
      if (!seen.has(path)) {
        seen.add(path);
        stat.present += 1;
      }
      const last = path.replace(/\[\]/g, '');
      if (NEVER_SHOW.test(last) || /(^|\.)id$|_id$|_at$|url$/i.test(last)) return;
      if (cls === 'email' || cls === 'phone_like' || cls === 'long_text' || cls === 'unix_time') return;
      const shown = cls === 'myshopify_domain' ? '{shop}.myshopify.com' : mask(String(value)).slice(0, 60);
      stat.values.add(shown, owner);
    };
    walk(obj, '', 0);
  }
  report(filter: (path: string) => boolean = () => true, topN = 8): J[] {
    return [...this.paths.entries()]
      .filter(([p]) => filter(p))
      .map(([path, s]) => ({
        path,
        coverage: `${s.present}/${this.total}`,
        classes: s.classes.top(4),
        distinct: s.values.distinct,
        top: s.values.top(topN),
      }))
      .sort((a, b) => a.path.localeCompare(b.path));
  }
}

function urlTemplate(raw: string): string {
  try {
    const u = new URL(raw);
    const segs = u.pathname.split('/').filter(Boolean).slice(0, 6);
    const out: string[] = [];
    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i]!;
      const prev = segs[i - 1];
      if (prev === 'store' || prev === 'stores') out.push('{shop}');
      else if (/^\d+$/.test(seg)) out.push('{n}');
      else if (seg.length > 24 || /^[0-9a-f-]{12,}$/i.test(seg)) out.push('{id}');
      else out.push(seg.toLowerCase());
    }
    return `${shopHost(u.hostname)}/${out.join('/')}`;
  } catch {
    return '(unparseable)';
  }
}

function loadDir(name: string): J[] {
  const dir = join(SAMPLES, name);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')) as J);
}

const AUTO_REPLY = /(out of (the )?office|automatic reply|auto[- ]?reply|autoreply|auto[- ]?response|on (vacation|holiday|annual leave)|away from (my|the) (desk|office)|limited access to (my )?e?mail|we('| ha)ve received your|thank you for (contacting|your (e-?mail|message)|reaching out to)|this is an automated|do not reply to this)/i;

export interface MerchantMessage {
  convId: string;
  text: string;
  kind: 'source' | 'part';
}

export function merchantMessages(conv: J): MerchantMessage[] {
  const out: MerchantMessage[] = [];
  const src = conv.source;
  if (src && MERCHANT_TYPES.has(String(src.author?.type)) && src.author?.from_ai_agent !== true) {
    out.push({ convId: String(conv.id), text: htmlToText(src.body), kind: 'source' });
  }
  for (const part of conv.conversation_parts?.conversation_parts ?? []) {
    if (part.part_type !== 'comment') continue;
    if (!MERCHANT_TYPES.has(String(part.author?.type))) continue;
    if (part.author?.from_ai_agent === true) continue;
    out.push({ convId: String(conv.id), text: htmlToText(part.body), kind: 'part' });
  }
  return out.filter((m) => m.text.length > 0);
}

// ---------------------------------------------------------------- analyze

export function discoverAnalyze(): J {
  const convs = loadDir('conversations');
  const contacts = new Map(loadDir('contacts').map((c) => [String(c.id), c]));
  const companies = loadDir('companies');
  const plaintext = loadDir('plaintext');
  const read = (f: string): any => (existsSync(join(SAMPLES, f)) ? JSON.parse(readFileSync(join(SAMPLES, f), 'utf8')) : null);
  const admins: J[] = read('admins.json')?.admins ?? [];
  const teams: J[] = read('teams.json')?.teams ?? [];
  const adminName = new Map(admins.map((a) => [String(a.id), String(a.name ?? '').split(/\s+/)[0] || '(no name)']));
  const teamName = new Map(teams.map((t) => [String(t.id), String(t.name ?? '(no name)')]));

  const c = {
    partType: new Counter(), authorType: new Counter(), partAuthor: new Counter(), finShape: new Counter(),
    authorKeys: new Counter(), partKeys: new Counter(), srcAuthor: new Counter(), srcType: new Counter(),
    srcDelivered: new Counter(), channel: new Counter(), state: new Counter(), aiPart: new Counter(),
    aiKeys: new Counter(), aiRes: new Counter(), aiLast: new Counter(), aiSrc: new Counter(), aiCombo: new Counter(),
    tags: new Counter(), team: new Counter(), admin: new Counter(), urls: new Counter(), urlApp: new Counter(),
    rating: new Counter(), ratingKeys: new Counter(), ratingRemark: new Counter(), lang: new Counter(),
    ticket: new Counter(), partsBucket: new Counter(), redacted: new Counter(), merchantCount: new Counter(),
    quoted: new Counter(), autoReply: new Counter(), topKeys: new Counter(), srcKeys: new Counter(),
    adminAfterFin: new Counter(), partTypeWithBody: new Counter(),
  };
  const convProfile = new Profiler();
  const contactProfile = new Profiler();
  const companyProfile = new Profiler();
  const lines = new OwnerCounter();
  const firstLines = new OwnerCounter();
  const lastLines = new OwnerCounter();
  const autoExamples: string[] = [];
  let over500 = 0;
  let truncatedLooking = 0;
  let maxParts = 0;
  let shopInUrl = 0;

  for (const conv of convs) {
    const owner = String(conv.contacts?.contacts?.[0]?.id ?? `conv:${conv.id}`);
    const contact = contacts.get(owner);
    const names = [contact?.name, conv.source?.author?.name]
      .filter((n): n is string => typeof n === 'string' && n.trim().length >= 3)
      .flatMap((n) => [n.trim(), ...n.trim().split(/\s+/).filter((w) => w.length >= 3)]);
    const maskNames = (t: string) => names.reduce((acc, n) => acc.split(n).join('[NAME]'), t);

    for (const k of Object.keys(conv)) c.topKeys.add(k);
    for (const k of Object.keys(conv.source ?? {})) c.srcKeys.add(k);
    convProfile.addRecord(conv, owner, (p) => p.startsWith('conversation_parts') || p.startsWith('source.body') || p.startsWith('source.attachments') || p.startsWith('statistics') || p.startsWith('contacts') || p.startsWith('teammates') || p.startsWith('tags') || p.startsWith('linked_objects') || p.startsWith('first_contact_reply') || p.startsWith('sla_applied') || p.startsWith('conversation_rating.contact') || p.startsWith('conversation_rating.teammate'));

    c.srcAuthor.add(`${conv.source?.author?.type} from_ai_agent=${conv.source?.author?.from_ai_agent}`);
    c.srcType.add(conv.source?.type);
    c.srcDelivered.add(conv.source?.delivered_as);
    c.channel.add(typeof conv.channel === 'object' ? JSON.stringify(conv.channel).slice(0, 60) : conv.channel);
    c.state.add(conv.state);
    c.ticket.add(conv.ticket ? 'ticket' : 'not_ticket');
    c.aiPart.add(conv.ai_agent_participated);
    if (conv.ai_agent) {
      for (const k of Object.keys(conv.ai_agent)) c.aiKeys.add(k);
      c.aiRes.add(conv.ai_agent.resolution_state);
      c.aiLast.add(conv.ai_agent.last_answer_type);
      c.aiSrc.add(conv.ai_agent.source_type);
      c.aiCombo.add(`participated=${conv.ai_agent_participated} source=${conv.ai_agent.source_type} resolution=${conv.ai_agent.resolution_state}`);
    } else {
      c.aiCombo.add(`participated=${conv.ai_agent_participated} ai_agent=null`);
    }
    for (const t of conv.tags?.tags ?? []) c.tags.add(t.name);
    c.team.add(conv.team_assignee_id == null ? '(none)' : `${teamName.get(String(conv.team_assignee_id)) ?? '(unknown team)'} #${conv.team_assignee_id}`);
    c.admin.add(conv.admin_assignee_id == null ? '(none)' : `${adminName.get(String(conv.admin_assignee_id)) ?? '(unknown admin)'} #${conv.admin_assignee_id}`);
    if (conv.source?.url) {
      const tpl = urlTemplate(String(conv.source.url));
      c.urls.add(tpl);
      const m = /\/apps\/([^/?#]+)/.exec(String(conv.source.url));
      c.urlApp.add(m ? m[1]!.toLowerCase() : '(no /apps/ segment)');
      if (/\/store\/[^/]+|myshopify\.com/.test(String(conv.source.url))) shopInUrl += 1;
    } else {
      c.urls.add('(no url)');
      c.urlApp.add('(no url)');
    }
    const rating = conv.conversation_rating;
    if (rating) {
      for (const k of Object.keys(rating)) c.ratingKeys.add(`${k}:${classify(rating[k])}`);
      c.rating.add(rating.rating);
      c.ratingRemark.add(rating.remark ? 'has_remark' : 'no_remark');
    } else {
      c.rating.add('(no rating object)');
    }

    const parts: J[] = conv.conversation_parts?.conversation_parts ?? [];
    const statCount = Number(conv.statistics?.count_conversation_parts ?? 0);
    const total = Number(conv.conversation_parts?.total_count ?? parts.length);
    maxParts = Math.max(maxParts, statCount, total);
    if (statCount > 500 || total > 500) over500 += 1;
    if (total > parts.length) truncatedLooking += 1;
    c.partsBucket.add(total <= 10 ? '0-10' : total <= 50 ? '11-50' : total <= 200 ? '51-200' : total <= 500 ? '201-500' : '500+');

    let finSeen = false;
    let adminAfterFin = false;
    for (const part of parts) {
      for (const k of Object.keys(part)) c.partKeys.add(k);
      for (const k of Object.keys(part.author ?? {})) c.authorKeys.add(k);
      c.partType.add(part.part_type);
      c.authorType.add(part.author?.type);
      c.partAuthor.add(`${part.part_type} | ${part.author?.type}`);
      if (part.body) c.partTypeWithBody.add(`${part.part_type} | ${part.author?.type}`);
      c.redacted.add(part.redacted);
      const fin = part.author?.from_ai_agent === true || part.author?.is_ai_answer === true;
      if (fin) {
        finSeen = true;
        c.finShape.add(`part_type=${part.part_type} author.type=${part.author?.type} from_ai_agent=${part.author?.from_ai_agent} is_ai_answer=${part.author?.is_ai_answer}`);
      } else if (finSeen && part.part_type === 'comment' && part.author?.type === 'admin') {
        adminAfterFin = true;
      }
    }
    if (conv.ai_agent_participated) c.adminAfterFin.add(adminAfterFin ? 'human admin comment after Fin' : 'no human admin comment after Fin');

    const msgs = merchantMessages(conv);
    c.merchantCount.add(msgs.length === 0 ? '0' : msgs.length <= 2 ? '1-2' : msgs.length <= 5 ? '3-5' : '6+');
    const all = msgs.map((m) => m.text).join('\n');
    if (all.length >= 20) c.lang.add(detect(all) || '(undetected)');
    else c.lang.add('(too short)');
    for (const m of msgs) {
      const ls = m.text.split('\n').map((l) => l.trim()).filter(Boolean);
      if (/^On .{5,120} wrote:$/m.test(m.text) || ls.some((l) => l.startsWith('>'))) c.quoted.add(`${conv.source?.type} quoted reply`);
      if (AUTO_REPLY.test(m.text) || /^(automatic reply|auto(matic)? ?response|out of office)/i.test(String(conv.source?.subject ?? '').replace(/<[^>]+>/g, ''))) {
        c.autoReply.add(`${conv.source?.type}`);
        if (autoExamples.length < 8) autoExamples.push(mask(maskNames(m.text.replace(/\s+/g, ' '))).slice(0, 110));
      }
      for (const l of new Set(ls)) if (l.length > 3) lines.add(mask(maskNames(l)).toLowerCase().slice(0, 120), owner);
      if (ls[0] && ls[0].length <= 40) firstLines.add(mask(maskNames(ls[0])).toLowerCase(), owner);
      const last = ls[ls.length - 1];
      if (ls.length > 1 && last && last.length <= 40) lastLines.add(mask(maskNames(last)).toLowerCase(), owner);
    }
  }

  for (const [id, contact] of contacts) contactProfile.addRecord(contact, id, (p) => p.startsWith('tags') || p.startsWith('notes') || p.startsWith('social_profiles') || p.startsWith('opted') || p.startsWith('location') || p.startsWith('companies.data'));
  for (const company of companies) companyProfile.addRecord(company, String(company.id), (p) => p.startsWith('tags') || p.startsWith('segments'));

  // display_as=plaintext check: do bodies still contain HTML tags?
  let ptBodies = 0;
  let ptWithTags = 0;
  for (const conv of plaintext) {
    for (const body of [conv.source?.body, ...(conv.conversation_parts?.conversation_parts ?? []).map((p: J) => p.body)]) {
      if (typeof body !== 'string' || body === '') continue;
      ptBodies += 1;
      if (/<\/?(p|br|div|a|b|i|img|span|h\d|ul|li)\b[^>]*>/i.test(body)) ptWithTags += 1;
    }
  }
  let htmlBodies = 0;
  let htmlWithTags = 0;
  for (const conv of convs.slice(0, 40)) {
    for (const body of [conv.source?.body, ...(conv.conversation_parts?.conversation_parts ?? []).map((p: J) => p.body)]) {
      if (typeof body !== 'string' || body === '') continue;
      htmlBodies += 1;
      if (/<\/?(p|br|div|a|b|i|img|span|h\d|ul|li)\b[^>]*>/i.test(body)) htmlWithTags += 1;
    }
  }

  const interesting = (p: string) => /custom_attributes|brand|plan|shop|store|app|company|topics|priority|channel|source\.(type|delivered_as)|ai_agent|sales_agent|external_references|ticket/i.test(p);
  return {
    sample: { conversations: convs.length, contacts: contacts.size, companies: companies.length, failures: read('failures.json'), monthly_totals: (read('monthly.json') ?? []).map((m: J) => m.total) },
    conversation_top_level_keys: c.topKeys.top(60),
    source_keys: c.srcKeys.top(30),
    part_type: c.partType.top(40),
    author_type: c.authorType.top(20),
    part_type_by_author: c.partAuthor.top(60),
    part_type_by_author_with_body: c.partTypeWithBody.top(40),
    part_keys: c.partKeys.top(40),
    author_keys: c.authorKeys.top(20),
    fin_part_shapes: c.finShape.top(20),
    part_redacted: c.redacted.top(5),
    source_author: c.srcAuthor.top(10),
    source_type: c.srcType.top(20),
    source_delivered_as: c.srcDelivered.top(10),
    channel: c.channel.top(20),
    state: c.state.top(10),
    ticket: c.ticket.top(5),
    ai_agent_participated: c.aiPart.top(5),
    ai_agent_keys: c.aiKeys.top(20),
    ai_resolution_state: c.aiRes.top(10),
    ai_last_answer_type: c.aiLast.top(10),
    ai_source_type: c.aiSrc.top(10),
    ai_combos: c.aiCombo.top(25),
    admin_after_fin: c.adminAfterFin.top(5),
    tags: { distinct: c.tags.size, top: c.tags.top(40) },
    team_assignee: c.team.top(25),
    admin_assignee: c.admin.top(25),
    source_url_templates: c.urls.top(45),
    source_url_app_segment: c.urlApp.top(30),
    source_url_with_shop: `${shopInUrl}/${convs.length}`,
    rating: c.rating.top(10),
    rating_keys: c.ratingKeys.top(20),
    rating_remark: c.ratingRemark.top(5),
    parts_total_buckets: c.partsBucket.top(10),
    over_500_parts: `${over500}/${convs.length}`,
    parts_truncated_looking: `${truncatedLooking}/${convs.length}`,
    max_parts: maxParts,
    merchant_messages_per_conversation: c.merchantCount.top(10),
    language: c.lang.top(15),
    quoted_replies: c.quoted.top(10),
    auto_reply_matches_by_source_type: c.autoReply.top(10),
    auto_reply_examples_masked: autoExamples,
    repeated_merchant_lines: lines.top(40),
    common_first_lines: firstLines.top(30),
    common_last_lines: lastLines.top(30),
    plaintext_check: { plaintext_bodies: ptBodies, plaintext_bodies_with_tags: ptWithTags, html_bodies: htmlBodies, html_bodies_with_tags: htmlWithTags },
    conversation_fields: convProfile.report(interesting),
    contact_fields: contactProfile.report(),
    company_fields: companyProfile.report(),
  };
}
