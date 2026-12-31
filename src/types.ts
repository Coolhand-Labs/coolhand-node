export interface CoolhandOptions {
  apiKey: string;
  silent?: boolean;
  patternsFile?: string;
  debug?: boolean;
  dryRun?: boolean;
  baseUrl?: string;
  /** Timeout in ms for Coolhand API calls (default 30000). Useful for slow self-hosted backends. */
  requestTimeoutMs?: number;
  /** URL substrings (not globs) — a request is skipped if its full URL contains any entry. Defaults to DEFAULT_EXCLUDE_API_PATTERNS. See docs/exclude-patterns.md. */
  excludeApiPatterns?: string[];
  /** @deprecated Use `baseUrl` instead. Removed in v0.4.0; shim will be removed after v1.x.x. */
  environment?: 'local' | 'production';
}

export interface CoolhandCallData {
  id: number;
  timestamp: string;
  method: string;
  url: string;
  headers: Record<string, any>;
  request_body: any;
  response_body: any;
  response_headers: Record<string, any> | null;
  status_code: number | null;
  protocol: string;
  /**
   * Wall-clock milliseconds from request start to response complete (for a stream, to the end of
   * the stream), sent as `raw_request.duration_ms`. The backend stores it as the log's latency for
   * providers that don't report their own. Set automatically by the interceptors; manual
   * submitters (e.g. coolhand-cli) should set it from their own measurement when they have one.
   */
  duration_ms?: number;
  /**
   * `true` (sent as `raw_request.stream_incomplete`) when the response was abandoned before it ended
   * (host cancel/abort/destroy, dropped connection) and `response_body` holds what was read so far.
   * Omitted for a completed response. The backend nulls latency, and tokens unless the provider's final
   * usage event is in the body, so never compute them client-side. Only a strict `true` counts.
   */
  stream_incomplete?: true;
}

export interface CoolhandStats {
  totalRequests: number;
  interceptedCalls: number;
  apiEndpoint: string;
}

export interface CoolhandRequestOptions {
  protocol?: string;
  hostname?: string;
  host?: string;
  port?: number;
  path?: string;
  method?: string;
  headers?: Record<string, any>;
  href?: string;
  url?: string;
  auth?: string;
}

export interface CoolhandLogPayload {
  llm_request_log: {
    raw_request: CoolhandCallData;
    collector?: string;
    metadata?: Record<string, unknown>;
    /** Declared workload/template identity — see {@link DeclaredContext}. Omitted when none. */
    declared?: DeclaredContext;
  };
}

/**
 * A workload named by an existing hashid (`id`) or a stable `key` that is find-or-created.
 * `name`/`description` apply only when the server creates the record; ingest never renames.
 */
export interface DeclaredWorkload {
  id?: string;
  key?: string;
  name?: string;
  /** At most 1000 characters. */
  description?: string;
}

/** A template named by `id` or `key` (`id` wins). A `key` needs a workload in scope. */
export interface DeclaredTemplate {
  id?: string;
  key?: string;
  name?: string;
}

/**
 * The experiment arm a call ran under. `key` and `arm`: at most 255 / 100 characters, starting with a
 * letter or digit, made of letters, digits and `_.:#/?!-`. `fingerprint`: 1-64 lowercase hex.
 */
export interface DeclaredExperiment {
  key: string;
  arm: string;
  /** `null` counts as not given. */
  fingerprint?: string | null;
}

/** The identity passed to `withContext` and sent as `llm_request_log.declared`. */
export interface DeclaredContext {
  /** Who is declaring (e.g. `"squishling"`). Applies only when a record is first created. */
  reporter?: string;
  workload?: DeclaredWorkload;
  template?: DeclaredTemplate;
  /** An invalid one is dropped with a warning rather than thrown; see `docs/experiments.md`. */
  experiment?: DeclaredExperiment;
}

export interface CoolhandLogResponse {
  /**
   * A raw integer database ID today; becomes a hashid string once
   * Coolhand-Labs/coolhand#1096 ships (its blueprint change applies to `create`'s response too,
   * not just `index`/`show` — see docs/log-search.md's "IDs" note). Widened ahead of that so this
   * type doesn't need another breaking change when it happens.
   */
  id?: number | string;
  source_api?: string | null;
  source_api_result?: string | null;
  llm_provider_unique_id?: string | null;
  warnings?: string[];
  metadata?: Record<string, unknown> | null;
  [key: string]: unknown;
}

export interface CoolhandClientFilePayload {
  name: string;
  file_type?: 'slide_deck' | 'report' | 'document';
  description?: string;
  file: Buffer | Blob;
  filename: string;
  metadata?: Record<string, unknown>;
}

export interface CoolhandClientFileResponse {
  id: string;
  name: string;
  file_type: string;
  status: string;
  description: string | null;
  metadata: Record<string, unknown>;
  created_at: string;
}

export type ClientFileStatus = 'draft' | 'published' | 'archived';

export type ClientFileType = 'slide_deck' | 'report' | 'document';

// Filters for listClientFiles, applied by GET /api/v2/client_files. The client is derived from the
// per-user API key; there is no `clientId`.
export interface ListClientFilesParams {
  status?: ClientFileStatus;
  fileType?: ClientFileType;
  /** 1-based page number. */
  page?: number;
  /** Page size (server default 25, max 100). */
  per?: number;
}

// The endpoint renders a bare array and carries pagination in X-Page/X-Per-Page/X-Total-Count/
// X-Total-Pages response headers, which ClientFileService reads into the shared Pagination shape.
export interface ListClientFilesResponse {
  files: CoolhandClientFileResponse[];
  pagination: Pagination;
}

export interface DownloadedClientFile {
  /** The raw file bytes, exactly as uploaded. */
  content: Buffer;
  /** The `Content-Type` detected at upload, or `null` if the response carried none. */
  contentType: string | null;
  /** The filename from `Content-Disposition`, or `null` if absent. */
  filename: string | null;
}

export interface CoolhandAPIPattern {
  id?: string;
  name: string;
  domains: string[];
  paths?: string[];
  /** Allow `paths` to match regardless of hostname (e.g. a self-hosted proxy under an
   *  unrelated domain). Off by default — a wrong opt-in lets unrelated hosts sharing a
   *  common path fragment (e.g. `/v1/models`) be captured and forwarded to Coolhand. */
  allowPathMatchAcrossDomains?: boolean;
  /** Make `paths` binding: a request only matches this pattern when its path also starts
   *  with one of `paths` (ending on a segment boundary, so `/v1/embed` does not match
   *  `/v1/embed-jobs`). Off by default — without it a `domains` match applies to every path
   *  on that host. With it set and `paths` empty, nothing matches. */
  requiresPathMatch?: boolean;
  /** Ports that identify this provider on any host (e.g. 11434 for a local Ollama). Only
   *  honored when `requiresPathMatch` is set, so a port alone never captures a request. */
  ports?: number[];
  headers?: Record<string, string>;
}

export interface CoolhandAPIPatterns {
  patterns: CoolhandAPIPattern[];
}

export interface CoolhandMatchedPattern {
  pattern: CoolhandAPIPattern;
  matchType: 'domain' | 'path';
  matchValue: string;
}

// Types for LLM Request Log Feedback endpoint
export interface LLMRequestLogFeedback {
  /** Either the raw integer FK or a hashid string (e.g. from a prior response's llm_request_log_id) — the server accepts both on write. */
  llm_request_log_id?: number | string;
  /** @deprecated Use `sentiment` instead */
  like?: boolean;
  sentiment?: "like" | "dislike" | "neutral";
  /** What kind of creator supplied the feedback. Defaults to "unknown" server-side when omitted. */
  creator_type?: "human" | "agent" | "unknown";
  creator_unique_id?: string;
  workload_hashid?: string;
  explanation?: string;
  revised_output?: string;
  llm_provider_unique_id?: string;
  original_output?: string;
  client_unique_id?: string;
  /** Identifies what submitted the feedback. Sent unchanged when non-blank; otherwise the SDK sets its own. */
  collector?: string;
}

export interface LLMRequestLogFeedbackPayload {
  llm_request_log_feedback: LLMRequestLogFeedback;
}

// JSON-RPC 2.0 response shape from the `/mcp` endpoint's `tools/call` method.
export interface McpToolCallResponse {
  result?: unknown;
  error?: { message?: string; [key: string]: unknown };
}

export interface LLMRequestLogFeedbackResponse {
  /** Hashid, not the raw integer FK. */
  id: string;
  /** Hashid, not the raw integer FK — null when this feedback isn't linked to a specific logged request. */
  llm_request_log_id: string | null;
  /** @deprecated Use `sentiment` instead */
  like?: boolean;
  sentiment?: "like" | "dislike" | "neutral";
  /** What kind of creator submitted the feedback: "human", "agent", or "unknown". */
  creator_type?: "human" | "agent" | "unknown";
  creator_unique_id?: string;
  /** Hashid of the workload this feedback is associated with, set server-side from workload_hashid on create.
   *  (There is no separate workload_hashid field on responses — workload_hashid is write-only, on LLMRequestLogFeedback.) */
  workload_id?: string | null;
  explanation?: string;
  revised_output?: string;
  llm_provider_unique_id?: string;
  original_output?: string;
  client_unique_id?: string;
  /** Hashid of the client that owns this feedback entry, matching every other external-facing identifier on this record. */
  client_id?: string;
  collector?: string;
  coolhand_fingerprint_id?: string;
  /**
   * Short reference number for this report (e.g. a wildcard report), to quote when following up.
   * Returned only when the server provides it; today the REST API does not, so this is `undefined`.
   * The field name is a proposal pending the server change in
   * https://github.com/Coolhand-Labs/coolhand/issues/2713 (see also
   * https://github.com/Coolhand-Labs/coolhand-node/issues/358).
   */
  reference_number?: string;
  /** Validation issues encountered while creating this feedback record. */
  warnings?: { message: string; timestamp: string }[];
  /** Hashid of the `FeedbackPartial` generated when this feedback was created with sectional highlighting. */
  created_partial_id?: string;
  created_at: string;
  updated_at: string;
}

