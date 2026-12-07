export interface AppInfo {
  key: string;
  name: string;
  conversations: number;
}

export interface Meta {
  apps: AppInfo[];
  segments: string[];
  languages: Array<{ code: string; n: number }>;
  minDenominator: number;
  lastCompleteWeek: string;
  today: string;
}

export interface FeedRow {
  gram: string;
  query: string;
  rank: number;
  label: string | null;
  status: string;
  score: number;
  z: number;
  lift: number;
  reason: string | null;
  target: string | null;
  n?: number | null;
  N?: number;
  share?: number | null;
  baseShare?: number | null;
  change?: number | null;
  shops?: number | null;
  spark?: Array<number | null>;
  finEscalation?: { rate: number | null; escalated: number; finConversations: number; baselineRate: number | null };
  csat?: { average: number | null; rated: number; baselineAverage: number | null };
}

export interface Feed {
  week: string;
  weekEnd: string;
  app: string;
  lang: string;
  langs: string[];
  conversations: number;
  conversationsAllLanguages: number;
  enoughHistory: boolean;
  history: number;
  lastCompleteWeek: string;
  apps: string[];
  labels: string[];
  hiddenCount: number;
  lists: Record<'watchlist' | 'rising' | 'new' | 'falling', FeedRow[]>;
}

export interface Point {
  n: number;
  N: number;
  value: number | null;
  raw: number | null;
}

export interface SeriesResult {
  key: string;
  label: string;
  kind: 'terms' | 'ratio';
  app: string | null;
  terms: string[];
  points: Point[];
  total: { n: number; N: number };
  stats: {
    conversations: number;
    finEscalation: { rate: number | null; escalated: number; finConversations: number; baselineRate: number | null };
    csat: { average: number | null; rated: number; baselineAverage: number | null; baselineRated: number };
  };
}

export interface SeriesResponse {
  buckets: string[];
  bucket: 'day' | 'week' | 'month';
  metric: 'share' | 'count';
  countBy: 'conversations' | 'shops';
  series: SeriesResult[];
  minDenominator: number;
}

export interface MatchRow {
  id: string;
  date: string;
  app: string;
  segment: string;
  shop: string | null;
  rating: number | null;
  snippet: Array<{ text: string; hit: boolean }>;
  intercomUrl: string;
}

export interface Matches {
  series: string;
  bucketKey: string | null;
  page: number;
  perPage: number;
  total: number;
  shops: number;
  rows: MatchRow[];
}

export interface EventRow {
  id: number;
  date: string;
  endDate?: string | null;
  label: string;
  kind: string;
  app: string | null;
  url: string | null;
}

export interface TermGroup {
  name: string;
  terms: string[];
}

export interface Insight {
  id: number;
  key: string;
  app: string;
  kind: string;
  tag: string;
  title: string;
  label: string | null;
  impact: number;
  shops: number;
  confidence: { level: 'high' | 'medium' | 'low'; reasons: string[] };
  action: { key: string; text: string };
  continuing: boolean;
  weeksRunning: number;
  what: string;
  why: string[];
  handling: string;
  gap: { status: string; text: string; articles: Array<{ title: string; url: string | null; locale: string | null; requests: number }> };
  signals: Array<{ kind: string; tag: string }>;
  numbers: { week: number; shops: number; expected: number; window: number; windowWeeks: number; small: boolean };
  stats: { windowWeeks: number; requests: number; fin: number; escalated: number; finRate: number | null; finBase: number | null; rated: number; csat: number | null; csatBase: number | null; repeats: number; repeatRate: number | null; repeatBase: number | null; noReply: number; humanOnly: number; replied: number; replyMedian: number | null; paid: number; cxScored: number; cxLow: number; cxLowRate: number | null; cxLowBase: number | null };
  series: Array<{ week: string; n: number }>;
  scope: 'week' | 'window';
  conversations: number;
  theme: number | null;
  lang: string | null;
  level: 'theme' | 'app' | 'language';
  topics: Array<{ id: number; title: string; n: number; nWeek: number }>;
  examples: Array<{ date: string; lang: string; segment: string; snippet: string; intercomUrl: string }>;
  written: { asking: string; cause: string; nextStep: string; verdict: string; articleUrl: string | null; finGap: string; draft: { title: string; body: string } | null; draftArticle: { id: string; url: string | null } | null } | null;
  canSaveDraft: boolean;
  feedback: { useful: boolean; reason: string | null } | null;
}

export interface InsightFeed {
  week: string;
  weekEnd: string;
  lastCompleteWeek: string;
  app: string;
  apps: string[];
  computedAt: number | null;
  floor: number;
  topCount: number;
  brief: { conversations: number; shops: number; bullets: string[]; written?: string[]; perApp: Array<{ app: string; name: string; conversations: number; change: number | null; top: string | null }> } | null;
  insights: Insight[];
  continuing: Insight[];
  hidden: Array<{ expected: boolean; key: string; app: string; title: string; tag: string; shops: number; reason: string }>;
  handled: Array<{ key: string; app: string; title: string; tag: string; markedWeek: string; weeksSince: number; then: { perWeek: number; finRate: number | null }; now: { perWeek: number; finRate: number | null } | null }>;
  feedbackReasons: string[];
  events: Array<{ date: string; endDate: string; label: string }>;
}

