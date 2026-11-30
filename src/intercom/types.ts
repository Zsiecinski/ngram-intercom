// Shapes from the Intercom v2.18 reference. Everything is optional or nullable where the
// docs or real responses allow it: Phase 2 discovery checks these against real data.

export type SearchOperator = '=' | '!=' | 'IN' | 'NIN' | '>' | '<' | '~' | '!~' | '^' | '$';

export interface SearchFilter {
  field: string;
  operator: SearchOperator;
  value: string | number | boolean | Array<string | number>;
}

/** Max 2 nesting levels and 15 filters per group (documented limits). */
export interface SearchGroup {
  operator: 'AND' | 'OR';
  value: Array<SearchFilter | SearchGroup>;
}

export type SearchQuery = SearchFilter | SearchGroup;

export interface SearchSort {
  field: 'updated_at' | 'created_at' | (string & {});
  order: 'ascending' | 'descending';
}

export interface ConversationSearchRequest {
  query: SearchQuery;
  pagination?: { per_page: number; starting_after?: string };
  sort?: SearchSort;
}

export interface CursorPages {
  type?: string;
  page?: number;
  per_page?: number;
  total_pages?: number;
  next?: { page?: number; starting_after?: string | null } | null;
}

export interface Author {
  type?: string | null;
  id?: string | null;
  name?: string | null;
  email?: string | null;
  from_ai_agent?: boolean | null;
  is_ai_answer?: boolean | null;
}

export interface ConversationSource {
  type?: string | null;
  id?: string | null;
  delivered_as?: string | null;
  subject?: string | null;
  body?: string | null;
  author?: Author | null;
  url?: string | null;
  redacted?: boolean | null;
}

export interface ConversationPart {
  type?: string;
  id: string;
  part_type?: string | null;
  body?: string | null;
  created_at?: number | null;
  updated_at?: number | null;
  author?: Author | null;
  redacted?: boolean | null;
}

export interface AiAgent {
  source_type?: string | null;
  source_title?: string | null;
  last_answer_type?: string | null;
  resolution_state?: string | null;
  rating?: number | null;
  rating_remark?: string | null;
}

export interface ConversationRating {
  rating?: number | null;
  remark?: string | null;
  created_at?: number | null;
  updated_at?: number | null;
  contact?: { type?: string; id?: string } | null;
  teammate?: { type?: string; id?: string } | null;
}

export interface ConversationSummary {
  type?: string;
  id: string;
  created_at: number;
  updated_at: number;
  state?: string | null;
  open?: boolean | null;
  source?: ConversationSource | null;
  contacts?: { contacts?: Array<{ type?: string; id: string; external_id?: string | null }> } | null;
  teammates?: unknown;
  admin_assignee_id?: number | string | null;
  team_assignee_id?: number | string | null;
  tags?: { tags?: Array<{ id?: string; name?: string }> } | null;
  custom_attributes?: Record<string, unknown> | null;
  conversation_rating?: ConversationRating | null;
  statistics?: { count_conversation_parts?: number | null; [key: string]: unknown } | null;
  ai_agent_participated?: boolean | null;
  ai_agent?: AiAgent | null;
  [key: string]: unknown;
}

export interface ConversationDetail extends ConversationSummary {
  conversation_parts?: {
    type?: string;
    conversation_parts?: ConversationPart[];
    total_count?: number;
    pages?: CursorPages | null;
  } | null;
}

export interface ConversationSearchPage {
  type?: string;
  conversations: ConversationSummary[];
  total_count?: number;
  pages?: CursorPages | null;
}

export interface RetrieveConversationParams {
  display_as?: 'plaintext';
  page?: number;
  per_page?: number;
  include_part_types?: string;
  exclude_part_types?: string;
  parts_created_after?: number;
  parts_created_before?: number;
}

export interface DeletedConversationsPage {
  type?: string;
  conversations: Array<{ type?: string; id: string; metrics_retained?: boolean; deleted_at?: number }>;
  total_count?: number;
  pages?: CursorPages | null;
}

export interface MeResponse {
  type?: string;
  id: string;
  app?: { type?: string; id_code?: string; region?: string; timezone?: string } | null;
}

export interface AdminList {
  admins: Array<{ id: string; name?: string | null; team_ids?: number[] }>;
}

export interface TeamList {
  teams: Array<{ id: string; name?: string | null }>;
}