// Params for GET /api/v2/llm_request_log_feedbacks (search). Close to the wire format: raw
// Ransack predicate keys (e.g. `sentiment_eq`, `explanation_cont`) are wrapped as `q[<key>]`,
// `s` is the Ransack sort expression, and `page`/`per` are top-level pagination params. Exact
// supported predicates are whatever Api::V2::LlmRequestLogFeedbacksController#index accepts.
export interface SearchFeedbackParams {
  /** Ransack sort expression, e.g. "created_at desc". */
  s?: string;
  /**
   * Sentiment is stored server-side as an integer code — 0=dislike, 1=neutral, 2=like — which
   * responses render back as the `sentiment` string enum. Ransack's `sentiment_eq` predicate
   * takes the raw integer code, not the string label.
   */
  sentiment_eq?: 0 | 1 | 2;
  explanation_cont?: string;
  page?: number;
  per?: number;
  /** Any other Ransack predicate the search endpoint accepts (wrapped as q[<key>]=<value>). */
  [ransackPredicate: string]: string | number | boolean | undefined;
}

// :summary blueprint view for a search result item — omits `original_output`/`revised_output`,
// which can each hold up to 1GB.
export interface LLMRequestLogFeedbackSummary {
  /** Hashid identifier for the feedback record (not a raw integer). */
  id: string;
  /** Hashid, not the raw integer FK — null when this feedback isn't linked to a specific logged request. */
  llm_request_log_id: string | null;
  /** @deprecated Use `sentiment` instead */
  like?: boolean;
  sentiment?: "like" | "dislike" | "neutral";
  creator_type?: "human" | "agent" | "unknown";
  creator_unique_id?: string;
  /** Reference number for this report, when the server provides it (see {@link LLMRequestLogFeedbackResponse.reference_number}). */
  reference_number?: string;
  /** Hashid of the associated workload (see {@link LLMRequestLogFeedbackResponse.workload_id}). */
  workload_id?: string | null;
  explanation?: string;
  llm_provider_unique_id?: string;
  client_unique_id?: string;
  /** Hashid of the client that owns this feedback entry, matching every other external-facing identifier on this record. */
  client_id?: string;
  collector?: string;
  coolhand_fingerprint_id?: string;
  created_at: string;
  updated_at: string;
}

// Shared pagination shape across paginated coolhand endpoints. Once Coolhand-Labs/coolhand#1096
// ships, X-Total-Count/X-Page/X-Per-Page/X-Total-Pages response headers (see SearchLogsResponse)
// become the universal delivery mechanism, present on every paginated v2 endpoint; the feedback
// endpoint additionally keeps a legacy body envelope with this same shape (SearchFeedbackResponse
// below), which is what searchFeedback reads. Neither endpoint sends these headers yet today.
export interface Pagination {
  current_page: number;
  per_page: number;
  total_count: number;
  total_pages: number;
  has_next_page: boolean;
  has_prev_page: boolean;
}

/** @deprecated Renamed to {@link Pagination} — kept as an alias for existing imports. */
export type FeedbackPagination = Pagination;

export interface SearchFeedbackResponse {
  feedback: LLMRequestLogFeedbackSummary[];
  pagination: Pagination;
}

export interface LLMRequestLogFeedbackFocusRange {
  start: number;
  end: number;
}

// A single underlying feedback partial that was rolled up into a feedback record's aggregate
// sentiment/explanation (e.g. one highlighted span of a longer response).
export interface LLMRequestLogFeedbackPartial {
  id: string;
  llm_request_log_feedback_id: string;
  /** Hashid of the client that owns the parent feedback record (matches {@link LLMRequestLogFeedbackResponse.client_id}). */
  client_id: string;
  focus_section?: string | null;
  focus_range?: LLMRequestLogFeedbackFocusRange | null;
  sentiment?: "like" | "dislike" | "neutral" | null;
  /** @deprecated Use `sentiment` instead */
  like?: boolean | null;
  explanation?: string | null;
  creator_unique_id?: string | null;
  coolhand_fingerprint_id?: string | null;
  created_at: string;
  updated_at: string;
}

// :with_partials blueprint view returned by GET /api/v2/llm_request_log_feedbacks/{id} — the full
// record, including original_output/revised_output plus the underlying feedback_partials.
export interface LLMRequestLogFeedbackDetail extends LLMRequestLogFeedbackResponse {
  feedback_partials?: LLMRequestLogFeedbackPartial[];
}

// Options for GET /api/v2/llm_request_logs/{id} (getLogContent). `searchQuery` is mutually
// exclusive with `section`/`maxChars` on the server — it returns matching snippets instead of
// raw content — so this is modeled as a discriminated union rather than one interface with all
// four fields optional, enforcing the exclusivity at compile time instead of just documenting it.
export interface GetLogContentSliceOptions {
  /**
   * Which part of each content field to return (default: `"full"`). Only takes effect together
   * with `maxChars` — without it, the server returns the entire field regardless of `section`
   * (and sets neither `truncated` nor `total_chars`), which is the opposite of what a caller
   * reaching for `"end"`/`"beginning"` on a huge log is usually trying to avoid.
   */
  section?: 'full' | 'beginning' | 'end';
  /** Max characters per content field — slices from the start, or the requested `section`. */
  maxChars?: number;
  searchQuery?: undefined;
  /** Include `thinking_response` in the result (default: false). */
  includeThinking?: boolean;
  /** Include `turn_metrics` in the result (default: false). */
  includeTurnMetrics?: boolean;
}

export interface GetLogContentSearchOptions {
  section?: undefined;
  maxChars?: undefined;
  /** Text to search for; returns up to 5 matching snippets per field with surrounding context. */
  searchQuery: string;
  /** Include `thinking_response` in the result (default: false). */
  includeThinking?: boolean;
  /** Include `turn_metrics` in the result (default: false). */
  includeTurnMetrics?: boolean;
}

export type GetLogContentOptions = GetLogContentSliceOptions | GetLogContentSearchOptions;

export interface LlmRequestLogContentFields {
  system_prompt: string | null;
  user_prompt: string | null;
  output: string | null;
}

// Per-component USD cost of one log, priced by the same SQL as the dashboard. Null on the log when
// it has no tokens or its model has no pricing.
export interface LlmRequestLogCostBreakdown {
  total_cost: number;
  input_cost: number;
  output_cost: number;
  cached_input_cost: number;
  cache_creation_input_cost: number;
  reasoning_output_cost: number;
}

// One user message of a captured agent session and the work the agent did in response. Carries no
// content, so it survives the content scrub.
export interface LlmRequestLogTurnMetric {
  index: number;
  human: boolean;
  started_at: string | null;
  ended_at: string | null;
  assistant_requests: number;
  tool_calls: number;
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens: number | null;
  cache_creation_tokens: number | null;
}

export interface LlmRequestLogContentBase {
  /** Hashid. */
  id: string;
  url: string;
  collector: string | null;
  metadata: Record<string, unknown>;
  model: string | null;
  source_api: string | null;
  source_application: string | null;
  source_api_result: string | null;
  /** Hashid, null when this log isn't matched to a template. */
  template_id: string | null;
  template_name: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  latency_ms: number | null;
  cost: number | null;
  cost_breakdown: LlmRequestLogCostBreakdown | null;
  created_at: string;
  updated_at: string;
  ingest_evidence: Record<string, unknown>;
  /**
   * Only present when `includeThinking` was set; null when the log has no thinking response.
   * An array of thinking blocks (the backend stores/returns this as `jsonb`, not a single string).
   */
  thinking_response?: string[] | null;
  /**
   * Only present when `includeTurnMetrics` was set (the key is omitted otherwise); null when the
   * log is not a captured agent session.
   */
  turn_metrics?: LlmRequestLogTurnMetric[] | null;
}

// Returned when getLogContent was called without `searchQuery` — the (optionally sliced)
// content fields.
export interface LlmRequestLogContentFull extends LlmRequestLogContentBase, LlmRequestLogContentFields {
  /** Set when `section`/`maxChars` produced a partial result. */
  truncated?: boolean;
  /** Full length of each field, present alongside `truncated`. */
  total_chars?: Record<keyof LlmRequestLogContentFields, number>;
}

// Returned when getLogContent was called with `searchQuery` — snippet matches instead of raw content.
export interface LlmRequestLogContentSearchResult extends LlmRequestLogContentBase {
  search_query: string;
  matches: Record<keyof LlmRequestLogContentFields, string[]>;
}