export interface InsightConversations {
  title: string;
  total: number;
  shops: number;
  page: number;
  perPage: number;
  rows: Array<{ id: string; date: string; app: string; lang: string; segment: string; rating: number | null; shop: string | null; topic: string | null; snippet: string; intercomUrl: string }>;
}

export interface GroupList {
  themes: Array<{ id: number; app: string; title: string; label: string | null; size: number; topics: number }>;
  topics: Array<{ theme: number; id: number; app: string; title: string; label: string | null; size: number }>;
}

export interface GroupSeries {
  weeks: string[];
  series: Array<{ key: string; label: string; app: string; kind: string; points: Array<{ n: number; N: number; shops: number }> }>;
  related?: Array<{ kind: 'theme' | 'topic'; id: number; title: string; app: string; similarity: number }>;
  note?: string;
}

export interface PlainConversations {
  total: number;
  shops: number;
  rows: Array<{ id: string; date: string; app: string; segment: string; rating: number | null; lang: string; snippet: string; intercomUrl: string }>;
}

export class ApiError extends Error {}

async function request<T>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 204) return undefined as T;
  const data = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) throw new ApiError(data.error ?? `Request failed (${res.status})`);
  return data as T;
}

export function qs(params: Record<string, string | number | boolean | null | undefined>): string {
  const out = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === null || value === undefined || value === '' || value === false) continue;
    out.set(key, value === true ? '1' : String(value));
  }
  const text = out.toString();
  return text ? `?${text}` : '';
}

export const api = {
  meta: () => request<Meta>('GET', '/api/apps'),
  status: () => request<Record<string, any>>('GET', '/api/status'), // eslint-disable-line @typescript-eslint/no-explicit-any
  movers: (p: { app?: string; week?: string; label?: string; lang?: string }) => request<Feed>('GET', `/api/movers${qs(p)}`),
  hidden: (p: { app?: string; week?: string; lang?: string }) => request<{ hidden: FeedRow[] }>('GET', `/api/movers/hidden${qs(p)}`),
  phrase: (gram: string, action: 'pin' | 'mute' | 'restore', body: { app?: string; week?: string } = {}) =>
    request<{ status: string }>('POST', `/api/phrases/${encodeURIComponent(gram)}/${action}`, body),
  series: (query: string) => request<SeriesResponse>('GET', `/api/series${query}`),
  matches: (query: string) => request<Matches>('GET', `/api/matches${query}`),
  insights: (p: { app?: string; week?: string }) => request<InsightFeed>('GET', `/api/insights${qs(p)}`),
  insightConversations: (p: { week: string; key: string; scope: string; page: number }) => request<InsightConversations>('GET', `/api/insights/conversations${qs(p)}`),
  feedback: (body: { week: string; key: string; useful: boolean | null; reason?: string | null }) => request<{ feedback: Insight['feedback'] }>('POST', '/api/insights/feedback', body),
  saveDraft: (body: { week: string; key: string }) => request<{ article: { id: string; url: string | null }; existing: boolean }>('POST', '/api/insights/draft-article', body),
  ask: (body: { q: string; app: string; days: number }) => request<{ question: string; answer: string; matched: number; days: number; facts: string[]; conversations: Array<{ date: string; app: string; lang: string; segment: string; snippet: string; intercomUrl: string }> }>('POST', '/api/ask', body),
  expected: (body: { week: string; key: string; expected: boolean }) => request<{ expected: boolean }>('POST', '/api/insights/expected', body),
  handled: (body: { week: string; key: string; handled: boolean }) => request<{ handled: boolean }>('POST', '/api/insights/handled', body),
  groupList: (p: { app?: string }) => request<GroupList>('GET', `/api/groups${qs(p)}`),
  groupSeries: (query: string) => request<GroupSeries>('GET', `/api/groups/series${query}`),
  meaningSeries: (query: string) => request<GroupSeries>('GET', `/api/meaning/series${query}`),
  meaningConversations: (query: string) => request<PlainConversations>('GET', `/api/meaning/conversations${query}`),
  groupConversations: (query: string) => request<PlainConversations>('GET', `/api/groups/conversations${query}`),
  events: () => request<{ events: EventRow[]; kinds: string[] }>('GET', '/api/events'),
  addEvent: (e: Omit<EventRow, 'id'>) => request<EventRow>('POST', '/api/events', e),
  deleteEvent: (id: number) => request<void>('DELETE', `/api/events/${id}`),
  groups: () => request<{ groups: TermGroup[] }>('GET', '/api/term-groups'),
  saveGroup: (name: string, terms: string[]) => request<TermGroup>('PUT', `/api/term-groups/${encodeURIComponent(name)}`, { terms }),
  deleteGroup: (name: string) => request<void>('DELETE', `/api/term-groups/${encodeURIComponent(name)}`),
};
