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
  label: string;
  kind: string;
  app: string | null;
  url: string | null;
}

export interface TermGroup {
  name: string;
  terms: string[];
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
  events: () => request<{ events: EventRow[]; kinds: string[] }>('GET', '/api/events'),
  addEvent: (e: Omit<EventRow, 'id'>) => request<EventRow>('POST', '/api/events', e),
  deleteEvent: (id: number) => request<void>('DELETE', `/api/events/${id}`),
  groups: () => request<{ groups: TermGroup[] }>('GET', '/api/term-groups'),
  saveGroup: (name: string, terms: string[]) => request<TermGroup>('PUT', `/api/term-groups/${encodeURIComponent(name)}`, { terms }),
  deleteGroup: (name: string) => request<void>('DELETE', `/api/term-groups/${encodeURIComponent(name)}`),
};