export type LlmRequestLogContent = LlmRequestLogContentFull | LlmRequestLogContentSearchResult;

/** A `Date` is sent as ISO8601 UTC; a string is sent as-is, for the server to validate. A missing
 *  offset means UTC and a date alone is midnight UTC. */
export type TimeBound = Date | string;

// The only `order` value GET /api/v2/llm_request_logs accepts; anything else is a 422.
export type LlmRequestLogOrder = 'cost_desc';

// Params for GET /api/v2/llm_request_logs (searchLogs). `templateId` through `includePrompts`
// are dedicated named filters rather than raw Ransack `q[...]` predicates — several (workload_id,
// the *Contains filters) need joins/hashid-decoding/ILIKE that don't fit the Ransack allowlist.
// They're applied on top of the endpoint's existing Ransack-backed search/sort, not in place of
// it — `sort` below reaches that directly (as `q[s]`).
export interface SearchLogsParams {
  /** Template hashid. */
  templateId?: string;
  /** Workload hashid — matches all templates in that workload. */
  workloadId?: string;
  /** Case-insensitive substring match against the system prompt. */
  systemPromptContains?: string;
  /** Case-insensitive substring match against the user prompt. */
  userPromptContains?: string;
  /** Case-insensitive substring match against the failed request's error text. Pass a
   *  `failureSummary` `error_pattern` here to list the logs behind that pattern. */
  errorContains?: string;
  model?: string;
  sourceApi?: string;
  sourceApiResult?: string;
  /** Only return logs with no assigned template. */
  unmatchedOnly?: boolean;
  /** Exact match against `source_application`. */
  sourceApplication?: string;
  /** Exact match against `metadata.project_path`. */
  projectPath?: string;
  /** Only logs tagged into this A/B test (`metadata.coolhand_declared.experiment_key`). */
  experimentKey?: string;
  /** Only logs tagged into this experiment arm (`metadata.coolhand_declared.arm`). Without
   *  `experimentKey` it matches that arm in every experiment. */
  experimentArm?: string;
  /** Limit to logs created in the last N days. Unrestricted when omitted — there's no implicit default.
   *  Ignored when `since` or `until` is given. */
  daysBack?: number;
  /** Lower bound (inclusive) on `created_at`. A `Date` is sent as ISO8601 UTC; a string is sent
   *  as-is (no offset means UTC). Replaces `daysBack`. */
  since?: TimeBound;
  /** Upper bound (exclusive) on `created_at`; must be after `since`. Replaces `daysBack`. */
  until?: TimeBound;
  /** Only logs whose per-log `cost` (USD) is at least this. Logs that can't be priced (`cost` is
   *  null) are excluded. Negative or non-numeric is a 422. */
  minCost?: number;
  /** `cost_desc` sorts by per-log `cost`, highest first, replacing `sort`. Priceable logs only. */
  order?: LlmRequestLogOrder;
  /** Include `system_prompt`/`user_prompt` (truncated to 500 chars) on each result. */
  includePrompts?: boolean;
  /** Ransack sort expression, e.g. `"created_at desc"` — sent as `q[s]`. The endpoint defaults to
   *  newest-first (`id desc`) when omitted, so pagination stays deterministic. */
  sort?: string;
  /** Page number. */
  page?: number;
  /** Page size (default 25, max 100 — enforced server-side; `per_page` is also accepted on the wire but this SDK only sends `per`). */
  per?: number;
  /** Ask the backend to compute exact `total_count`/`total_pages` (via `X-Total-Count`/
   *  `X-Total-Pages` response headers) instead of the client-side lower-bound estimate. Costs a
   *  `COUNT(*)` on the backend, so it's opt-in and defaults to off — leave it unset for
   *  high-frequency polling. No effect until Coolhand-Labs/coolhand#1096 ships. */
  includeTotal?: boolean;
}

// Blueprint fields for a log returned by searchLogs — system_prompt/user_prompt only present
// when `includePrompts` was set.
export interface LlmRequestLogSummary {
  /** Hashid. */
  id: string;
  collector: string | null;
  source_api: string | null;
  source_api_result: string | null;
  source_application: string | null;
  metadata: Record<string, unknown>;
  model: string | null;
  /** Hashid, null when this log isn't matched to a template. */
  template_id: string | null;
  template_name: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  latency_ms: number | null;
  created_at: string;
  updated_at: string;
  ingest_evidence: Record<string, unknown>;
  /** USD, priced by the same SQL as the dashboard (tiered pricing, cached-token discounts and
   *  reasoning tokens applied). Null when the log has no tokens or its model has no pricing. */
  cost: number | null;
  system_prompt?: string | null;
  user_prompt?: string | null;
}

// searchLogs' backing endpoint renders a bare array of matches on the wire (unlike
// searchFeedback's { feedback:, pagination: } body) and, once Coolhand-Labs/coolhand#1096 ships,
// exposes pagination via response headers instead — LoggingService#searchLogs reads those headers
// when present and synthesizes this same Pagination shape client-side (same field names, shape,
// and semantics as searchFeedback — both back onto will_paginate server-side), falling back to
// values derived from the result/request until then (see docs/log-search.md).
export interface SearchLogsResponse {
  logs: LlmRequestLogSummary[];
  pagination: Pagination;
}

// Params for GET /api/v2/llm_request_logs/failure_summary (failureSummary).
export interface FailureSummaryParams {
  /** Lookback in days (server default 7, max 36500). Zero or negative is a 422. */
  daysBack?: number;
}

/** Whose problem a failure pattern is: `client_error` (a 4xx the caller can fix), `rate_limit`
 *  (429), `server_error` (5xx), `provider_error` (no HTTP status) or `relayed_upstream` (an
 *  upstream vendor's account or key error surfaced through a relay). */
export type FailureCategory = 'client_error' | 'rate_limit' | 'server_error' | 'provider_error' | 'relayed_upstream';

export interface FailureErrorPattern {
  /** Pass as `errorContains` to `searchLogs` to list the logs behind this pattern. */
  error_pattern: string;
  source_api: string | null;
  count: number;
  /** ISO-8601 UTC. */
  first_seen_at: string;
  /** ISO-8601 UTC. */
  last_seen_at: string;
  category: FailureCategory;
  example_error_details: string;
  /** Up to three log hashids. */
  example_log_ids: string[];
  example_log_urls: string[];
}

export interface FailureTemplateBreakdown {
  /** Hashid, null for failures not matched to a template. */
  template_id: string | null;
  template_name: string;
  failed_count: number;
  /** The API definition types the items only as `object`. The live shape is
   *  `{ category, count, error, source_api }`; keys beyond those are optional. */
  error_patterns: Array<Record<string, unknown>>;
  example_log_ids: string[];
  example_log_urls: string[];
}

export interface FailureSummaryResponse {
  client_id: string;
  client_name: string;
  days_analyzed: number;
  total_failed_count: number;
  /** Failures inside a confirmed provider outage, left out of the breakdowns. */
  provider_outage_excluded_count: number;
  /** The 50 most frequent patterns; the totals and `actionable_summary` count every pattern. */
  error_breakdown: FailureErrorPattern[];
  by_template: FailureTemplateBreakdown[];
  actionable_summary: {
    client_fixable_count: number;
    server_side_count: number;
  };
}

// Window and opt-in for the `metrics` rollup on workloads and templates. Only validated by the
// server when `includeMetrics` is true; on getTemplate that is the default.
export interface MetricsParams {
  /** Add a `metrics` object per row. Off by default on the list endpoints. */
  includeMetrics?: boolean;
  /** Rolling lookback in days ending now (server default 28, max 365). Ignored when `since` is given. */
  daysBack?: number;
  /** Window start, inclusive. Overrides `daysBack`, which then comes back `null` in `metrics`. */
  since?: TimeBound;
  /** Window end, exclusive; defaults to now. With only `until`, the window is `daysBack` long
   *  ending there. A `since` not before `until`, a malformed value, or a window over 365 days is
   *  a 422 on `since`/`until`. */
  until?: TimeBound;
}

// The `metrics` object on a workload or template, computed by the same SQL as the dashboard so
// the numbers match it (tiered pricing, cached-token discounts and reasoning tokens applied).
// Everything but `first_request_at`/`last_request_at` (lifetime) and `sentiment_score`/
// `revision_score` (all-time) covers the resolved `since`..`until` window and non-failed,
// directly-collected client logs.
export interface LlmMetrics {
  /** Null when an explicit `since` defined the window. */
  days_back: number | null;
  /** Resolved window start, ISO8601 UTC. */
  since: string;
  /** Resolved window end (exclusive), ISO8601 UTC. */
  until: string;
  request_count: number;
  /** Failed logs in the window. */
  failure_count: number;
  /** Null when `failure_count` is 0. */
  error_rate: number | null;
  error_rate_change: number | null;
  avg_cost_per_request: number | null;
  /** USD. Null when no log in the window could be priced. */
  total_cost: number | null;
  /** Non-failed logs with tokens whose model has pricing — the logs `total_cost` covers. */
  priced_request_count: number;
  /** Priced logs that crossed their model's input-token pricing tier. */
  long_context_request_count: number;
  /** Raw `input_tokens` column summed over non-failed logs (same basis as `avg_input_tokens`; not cache-adjusted). */
  total_input_tokens: number;
  total_output_tokens: number;
  avg_input_tokens: number | null;
  avg_output_tokens: number | null;
  avg_latency_ms: number | null;
  correctness_score: number | null;
  sentiment_score: number | null;
  /** 0-100. */
  revision_score: number | null;
  first_request_at: string | null;
  last_request_at: string | null;
}

// The `status` values GET /api/v2/llm_request_templates accepts as a filter — enumerated on that
// query parameter in the API definition, and anything else non-empty is a 422. Deliberately NOT
// reused for LlmRequestTemplateSummary#status below: the definition types the *response* field as
// a plain nullable string, and narrowing it here would break callers the day the server adds a
// fourth status.
export type LlmRequestTemplateStatus = 'draft' | 'published' | 'failure';

// Filters for searchTemplates, applied by GET /api/v2/llm_request_templates. All named filters
// rather than raw Ransack `q[...]` predicates, like SearchLogsParams and unlike
// SearchFeedbackParams. There is deliberately no `clientId`: the client is always derived from the
// authenticating API key and cannot be supplied by the caller.
export interface SearchTemplatesParams extends MetricsParams {
  /** Case-insensitive *literal* substring match against the template name. `%` and `_` are escaped
   *  server-side so they match themselves — don't escape them again here. */
  search?: string;
  /** Workload hashid. One that doesn't decode, or that belongs to another client, returns 422
   *  rather than an empty list. */
  workloadId?: string;
  /** Filter by status. Any other non-empty value returns 422; omit for no filter. */
  status?: LlmRequestTemplateStatus;
  /** Include templates with a non-null `deprecated_at`. Defaults to false server-side. */
  includeDeprecated?: boolean;
  /** Include the `Unmatched`/`Ignored API Calls` system buckets every client is created with.
   *  Defaults to false server-side, which is why a client with no templates of its own returns an
   *  empty array rather than those two rows. */
  includeSystem?: boolean;
  /** Page number, 1-based. */
  page?: number;
  /** Page size (default 25, max 100 — enforced server-side; `per_page` is accepted on the wire as
   *  an alias but this SDK only sends `per`, same as searchLogs). */
  per?: number;
}

// A template as rendered by the list endpoint. Prompt patterns are NOT here — they come from
// getTemplate only.
export interface LlmRequestTemplateSummary {
  /** Hashid, never the integer primary key. */
  id: string;
  /** Never null (NOT NULL column), but may be blank on a draft. */
  name: string;
  /** `draft`, `published` or `failure` — see LlmRequestTemplateStatus for why this isn't narrowed
   *  to that union. */
  status: string | null;
  version: string | null;
  /** Known values: `chat`, `user_prompt`, `user_prompt_with_system_prompt`, `embedding`, `other`.
   *  Left as a plain string because the API definition doesn't enumerate it on the response. */
  group: string | null;
  /** Workload hashid; never null (NOT NULL column). */
  workload_id: string;
  workload_name: string;
  /** True for the `Unmatched` / `Ignored API Calls` buckets, so callers don't have to match on
   *  those names. */
  system_template: boolean;
  /** ISO-8601 UTC. Non-null means this template has been superseded. */
  deprecated_at: string | null;
  /** Directly-collected client logs only — the same records `searchLogs({ templateId })` returns,
   *  so the two numbers agree. Excludes evals, bakeoff comparisons and synthetic logs, which is
   *  why it can be lower than the count the `search_templates` MCP tool reports. */
  log_count: number;
  source_repository: string | null;
  source_file_path: string | null;
  created_at: string;
  updated_at: string;
  /** Only with `includeMetrics: true`. */
  metrics?: LlmMetrics;
}

// Options for getTemplate. `includeMetrics` defaults to true there, unlike on the list; false omits
// `metrics` and skips window validation.
export type GetTemplateOptions = MetricsParams;

// A single template from getTemplate: every list field plus the full untruncated regexes the list
// omits. `metrics` is present unless `includeMetrics: false` was passed.
export interface LlmRequestTemplateDetail extends LlmRequestTemplateSummary {
  user_prompt_pattern: string | null;
  system_prompt_pattern: string | null;
}

// searchTemplates' backing endpoint renders a bare array on the wire (same shape decision as
// searchLogs, not searchFeedback's `{ feedback:, pagination: }` envelope) and always exposes
// pagination via X-Page/X-Per-Page/X-Total-Count/X-Total-Pages response headers — it has no
// `include_total` opt-out, because counting a client's templates is cheap. TemplateService reads
// those headers into the same Pagination shape the other two search methods return.
export interface SearchTemplatesResponse {
  templates: LlmRequestTemplateSummary[];
  pagination: Pagination;
}

// Filters for searchWorkloads, applied by GET /api/v2/workloads. There is deliberately no
// `clientId`: the client is always derived from the authenticating API key.
export interface SearchWorkloadsParams extends MetricsParams {
  /** Case-insensitive substring match against the workload name. */
  search?: string;
  /** Include archived workloads. Defaults to false server-side. */
  includeArchived?: boolean;
  /** Include system workloads such as `Unmatched` and `Embedding Requests`. Defaults to false server-side. */
  includeSystem?: boolean;
  /** Add each workload's active templates and their routing patterns. */
  includeTemplates?: boolean;
  /** Page number, 1-based. */
  page?: number;
  /** Page size (default 25, max 100 — enforced server-side; `per_page` is accepted on the wire as
   *  an alias but this SDK only sends `per`, same as searchLogs). */
  per?: number;
}

// One of a workload's active templates, as embedded by `includeTemplates`.
export interface WorkloadTemplate {
  /** Hashid. */
  id: string;
  name: string;
  status: string | null;
  user_prompt_pattern: string | null;
  system_prompt_pattern: string | null;
}

/** How settled a workload is. `maturity_override` (set in the dashboard) takes precedence over the
 *  calculated `maturity` and can never be `dormant`. */
export type WorkloadMaturity = 'development' | 'maturing' | 'stable' | 'dormant';
export type WorkloadMaturityOverride = Exclude<WorkloadMaturity, 'dormant'>;

// A workload as rendered by the list endpoint and by getWorkload.
export interface WorkloadSummary {
  /** The workload hashid (a string, never the integer primary key) — key on this. */
  id: string;
  /** Name-derived, unique per client, case-insensitive. `null` until the server-side backfill reaches the
   *  row, and it changes when the workload is renamed, so store `id` as the stable handle. Optional
   *  because a server that predates slugs omits it. */
  slug?: string | null;
  /** Canonical absolute dashboard URL, e.g. `https://coolhandlabs.com/c/<client>/workloads/Super-Agent`.
   *  Optional because a server that predates slugs omits it. */
  url?: string;
  name: string;
  description: string | null;
  /** The stable key from `upsertWorkload`; null for a workload that was never declared by key. */
  external_key: string | null;
  reporter: string | null;
  archived: boolean;
  system: boolean;
  merged: boolean;
  /** Null until the first calculation. */
  maturity: WorkloadMaturity | null;
  maturity_override: WorkloadMaturityOverride | null;
  /** True once a workload has been dormant for over a week. */
  archive_suggested: boolean;
  /** Active templates. */
  template_count: number;
  draft_template_count: number;
  /** Across every log attached to any of the workload's templates, all generators — so it can
   *  exceed the sum of the templates' own `log_count`, which counts only directly-collected logs. */
  log_count: number;
  last_activity: string | null;
  /** Only with `includeTemplates: true`. */
  templates?: WorkloadTemplate[];
  /** Only with `includeMetrics: true`. */
  metrics?: LlmMetrics;
}

// searchWorkloads' backing endpoint renders a bare array on the wire and always exposes pagination
// via X-Page/X-Per-Page/X-Total-Count/X-Total-Pages response headers, read into the same
// Pagination shape as searchTemplates. Ordered by name.
export interface SearchWorkloadsResponse {
  workloads: WorkloadSummary[];
  pagination: Pagination;
}

// One row of `RealizedSavings.workloads`, as rendered by GET /api/v2/savings. All five keys are
// always present.
export interface WorkloadSavings {
  /** The workload hashid — the same `id` as `WorkloadSummary.id`, so rows join on it. */
  id: string;
  name: string;
  /** USD saved on this workload, rounded to 4 decimals. */
  savings: number;
  /** USD the same requests would have cost on the deprecated versions they replaced. */
  cost_at_previous_versions: number;
  /** Requests served by the workload's current templates that the comparison covers. */
  active_requests: number;
}

// The realized-savings figure for the authenticating client, from GET /api/v2/savings. The
// comparison window is fixed server-side (deprecations in the last three months) and is not
// tied to any request window, so there is deliberately no `daysBack` and no `clientId`. Money
// values are USD floats rounded to 4 decimals, never strings.
export interface RealizedSavings {
  /** USD saved by switching templates or models. */
  total: number;
  /** The baseline `total` is measured against. */
  cost_at_previous_versions: number;
  /** `total` as a share of `cost_at_previous_versions`, one decimal; `0` when the baseline is 0. */
  percent: number;
  /** Per-workload breakdown; only workloads with a template deprecated in the last three months
   *  appear. Empty for a client with nothing to compare, which is real zero savings. */
  workloads: WorkloadSavings[];
}

// Filters for searchReferencedFiles, applied by GET /api/v2/llm_references. Only these three
// Ransack predicates are exposed — `id` was deliberately excluded from the model's
// ransackable_attributes (the aggregated response has no `id` field at all), and any other
// `q[...]` key is a 422 rather than being silently ignored. There is deliberately no `clientId`:
// the client is always derived from the authenticating (private) API key.
export interface SearchReferencedFilesParams {
  /** Case-insensitive substring match against file_path. Sent as `q[file_path_cont]`. */
  filePathContains?: string;
  /** Lower bound (inclusive) on created_at, ISO-8601. Sent as `q[created_at_gteq]`. */
  createdAtGteq?: string;
  /** Upper bound (inclusive) on created_at, ISO-8601. Sent as `q[created_at_lteq]`. */
  createdAtLteq?: string;
  /** Page number, 1-based. */
  page?: number;
  /** Page size (default 25, max 100 — enforced server-side; `per_page` is accepted on the wire as
   *  an alias but this SDK only sends `per`, same as searchLogs/searchTemplates). */
  per?: number;
}

// One row per distinct file_path, aggregated server-side — reference_count/last_referenced_at are
// computed aggregates (COUNT(*)/MAX(created_at)), not stored columns, which is why there is no
// `id` field on this shape at all.
export interface LlmReferencedFile {
  file_path: string;
  reference_count: number;
  /** ISO-8601 UTC. */
  last_referenced_at: string;
}

// searchReferencedFiles' backing endpoint renders a bare array on the wire (same shape decision as
// searchLogs/searchTemplates) and always sends X-Page/X-Per-Page/X-Total-Count/X-Total-Pages —
// like searchTemplates, there is no `include_total` opt-out. Bounded server-side to the last 90
// days (LlmReference::DEFAULT_WINDOW) — a file referenced only outside that window will not appear.
export interface SearchReferencedFilesResponse {
  files: LlmReferencedFile[];
  pagination: Pagination;
}

// Params for GET /api/v2/llm_references/sessions — the per-file drill-down searchReferencedFiles
// intentionally omits. Unlike SearchReferencedFilesParams, `filePath` is an exact match (no
// Ransack substring matching) and is required: this is a lookup for a path you already have
// (typically the `file_path` field from a searchReferencedFiles row), not a search.
export interface ListReferencedFileSessionsParams {
  /** Exact file_path to look up. Required — a missing/blank value is a 422 server-side. */
  filePath: string;
  page?: number;
  per?: number;
}

// A single raw (un-aggregated) reference row, as returned by listReferencedFileSessions.
export interface LlmReferenceSession {
  /** Hashid — feed to getLogContent / GET /api/v2/llm_request_logs/{id} to inspect that session. */
  llm_request_log_id: string;
  /** ISO-8601 UTC. */
  created_at: string;
}

// listReferencedFileSessions' backing endpoint renders a bare array of raw rows, newest first, and
// sends the same pagination headers as searchReferencedFiles. An unmatched file_path returns a
// real empty page (200 []), not a 404.
export interface ListReferencedFileSessionsResponse {
  sessions: LlmReferenceSession[];
  pagination: Pagination;
}

export type OptimizationStatus = 'draft' | 'proposed' | 'dismissed' | 'completed' | 'queued';

export type OptimizationType =
  | 'improvement'
  | 'suggestion'
  | 'setup'
  | 'error_fix'
  | 'operational'
  | 'wildcard_report';

export type OptimizationCategory =
  | 'cost_reduction'
  | 'quality_improvement'
  | 'maintenance'
  | 'feature_suggestion'
  | 'best_practices'
  | 'model_deprecation'
  | 'system_one_migration'
  | 'task_decomposition'
  | 'runtime_tool_install';

/**
 * How a completed optimization was completed: `detected` = seen in LLM traffic; `fixed_by_client` =
 * an agent or person reported it, or the fix was found already merged in the client's repository;
 * `merged_change_suggestion` = a Coolhand change suggestion was merged; `manual` = completed by hand.
 */
export type OptimizationCompletionSource =
  | 'detected'
  | 'fixed_by_client'
  | 'merged_change_suggestion'
  | 'manual';

export type OptimizationSortBy = 'impact_desc' | 'complexity_asc' | 'created_at_desc';

/** A person (`user`) or Coolhand staff member (`coolhand`) named on an optimization. */
export interface OptimizationPerson {
  name: string;
  type: 'user' | 'coolhand';
}

/** Who said they are working on a proposed optimization. Only a hint: check `stale` before relying on it. */
export interface OptimizationAssignment {
  assigned_to: OptimizationPerson;
  /** ISO-8601 UTC. */
  assigned_at: string;
  days_ago: number;
  /** True once the assignment has gone unresolved for 7 days or more. */
  stale: boolean;
  work_item_url?: string;
}

/**
 * An annotation that needs a reviewer's attention. Only `kind`, `message` and `created_at` are
 * always there; the rest depend on `kind` and are absent otherwise. `cross_workload_link` (feedback
 * linked from a different workload) carries `reason`, `feedback_ids` and `feedback_workload_ids`;
 * `pr_closed_unmerged` carries `pr_url`. The server may add kinds, so do not assume the set is closed.
 */
export interface OptimizationWarning {
  kind: string;
  message: string;
  /** ISO-8601 UTC. */
  created_at: string;
  reason?: string;
  /** Feedback hashids. */
  feedback_ids?: string[];
  /** Workload hashids. */
  feedback_workload_ids?: string[];
  pr_url?: string;
}

// An optimization as rendered by GET /api/v2/optimizations. The first block is always present
// (the nullable ones are `null`, never absent); every field after it is OMITTED from the JSON, never
// `null`, when it does not apply, so it is optional here rather than nullable.
export interface Optimization {
  /** Hashid. */
  id: string;
  title: string;
  status: OptimizationStatus;
  optimization_type: OptimizationType;
  category: OptimizationCategory | null;
  /** `low_complexity`, `medium_complexity` or `high_complexity`. */
  complexity: string | null;
  /** `low_impact`, `medium_impact` or `high_impact`. */
  impact: string | null;
  client_name: string | null;
  /** Template hashid. */
  template_id: string | null;
  template_name: string | null;
  workload_name: string | null;
  /** ISO-8601 UTC. */
  created_at: string;

  optimization_thesis?: string;
  dismissal_explanation?: string;
  /** `not_relevant`, `already_done`, `wrong_analysis`, `insufficient_context`, `too_risky`, `not_now` or `other`. */
  reason_code?: string;
  dismissed_by?: OptimizationPerson;
  reopen_explanation?: string;
  /** ISO-8601 UTC. */
  reopened_at?: string;
  warnings?: OptimizationWarning[];
  /** Pull or merge request number, once one is linked (with `pr_url`). */
  pr_number?: number;
  pr_url?: string;
  /** Only on a proposed optimization someone has said they are working on. */
  assignment?: OptimizationAssignment;
  /** Only while `status` is `completed`. */
  work_item_url?: string;
  completion_note?: string;
  completed_by?: OptimizationPerson;
  /** Only while `status` is `completed`. */
  completion_source?: OptimizationCompletionSource;
  /** ISO-8601 UTC. Only while `status` is `completed`. */
  completed_at?: string;
  /** ISO-8601 UTC. Only while `status` is `dismissed`. */
  dismissed_at?: string;
}

// GET /api/v2/optimizations/{id}: the list shape plus the agent brief.
export interface OptimizationDetail extends Optimization {
  /** Markdown brief. Only on `getOptimization`, and only while `status` is `proposed`. */
  agent_instructions?: string;
}

// Filters for listOptimizations, applied by GET /api/v2/optimizations. There is deliberately no
// `clientId`: the client is always derived from the authenticating API key.
export interface ListOptimizationsParams {
  status?: OptimizationStatus;
  optimizationType?: OptimizationType;
  category?: OptimizationCategory;
  /** Template hashid. One that belongs to another client is a 404. */
  templateId?: string;
  /** Workload hashid — optimizations on templates in that workload. One that belongs to another client is a 404. */
  workloadId?: string;
  /** Hashid — only this optimization. One that belongs to another client is a 404. */
  optimizationId?: string;
  /** Case-insensitive substring match against title, analysis or plan. */
  search?: string;
  /** Created (or reopened) within this many days. */
  daysBack?: number;
  /** Defaults to `impact_desc` (highest impact first) server-side. */
  sortBy?: OptimizationSortBy;
  /** Page number, 1-based. */
  page?: number;
  /** Page size (default 25, max 100 — enforced server-side; `per_page` is accepted on the wire as
   *  an alias but this SDK only sends `per`, same as searchLogs/searchTemplates). */
  per?: number;
}

// listOptimizations' backing endpoint renders a bare array on the wire and always sends
// X-Page/X-Per-Page/X-Total-Count/X-Total-Pages, read into the same Pagination shape as the other
// list methods.
export interface ListOptimizationsResponse {
  optimizations: Optimization[];
  pagination: Pagination;
}

// Optional note attached to a feedback link. Length-limited server-side (422 if too long).
export interface LinkFeedbackOptions {
  note?: string | null;
}

// 201 body of POST /api/v2/optimizations/{optimization_id}/feedback_links in single mode.
export interface OptimizationFeedbackLink {
  /** The link's hashid — pass it to unlinkFeedback. Not the feedback id. */
  id: string;
  optimization_id: string;
  feedback_id: string;
  note: string | null;
  /** ISO-8601 UTC. */
  created_at: string;
}

// 200 body of the same endpoint in bulk mode (`feedback_ids`). bulkLinkFeedback sums `linked`,
// `already_linked` and `errored`, and concatenates `not_found`, across its 100-id batches.
export interface BulkLinkFeedbackResult {
  linked: number;
  already_linked: number;
  errored: number;
  /** Unknown, malformed and other-client ids, reported together. */
  not_found: string[];
}

// --- Upserts (PUT .../by_key/*key, private key only) ---

/** Whether the server created the record (201) or updated an existing one (200). */
export interface UpsertResult {
  created: boolean;
}

/**
 * Fields for `WorkloadService#upsert`. Only the fields given are sent, so an update changes only
 * what you pass. The key is immutable; a new `name` renames the workload.
 */
export interface UpsertWorkloadParams {
  key: string;
  name?: string;
  /** At most 1000 characters. */
  description?: string;
  reporter?: string;
}

/** The record the upsert endpoints return. Open-ended on the wire, so extra fields are kept. */
export interface UpsertedWorkload {
  id: string;
  /** Same as {@link WorkloadSummary.slug}. */
  slug?: string | null;
  /** Same as {@link WorkloadSummary.url}. */
  url?: string;
  name: string;
  [key: string]: unknown;
}

export interface UpsertWorkloadResponse extends UpsertResult {
  workload: UpsertedWorkload;
}

/** Fields for `TemplateService#upsert`. */
export interface UpsertTemplateParams {
  key: string;
  /** The owning workload, by `{ id }` or `{ key }` (`id` wins); flattened to `workload_id` / `workload_key`. */
  workload?: { id: string } | { key: string };
  name?: string;
  reporter?: string;
}

export interface UpsertedTemplate {
  id: string;
  name: string;
  [key: string]: unknown;
}

export interface UpsertTemplateResponse extends UpsertResult {
  template: UpsertedTemplate;
}

/** `article_kind` on the help center endpoints; drives the page's schema.org type server-side. */
export type HelpArticleKind = 'reference' | 'concept' | 'how_to' | 'troubleshooting' | 'faq_answer' | 'release_note';

/** One article in a {@link SearchHelpArticlesResponse}. Bodies are omitted from lists. */
export interface HelpArticleSummary {
  /** URL-safe identifier; also the article's path under `/help`. */
  slug: string;
  title: string;
  /** A short, self-contained answer to the question the article addresses. */
  answer: string | null;
  article_kind: HelpArticleKind;
  tags: string[];
  /** Slug of the section the article belongs to (see {@link HelpCategory}). */
  category: string;
  /** Public HTML page. */
  url: string;
  /** Machine-readable markdown twin of the same page. */
  markdown_url: string;
  reading_time_minutes: number | null;
  /** On a relevance search, the matching passage with `<mark>` tags around matched terms; `null` on a plain listing. */
  search_headline: string | null;
  published_at: string | null;
  /** When the prose last changed. Not bumped by background re-renders. */
  updated_content_at: string | null;
}

// The definition types a toc entry only as `object`; the server sends { id, text, level, children }
// (h3s nested under their h2), but that is not part of the definition, so it stays open-ended here.
/** A heading in an article's table of contents. */
export interface HelpArticleTocEntry {
  [key: string]: unknown;
}

/** A single article from `getHelpArticle`: the summary fields minus `search_headline`, plus the markdown body. */
export interface HelpArticle extends Omit<HelpArticleSummary, 'search_headline'> {
  /** Full markdown source. */
  body: string;
  noindex: boolean;
  toc: HelpArticleTocEntry[];
}

/** A section articles are filed under. */
export interface HelpCategory {
  slug: string;
  name: string;
  description: string;
  /** Where the section's articles are served. */
  url_prefix: '/help' | '/updates';
  /** The only tags the section accepts; `null` means any tag, an empty array means none. */
  allowed_tags: string[] | null;
}

export interface SearchHelpArticlesParams {
  /** Relevance search: quoted phrases, `-exclusions` and `or` are supported. Omit for a full listing. Trimmed; blank is treated as omitted. */
  query?: string;
  /** Restrict to one section by slug (see `listHelpCategories`). Trimmed; blank is treated as omitted. */
  category?: string;
  /** 1-based page number. */
  page?: number;
  /** Page size (server default 25, max 100). */
  perPage?: number;
}

// The endpoint renders a bare array and carries pagination in the X-Page/X-Per-Page/X-Total-Count/
// X-Total-Pages response headers, which HelpCenterDocsService reads into the shared Pagination shape.
export interface SearchHelpArticlesResponse {
  articles: HelpArticleSummary[];
  pagination: Pagination;
}

// A price as the catalog renders it. Per-token costs are decimals; depending on the server's
// serializer they arrive as numbers or as decimal strings, so callers should `Number()` them.
export type ModelCatalogCost = number | string | null;

// One row of GET /api/v2/inference_apis (a model and its pricing). The fields below are the
// documented ones; the index signature keeps any field the server adds later (more cost fields,
// capability lists, ...) rather than dropping it, so those are `unknown` until typed here.
export interface ModelCatalogEntry {
  /** Present on every list row and on the show response: pass it straight to `getModel`. */
  slug: string;
  id?: number;
  source_api: string;
  provider?: string | null;
  model?: string;
  display_name?: string | null;
  model_type?: string | null;
  size_tier?: string | null;
  context_window?: number | null;
  max_output_tokens?: number | null;
  per_input_cost_per_token?: ModelCatalogCost;
  per_output_cost_per_token?: ModelCatalogCost;
  per_cached_input_cost_per_token?: ModelCatalogCost;
  per_cache_creation_input_cost_per_token?: ModelCatalogCost;
  per_cache_creation_5m_input_cost_per_token?: ModelCatalogCost;
  per_cache_creation_1h_input_cost_per_token?: ModelCatalogCost;
  per_cache_storage_cost_per_hour_per_token?: ModelCatalogCost;
  available_for_bakeoff?: boolean;
  capabilities?: string[] | null;
  input_modalities?: string[] | null;
  output_modalities?: string[] | null;
  deprecation_notes?: string | null;
  sources?: string | null;
  created_at?: string | null;
  weights_access?: string | null;
  weights_license?: string | null;
  knowledge_cutoff?: string | null;
  deprecated_at?: string | null;
  updated_at?: string | null;
  [field: string]: unknown;
}

// GET /api/v2/inference_apis/:slug: the list fields plus batch/reasoning costs and the show-only
// records below. Their inner shapes are not stable enough to type field by field, hence `unknown`.
export interface ModelDetail extends ModelCatalogEntry {
  not_human_reviewed?: boolean;
  per_input_cost_batch_per_token?: ModelCatalogCost;
  per_output_cost_batch_per_token?: ModelCatalogCost;
  per_reasoning_output_cost_per_token?: ModelCatalogCost;
  last_change_detected_at?: string | null;
  pricing_tiers?: unknown[];
  edge_model?: unknown;
  downstep_model?: unknown;
  history?: unknown[];
}

// A string, or a list the SDK comma-joins for the wire (`capability=vision,function_calling`).
export type ModelCatalogList = string | string[];

// Filters for searchModels, applied by GET /api/v2/inference_apis. The endpoint is public and
// returns a bare array: there is no pagination. The named fields map to Ransack `q[...]`
// predicates or to plain query keys; anything else goes through `predicates`.
export interface SearchModelsParams {
  /** `q[source_api_eq]`: exact source API, e.g. "openai". */
  sourceApi?: string;
  /** `q[provider_eq]`: exact provider. */
  provider?: string;
  /** `q[model_cont]`: case-insensitive substring of the model name. */
  model?: string;
  /** `q[model_type_eq]`: exact model type. */
  modelType?: string;
  /** `q[s]`: Ransack sort expression, e.g. "per_input_cost asc". */
  sort?: string;
  /** Required capabilities, comma-joined into `capability`. */
  capability?: ModelCatalogList;
  /** Accepted input modalities, comma-joined into `input_modality`. */
  inputModality?: ModelCatalogList;
  /** Produced output modalities, comma-joined into `output_modality`. */
  outputModality?: ModelCatalogList;
  /** `true` returns only bake-off models, `false` only the others; omit for no filter. */
  availableForBakeoff?: boolean;
  /** `false` hides models already retired (one with a future `deprecated_at` is still returned); the server includes them by default. */
  includeDeprecated?: boolean;
  /**
   * Any other Ransack predicate over the ransackable fields (`per_input_cost_lt`, `context_window_gteq`,
   * `weights_access_eq`, ...), each sent as `q[<key>]=<value>`. Named fields win on a clash.
   */
  predicates?: Record<string, string | number | boolean>;
}

// The `step_type` values GET /api/v2/step_templates accepts as a filter; anything else is a 422.
export type StepTemplateType = 'prompt_step' | 'tool_step';

// Filters for listStepTemplates, applied by GET /api/v2/step_templates. There is deliberately no
// `clientId`: the client is always derived from the authenticating API key.
export interface ListStepTemplatesParams {
  /** Case-insensitive substring match against the step template name. */
  search?: string;
  stepType?: StepTemplateType;
  /** Add a `metrics` object to every row. Off by default; when set, the server caps `per` at 25
   *  (`pagination.per_page` reports the size actually applied). */
  includeMetrics?: boolean;
  /** Page number, 1-based. */
  page?: number;
  /** Page size (default 25, max 100 — enforced server-side; `per_page` is accepted on the wire as
   *  an alias but this SDK only sends `per`, same as searchLogs). */
  per?: number;
}

// Options for getStepTemplate. `includeMetrics` defaults to true there, unlike on the list.
export interface GetStepTemplateOptions {
  /** Include `metrics` (default: true). */
  includeMetrics?: boolean;
}

export interface StepTemplateToolStat {
  name: string;
  pct_of_runs: number;
  avg_per_run: number;
}

export interface StepTemplateTurnStats {
  avg: number;
  median: number;
  high: number;
  single_turn_pct: number | null;
}

// One cohort of runs, measured from the invocation onward. The token figures are null (and
// `tokens_available` false) when no run in the cohort has token data.
export interface StepTemplateEfficiencyCohort {
  runs: number;
  avg_turns_after: number;
  avg_tool_calls: number;
  avg_requests: number;
  token_runs: number;
  tokens_available: boolean;
  median_tokens: number | null;
  p90_tokens: number | null;
  tokens_per_tool_call: number | null;
}

export interface StepTemplateEfficiency {
  /** Runs where the user kept typing after the invocation. Null when the cohort has no runs. */
  interactive: StepTemplateEfficiencyCohort | null;
  /** Runs where nobody did. Null when the cohort has no runs. */
  automated: StepTemplateEfficiencyCohort | null;
  all: StepTemplateEfficiencyCohort | null;
  /** Runs with no per-turn snapshot; they are in none of the cohorts. */
  unavailable_runs: number;
}

// The `metrics` object on a step template. It says where data is missing rather than leaving gaps
// to be guessed at: `notes` explains, in plain sentences, each gap that applies.
export interface StepTemplateMetrics {
  total_runs: number;
  /** Null when there is nothing to show. */
  tool_stats: StepTemplateToolStat[] | null;
  /** Null when there is nothing to show. */
  turn_stats: StepTemplateTurnStats | null;
  /** Null for tool steps and for step templates with no recorded runs. */
  efficiency: StepTemplateEfficiency | null;
  notes: string[];
}

// A step template as rendered by GET /api/v2/step_templates and /{id}: a skill or other recurring
// step Coolhand detects in captured agent sessions.
export interface StepTemplate {
  /** Integer primary key, unlike the hashids on logs and templates. */
  id: number;
  name: string;
  /** `prompt_step` matches a user prompt such as a slash command; `tool_step` matches tool usage. */
  step_type: StepTemplateType;
  status: string;
  user_turn_pattern: string | null;
  created_at: string;
  updated_at: string;
  /** Distinct sessions it appeared in. */
  sessions_count: number;
  occurrences_count: number;
  last_seen_at: string | null;
  /** Only with `includeMetrics: true` on the list; present by default on getStepTemplate. */
  metrics?: StepTemplateMetrics;
}

// listStepTemplates' backing endpoint renders a bare array on the wire and always sends the
// X-Page/X-Per-Page/X-Total-Count/X-Total-Pages headers, which StepTemplateService reads into the
// same Pagination shape the other search methods return.
export interface ListStepTemplatesResponse {
  stepTemplates: StepTemplate[];
  pagination: Pagination;
}

// --- Experiments (A/B tests) ---

export type ExperimentStatus = 'running' | 'concluded' | 'cancelled';
export type ExperimentOrigin = 'detected' | 'bakeoff' | 'api' | 'admin' | 'squishling';
export type ExperimentKind = 'model' | 'temperature' | 'provider' | 'mixed' | 'prompt' | 'bakeoff' | 'custom';
export type ExperimentPrimaryMetric =
  | 'correctness_pass_rate' | 'feedback' | 'failures' | 'correctness_score' | 'cost' | 'latency';
export type ExperimentVerdict = 'winner' | 'equivalent' | 'inconclusive';
export type ExperimentArmRole = 'champion' | 'challenger';
export type ExperimentArmType = 'template' | 'metadata_tag' | 'bakeoff_champion' | 'bakeoff_challenger';
export type ExperimentConfidence = 0.9 | 0.95 | 0.99;

export interface ExperimentArm {
  key: string;
  name: string;
  role: ExperimentArmRole;
  arm_type: ExperimentArmType;
  /** Hashid of the template whose traffic is this arm. */
  template_id: string | null;
  /** For an arm scored on tagged logs: declare this on each of its calls (`withContext`). */
  declared: { experiment: { key: string; arm: string } } | null;
}

/**
 * What one metric of {@link ExperimentArmLive} counted. Fields the server adds later are kept, so
 * they reach the caller without an SDK release.
 */
export interface ExperimentLiveStat {
  /** Calls counted: successful ones with a price (cost) or a latency. */
  n: number;
  /** Sum over those calls; `null` when there are none. */
  total: number | null;
  mean: number | null;
  /** Share (0 to 1) of the arm's successful calls that carry the value, so a gap in what was
   *  captured shows here; `null` when there are no successful calls. */
  coverage: number | null;
  [key: string]: unknown;
}

/**
 * An arm's traffic so far, counted from its logs the way the next score will count them. Only the
 * experiment detail carries it, not the list. Fields the server adds later are kept.
 */
export interface ExperimentArmLive {
  /** When this was computed. */
  as_of: string;
  /** Exposures Squishling reported for the arm; `null` unless the experiment comes from
   *  Squishling, and `0` means registered but none received yet. */
  exposures: number | null;
  first_exposure_at: string | null;
  latest_exposure_at: string | null;
  /** The arm's logs as the score counts them: inside the window, or a bakeoff's whole sample. */
  calls: number;
  failures: number;
  cost: ExperimentLiveStat;
  latency_ms: ExperimentLiveStat;
  [key: string]: unknown;
}

/** An arm as the experiment detail returns it. */
export interface ExperimentDetailArm extends ExperimentArm {
  live: ExperimentArmLive;
}

/** One experiment as {@link ListExperimentsResponse} lists it. Timestamps are ISO 8601 UTC. */
export interface ExperimentSummary {
  /** Experiment hashid. */
  id: string;
  key: string;
  name: string;
  hypothesis: string | null;
  kind: ExperimentKind;
  origin: ExperimentOrigin;
  status: ExperimentStatus;
  primary_metric: ExperimentPrimaryMetric;
  workload_id: string | null;
  started_at: string;
  evaluate_at: string;
  ended_at: string | null;
  evaluated_at: string | null;
  verdict: ExperimentVerdict | null;
  recommended_arm_key: string | null;
  arms: ExperimentArm[];
  /** Fields the server adds later are kept, so they reach the caller without an SDK release. */
  [key: string]: unknown;
}

/** One challenger of a Squishling experiment, per fingerprint. */
export interface ExperimentRevision {
  fingerprint: string;
  status: ExperimentStatus;
  /** The challenger's latest share of traffic. */
  traffic_percent: number | null;
  /** The first registration's `sent_at`; `null` until one arrives. */
  registered_at: string | null;
  ended_at: string | null;
}

/**
 * One arm's score on one metric. Fields the server adds later are kept, so they reach the caller
 * without an SDK release.
 */
export interface ExperimentArmScore {
  /** Requests (or votes, or evals) the arm was scored on. */
  n: number;
  /** The arm's rate or mean; `null` when `n` is 0. */
  value: number | null;
  /** `value` minus the champion's; `null` for the champion. */
  delta: number | null;
  /** z-score against the champion; `null` for the champion or untested. */
  z: number | null;
  /** The highest confidence level `z` reaches, or `null`. */
  confidence: ExperimentConfidence | null;
  /** Simulated probability this arm is the best; `null` until every arm has data. */
  p_winner: number | null;
  /** Why the difference wasn't tested: `needs_participants`, `needs_conversions` or `no_variance`. */
  note: string | null;
  [key: string]: unknown;
}

/** A score on a rate metric (`correctness_pass_rate`, `feedback`, `failures`). */
export interface ExperimentRateScore extends ExperimentArmScore {
  /** How many of `n` counted. */
  conversions: number;
}

/** A score on an average metric (`correctness_score`, `cost`, `latency`). */
export interface ExperimentAverageScore extends ExperimentArmScore {
  mean: number | null;
  /** Sample standard deviation. */
  stddev: number | null;
}

/** Every metric of an evaluation, each a map of arm key to that arm's score. */
export interface ExperimentResultMetrics {
  /** Higher is better. */
  correctness_pass_rate: Record<string, ExperimentRateScore>;
  /** Share of feedback that is positive, higher is better. */
  feedback: Record<string, ExperimentRateScore>;
  /** Failure rate, lower is better. */
  failures: Record<string, ExperimentRateScore>;
  /** Average correctness score, higher is better. */
  correctness_score: Record<string, ExperimentAverageScore>;
  /** Average cost per request, lower is better. */
  cost: Record<string, ExperimentAverageScore>;
  /** Average latency (ms), lower is better. */
  latency: Record<string, ExperimentAverageScore>;
  /** A metric the server adds later. */
  [metric: string]: Record<string, ExperimentArmScore> | undefined;
}

/**
 * An experiment's last evaluation. The server sends `{}` until the first one has run, so `window`
 * and `metrics` are absent until then. Fields the server adds later are kept.
 */
export interface ExperimentResult {
  /** The traffic it scored. */
  window?: { from: string; to: string };
  metrics?: ExperimentResultMetrics;
  [key: string]: unknown;
}

/** A single experiment with its last evaluation. */
export interface ExperimentDetail extends ExperimentSummary {
  arms: ExperimentDetailArm[];
  result: ExperimentResult;
  /** Oldest first; empty for experiments Squishling did not report. */
  revisions: ExperimentRevision[];
}

/**
 * Whether an experiment, and each of its fingerprints, should still run: what
 * `GET /api/v2/experiments/by_key/{key}` returns for the ingest key, and a subset of
 * {@link ExperimentDetail}, so it is read the same whichever key the SDK holds.
 */
export interface ExperimentStatusInfo {
  key: string;
  status: ExperimentStatus;
  started_at: string;
  evaluate_at: string;
  ended_at: string | null;
  /** Frozen, like the object itself: the cached answer is shared by every caller. */
  readonly revisions: readonly ExperimentRevision[];
}

/** Filters for `ExperimentService#listExperiments`. An unknown enum value is a `422`. */
export interface ListExperimentsParams {
  status?: ExperimentStatus;
  origin?: ExperimentOrigin;
  kind?: ExperimentKind;
  /** Workload hashid. */
  workloadId?: string;
  /** Case-insensitive substring match against the key or name; blank is ignored. */
  q?: string;
  page?: number;
  /** At most 100 (default 25). */
  per?: number;
}

export interface ListExperimentsResponse {
  experiments: ExperimentSummary[];
  pagination: Pagination;
}

export interface RegisterExperimentArm {
  key: string;
  role: ExperimentArmRole;
  name?: string;
  /** Score this arm on a template's traffic, by hashid or by `template_external_key`. */
  template_id?: string;
  template_external_key?: string;
}

/** Body of `POST /api/v2/experiments`, sent as `{ experiment: ... }`. */
export interface RegisterExperimentParams {
  /** Letters, digits and `_.:#/?!-`, at most 255 characters, not starting with `auto-`. */
  key: string;
  name: string;
  evaluate_at: TimeBound;
  /** 2-10 arms, exactly one `champion`. */
  arms: RegisterExperimentArm[];
  /** At most 2000 characters. */
  hypothesis?: string;
  /** Default `custom`. */
  kind?: Exclude<ExperimentKind, 'bakeoff'>;
  /** Default `correctness_pass_rate`. */
  primary_metric?: ExperimentPrimaryMetric;
  /** Default: now. */
  started_at?: TimeBound;
  /** Workload hashid. */
  workload_id?: string;
}

/** Body of `PATCH /api/v2/experiments/{id}`. Only the fields given are sent. */
export interface UpdateExperimentParams {
  name?: string;
  hypothesis?: string;
  primary_metric?: ExperimentPrimaryMetric;
  evaluate_at?: TimeBound;
  /** End a running experiment; a concluded or cancelled one can't be reopened. */
  status?: Exclude<ExperimentStatus, 'running'>;
}

// Squishling's experiment reports, sent through `coolhand.experiments` to
// `POST /api/v2/experiment_events` exactly as given. Field rules are in the API definition.

/** Sent the first time a process reports an exposure at a fingerprint and `traffic_percent`. */
export interface ExperimentRegisteredEvent {
  type: 'experiment.registered';
  experiment_key: string;
  name?: string;
  /** The declared workload key. */
  workload?: string;
  fingerprint: string;
  hypothesis: { text: string; lowers?: string[]; raises?: string[]; holds?: string[] };
  /** `starts_at` null or absent: the first registration or exposure. */
  window: { starts_at?: string | null; ends_at: string };
  unit?: { kind?: 'call' | 'input' | 'rule'; name?: string };
  traffic_percent: number;
  // `settings` is the challenger's own configuration, whatever Squishling changed.
  challenger: { changed?: string[]; settings?: Record<string, unknown> };
  squawk_on_end?: boolean;
  squishling_version?: string;
  sent_at: string;
}

/** One exposed call, on either arm. */
export interface ExperimentExposureEvent {
  type: 'experiment.exposure';
  experiment_key: string;
  fingerprint: string;
  arm: string;
  /** 0-9999. */
  unit_bucket: number;
  traffic_percent: number;
  call_id: string;
  /** The `client_unique_id`s of the call's logs; at most 100. */
  request_ids?: string[];
  accepted_request_id?: string | null;
  occurred_at: string;
  // Up to 8KB of Squishling's per-call facts (`squished`, `tokens`, `latency_ms`, ...).
  facts?: Record<string, unknown>;
}

/** Sent the first time a process finds the experiment's window closed. */
export interface ExperimentEndedEvent {
  type: 'experiment.ended';
  experiment_key: string;
  fingerprint: string;
  ended_at: string;
  noticed_at?: string;
}

export type ExperimentEvent = ExperimentRegisteredEvent | ExperimentExposureEvent | ExperimentEndedEvent;

/** The server's verdict on one event of a batch, in the batch's order. */
export interface ExperimentEventResult {
  index: number;
  /** `null` when the event had no known type. */
  type: ExperimentEvent['type'] | null;
  /** `duplicate`: already stored, nothing changed. */
  status: 'accepted' | 'duplicate' | 'rejected';
  /** For a rejected event: field => messages. */
  errors: Record<string, string[]> | null;
}

// --- Squishling apprentice comparison ---

/** How one apprentice call turned out, judged from what people did with the Ruby answer. */
export type ApprenticeComparisonCategory =
  | 'both_right'
  | 'apprentice_right'
  | 'champion_right'
  | 'both_wrong'
  | 'weak_negative'
  | 'unresolved_disagreement'
  | 'agreement_unlabelled';

/** `insufficient_data` until `comparison.decisive` reaches `comparison.min_decisive`. */
export type ApprenticeComparisonVerdict = 'insufficient_data' | 'no_difference' | 'apprentice_better' | 'champion_better';

/** Filters for `ApprenticeComparisonService#getApprenticeComparison`. An unknown `category` or `workloadId` is a `422`. */
export interface ApprenticeComparisonParams {
  /** Workload hashid. */
  workloadId?: string;
  /** Start of the window. A `Date` is sent as ISO8601 UTC. Default: 30 days before `until`. */
  since?: TimeBound;
  /** End of the window. Default: now. Must be after `since`, at most 180 days later. */
  until?: TimeBound;
  /** Only list `examples` with this outcome; `summary` is unaffected. `unresolved_disagreement` examples come highest `apprentice_confidence` first, the rest newest first. */
  category?: ApprenticeComparisonCategory;
  /** The answer field that is compared. Default: the first field ending in `_id`. */
  answerKey?: string;
  /** Page of `examples`. */
  page?: number;
  /** Examples per page; at most 100 (default 25). Sent as `per`. */
  per?: number;
}

/** The paired exact sign test over calls where the two answers differed and a person's action showed who was right. */
export interface ApprenticeComparisonResult {
  apprentice_right: number;
  champion_right: number;
  /** Wording-based evidence that the apprentice was right; reported but not part of the test. */
  legacy_apprentice_right: number;
  /** `apprentice_right + champion_right`. */
  decisive: number;
  min_decisive: number;
  p_value: number;
  verdict: ApprenticeComparisonVerdict;
}

export interface ApprenticeComparisonSummary {
  /** The answer field compared, or `null` when no call carried one. */
  answer_key: string | null;
  /** ISO 8601 UTC. */
  window: { from: string; to: string };
  calls: number;
  /** Calls whose answer lacks `answer_key`, so can't be compared. */
  calls_without_answer_key: number;
  agreement_rate: number | null;
  disagreements: number;
  /** The share of disagreements a person's action settled. */
  label_coverage: number | null;
  /** The server's call cap was hit, so `summary` covers only the newest calls in the window. */
  truncated: boolean;
  /** Calls per {@link ApprenticeComparisonCategory}. */
  counts: Record<string, number>;
  comparison: ApprenticeComparisonResult;
  // The API definition leaves both breakdowns open-ended (`additionalProperties: true`).
  by_champion_answer: Record<string, unknown>;
  by_apprentice_confidence: Record<string, unknown>;
}

/** One apprentice call. */
export interface ApprenticeComparisonExample {
  /** Request log hashid. */
  log_id: string;
  call_id: string;
  /** ISO 8601 UTC. */
  created_at: string;
  category: ApprenticeComparisonCategory;
  agree: boolean;
  apprentice_answer: string | null;
  champion_answer: string | null;
  apprentice_confidence: number | null;
  /** The answer a person chose, when their action showed one. */
  human_answer: string | null;
  evidence: 'structured' | 'legacy' | null;
  /** Feedback hashid. */
  human_feedback_id: string | null;
}

export interface ApprenticeComparisonResponse {
  summary: ApprenticeComparisonSummary;
  /** One page of calls; `summary` is not paginated. */
  examples: ApprenticeComparisonExample[];
  /** Read from the `X-Page`/`X-Per-Page`/`X-Total-Count`/`X-Total-Pages` headers, which count `examples`. */
  pagination: Pagination;
}
