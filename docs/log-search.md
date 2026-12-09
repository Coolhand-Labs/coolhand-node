# Reading Logs (Search + Get Content)

`searchLogs()`, `getLogContent()` and `failureSummary()` read back logs previously submitted via `logRequest()` or
automatic monitoring.

**Auth:** all three require your **private** API key, passed as `apiKey` in the `Coolhand`
constructor. The public key used for `logRequest`/`createFeedback` will 401 on these endpoints —
construct a separate `Coolhand` instance with the private key if your process also logs with the
public key.

**IDs:** `getLogContent(logId)` and `searchLogs`' `templateId` filter expect **hashids** — the
`id`/`template_id` strings you get back from a `searchLogs` result. `logRequest()`'s response `id`
is the same hashid, on the same blueprint, that `searchLogs`/`getLogContent` return — the backend
switched to always returning hashids (never the raw integer PK) as part of `#1096` below.
`CoolhandLogResponse.id` remains typed `number | string` for backward compatibility with older
backend deployments that may still return the raw integer.
`workloadId` is also a hashid, but one that doesn't come back from a log result — get it from the
app UI. (Not from a feedback record's `workload_id` — despite that field's name and its own doc
comment, `LLMRequestLogFeedbackResponse`/`Summary.workload_id` are the raw integer database ID, not
a hashid; passing that value here 422s.)

**Status:** this entire read surface is implemented against
[Coolhand-Labs/coolhand#1096](https://github.com/Coolhand-Labs/coolhand/pull/1096), which has
shipped to production. Notable behavior from that change:
- `getLogContent` is backed by a dedicated `GET /api/v2/llm_request_logs/{id}` `show` route.
- `searchLogs`' named filters below are applied server-side, on top of the endpoint's own
  Ransack-backed search.
- Each result includes `model`, `source_api_result`, `template_id`, `template_name`, the
  token/latency fields, and (with `includePrompts`) the prompt fields, in addition to
  `id`/`collector`/`source_api`/`created_at`/`updated_at`.
- `index` is scoped to client-generated logs only (excludes internally-generated records, e.g.
  evals).
- 422s on invalid input (an unknown `templateId`/`workloadId`, a non-positive `daysBack`/
  `maxChars`, or an invalid `section`) are live.

## `searchLogs(params)`

```typescript
import { Coolhand } from 'coolhand-node';

const coolhand = new Coolhand({ apiKey: 'your-private-api-key' });

const { logs, pagination } = await coolhand.searchLogs({
  model: 'gpt-4',
  sourceApiResult: 'failed',
  daysBack: 7,
  page: 1,
  per: 25
});
```

### Parameters

`params: SearchLogsParams` is mostly a bag of dedicated named filters — not raw Ransack
predicates like `FeedbackService#searchFeedback` — since several of these need joins, hashid
decoding, or a substring match that don't fit a Ransack allowlist. They're applied **on top of**
the endpoint's own Ransack-backed search, not in place of it; `sort` below reaches that directly:

| Field | Type | Description |
|---|---|---|
| `templateId` | `string` | Filter by template hashid |
| `workloadId` | `string` | Filter by workload hashid (matches all templates in that workload) |
| `systemPromptContains` | `string` | Case-insensitive substring match against the system prompt |
| `userPromptContains` | `string` | Case-insensitive substring match against the user prompt |
| `errorContains` | `string` | Case-insensitive substring match against the failed request's error text. Pass a `failureSummary()` `error_pattern` here to list the logs behind that pattern |
| `model` | `string` | Filter by model name (e.g. `"gpt-4o"`, `"claude-3-5-sonnet"`) |
| `sourceApi` | `string` | Filter by source API (e.g. `"openai"`, `"anthropic"`, `"vertex"`) |
| `sourceApiResult` | `string` | Filter by result status: `success`, `failed`, `operational`, `unsupported_api`, or `ingest_error`. Applied as a plain equality filter — a log with a `null` result (also generally "successful") won't match `sourceApiResult: 'success'`. Not related to `unmatchedOnly`, which filters on template assignment, not result status |
| `sourceApplication` | `string` | Exact match against `source_application` |
| `projectPath` | `string` | Exact match against `metadata.project_path` |
| `experimentKey` | `string` | Only logs tagged into this A/B test (`metadata.coolhand_declared.experiment_key`) |
| `experimentArm` | `string` | Only logs tagged into this experiment arm (`metadata.coolhand_declared.arm`). Without `experimentKey` it matches that arm in every experiment |
| `unmatchedOnly` | `boolean` | Only return logs with no assigned template |
| `daysBack` | `number` | Limit to logs created in the last N days. Unrestricted when omitted — there's no implicit default. A non-positive value (e.g. `0`) is rejected with a 422, not treated as "unrestricted". Ignored when `since` or `until` is given |
| `since` | `Date \| string` | Lower bound (inclusive) on `created_at`. A `Date` is sent as ISO8601 UTC; a string is sent as-is (no offset means UTC, a date alone is midnight UTC). A `+hh:mm` offset is URL-encoded for you. Malformed, or not before `until`: `422` |
| `until` | `Date \| string` | Upper bound (exclusive) on `created_at`. Same formats as `since` |
| `minCost` | `number` | Only logs whose per-log `cost` (USD) is at least this. Logs that can't be priced (`cost` is `null`) are excluded. Negative or non-numeric: `422` |
| `order` | `'cost_desc'` | Sort by per-log `cost`, highest first, replacing `sort`. Priceable logs only. Any other value: `422` |
| `includePrompts` | `boolean` | Include `system_prompt`/`user_prompt` (truncated to 500 chars) on each result |
| `sort` | `string` | Ransack sort expression, e.g. `"created_at desc"` — sent as `q[s]`. Defaults to newest-first (`id desc`) when omitted |
| `page` | `number` | Page number. Must be a positive integer — the backend's pagination gem raises on `0`, negative, or non-integer values, rejected with a generic 500, not a 422 |
| `per` | `number` | Page size (default 25, max 100 — enforced server-side) |
| `includeTotal` | `boolean` | Ask the backend to compute exact `total_count`/`total_pages` instead of the lower-bound estimate below. Costs a `COUNT(*)` on the backend, so it's opt-in — omit it (default) for high-frequency polling |

`sort` is the only raw Ransack passthrough this method exposes — other `q[...]` predicates the
endpoint's underlying search may accept aren't reachable through `searchLogs`.

### Return value

`Promise<SearchLogsResponse>` — `{ logs, pagination }`:

```typescript
{
  logs: [
    {
      id: 'abc123',              // hashid
      collector: 'coolhand-node-0.10.0-manual',
      source_api: 'openai',
      source_api_result: 'success',
      model: 'gpt-4',
      template_id: null,         // hashid, or null when unmatched
      template_name: null,
      input_tokens: 100,
      output_tokens: 50,
      latency_ms: 250,
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
      source_application: null,
      metadata: {},
      ingest_evidence: {},
      cost: 0.0042               // USD; null when the log has no tokens or its model has no pricing
      // system_prompt/user_prompt only present when includePrompts was set
    }
  ],
  pagination: {
    current_page: 1,
    per_page: 25,
    total_count: 1,
    total_pages: 1,
    has_next_page: false,
    has_prev_page: false
  }
}
```

`cost` is priced by the same SQL as the dashboard, so tiered pricing, cached-token discounts and
reasoning tokens are applied and the numbers match it. Log cost reports are typically
`searchLogs({ since, until, minCost, order: 'cost_desc' })`: the most expensive requests in a window.

The backing endpoint renders `logs` as a bare array on the wire; `searchLogs` reads `pagination`
off `X-Total-Count`/`X-Page`/`X-Per-Page`/`X-Total-Pages` response headers (from
[Coolhand-Labs/coolhand#1096](https://github.com/Coolhand-Labs/coolhand/pull/1096), live in
production) and assembles the same field names/shape/semantics `searchFeedback` embeds in its
body — both endpoints paginate via `will_paginate` server-side (`ActiveRecord::Relation#page`/
`#previous_page`/`#next_page`), so `has_prev_page`/`has_next_page` mean exactly the same thing on
both methods. Those `X-Total-*` headers are only present when `includeTotal: true` is passed
(see below) — without it, `pagination` is derived from `logs`/the requested `page`/`per` instead:

- If `logs` is non-empty, `total_count`/`total_pages` are a **lower-bound estimate** — every prior
  page assumed full, plus this page's actual count (e.g. a single result on `page: 3, per: 10`
  reports `total_count: 21`, not `1`). This bound holds regardless of how large `page` is, since
  offset-based pagination can only return rows if that many precede them.
- If `logs` is empty, `total_count`/`total_pages` are both `0` — an empty page proves the opposite
  (that `page` is at or past the end, or nothing matched), so extrapolating from `page` here would
  fabricate a total, not estimate a real lower bound.
- `has_next_page` is `logs.length >= per` (a full page might not be the last one — costs one extra,
  empty request in the worst case, never drops real results) and `has_prev_page` is simply
  `page > 1`, both independent of the `total_count`/`total_pages` estimate above — `page > 1` is
  exactly what `will_paginate`'s `previous_page.present?` reduces to, with no out-of-range check
  on either side.

Pass `includeTotal: true` to opt into the real `X-Total-Count`/`X-Total-Pages`-backed values
instead of the estimate above — `searchLogs` already prefers those headers whenever present, so no
other code changes are needed on your end. Leave it unset for high-frequency polling, since it
costs a `COUNT(*)` per request on the backend.

## `getLogContent(logId, opts)`

```typescript
const content = await coolhand.getLogContent('abc123'); // the hashid from a search result's `id`
console.log(content.system_prompt, content.user_prompt, content.output);

// Large logs: fetch just the end of each field, or search within them instead
await coolhand.getLogContent('abc123', { section: 'end', maxChars: 2000 });
await coolhand.getLogContent('abc123', { searchQuery: 'timeout' }); // mutually exclusive with section/maxChars
```

### Options

| Field | Type | Description |
|---|---|---|
| `section` | `'full' \| 'beginning' \| 'end'` | Which part of each content field to return (default: `full`). Only takes effect together with `maxChars` — without it, the server returns the entire field regardless of `section` |
| `maxChars` | `number` | Max characters per content field — slices from the start, or the requested `section`. A non-positive value is rejected with a 422 |
| `searchQuery` | `string` | Returns up to 5 matching snippets per field with surrounding context instead of raw content. Mutually exclusive with `section`/`maxChars` — `GetLogContentOptions` is a discriminated union, so TypeScript rejects passing both. Must be non-blank — `getLogContent` throws client-side on `''`/whitespace-only rather than silently falling through to the content shape (which is what the backend does with a blank query) |
| `includeThinking` | `boolean` | Include `thinking_response` (an array of thinking blocks, not a single string) in the result (default: false) |
| `includeTurnMetrics` | `boolean` | Include `turn_metrics`, the per-turn breakdown of a captured agent session (default: false). See below |

A `searchQuery` you don't know is present at compile time (e.g. typed `string | undefined`) can
still be passed straight through — a third, catch-all overload accepts the full
`GetLogContentOptions` union — but the call then resolves to the general `LlmRequestLogContent`
union rather than one of the two more specific overloads, so narrow the result with
`'matches' in result` before reading fields off it:

```typescript
const result = await coolhand.getLogContent('abc123', { searchQuery });

if ('matches' in result) {
  console.log(result.matches, result.search_query);
} else {
  console.log(result.system_prompt, result.user_prompt, result.output);
}
```

### Return value

`Promise<LlmRequestLogContent>`. When `searchQuery` wasn't passed, the result includes the
content fields directly (sliced if `section`/`maxChars` were given, with `truncated`/
`total_chars` set on a partial fetch):

```typescript
{
  id: 'abc123', url: '/c/.../llm_request_logs/abc123', model: 'gpt-4', source_api: 'openai',
  template_id: null, template_name: null, input_tokens: 100, output_tokens: 50, latency_ms: 250,
  cost: 0.0042,
  cost_breakdown: { total_cost: 0.0042, input_cost: 0.003, output_cost: 0.0012, cached_input_cost: 0,
                    cache_creation_input_cost: 0, reasoning_output_cost: 0 }, // null when unpriceable
  created_at: '2026-01-01T00:00:00Z',
  system_prompt: '...', user_prompt: '...', output: '...',
  truncated: true, total_chars: { system_prompt: 12000, user_prompt: 400, output: 900 },
  thinking_response: ['...'],  // only present when includeThinking was set; an array, not a string
  turn_metrics: [...]          // only present when includeTurnMetrics was set; see below
}
```

`turn_metrics` has one entry per user message of a captured agent session:
`{ index, human, started_at, ended_at, assistant_requests, tool_calls, input_tokens, output_tokens,
cache_read_tokens, cache_creation_tokens }` (the timestamps and token counts are nullable). It is
`null` for a log that is not a captured session, and the key is omitted entirely unless you ask for
it. It holds no content, so it is still returned after the content scrub.

When `searchQuery` was passed, `matches`/`search_query` replace the content fields:

```typescript
{
  id: 'abc123', /* ...same base fields... */
  search_query: 'timeout',
  matches: { system_prompt: [], user_prompt: ['...timeout...'], output: [] }
}
```

## `failureSummary(params)`

```typescript
const summary = await coolhand.failureSummary({ daysBack: 30 });

for (const pattern of summary.error_breakdown) {
  console.log(pattern.category, pattern.count, pattern.error_pattern);
}

// The logs behind the most frequent pattern
const top = summary.error_breakdown[0];
const { logs } = top ? await coolhand.searchLogs({ errorContains: top.error_pattern }) : { logs: [] };
```

Rolls this client's recent failed requests up by error pattern (error text and `source_api`) and
by template, and sorts each pattern into whose problem it is. Requires your **private** API key.
Failures inside a confirmed provider outage are left out and counted in
`provider_outage_excluded_count`. Only directly-collected logs whose content has not been removed
by retention are counted.

| Field | Type | Description |
|---|---|---|
| `daysBack` | `number` | Lookback in days. Server default 7, max 36500. Zero or negative: `422` |

`Promise<FailureSummaryResponse>` — a single object, not paginated:

```typescript
{
  client_id: 'abc123',
  client_name: 'Acme',
  days_analyzed: 7,
  total_failed_count: 12,
  provider_outage_excluded_count: 0,
  error_breakdown: [          // the 50 most frequent patterns
    {
      error_pattern: 'Rate limit exceeded',
      source_api: 'openai',   // or null
      count: 9,
      first_seen_at: '2026-10-01T00:00:00Z',
      last_seen_at: '2026-10-02T00:00:00Z',
      category: 'rate_limit', // client_error | rate_limit | server_error | provider_error | relayed_upstream
      example_error_details: '...',
      example_log_ids: ['abc123'],   // up to 3
      example_log_urls: ['/c/.../llm_request_logs/abc123']
    }
  ],
  by_template: [
    { template_id: null, template_name: 'Unmatched', failed_count: 3, error_patterns: [], example_log_ids: [], example_log_urls: [] }
  ],
  actionable_summary: { client_fixable_count: 9, server_side_count: 3 }
}
```

The totals and `actionable_summary` count every pattern, not just the 50 in `error_breakdown`. Each
`by_template[].error_patterns` item is typed as an open object; the API definition does not fix its
keys, and today it is `{ category, count, error, source_api }`. A `504` means the summary took too
long: retry with a smaller `daysBack`.

## Errors

All three methods throw an `HttpError` (exported from `coolhand-node`) on a non-2xx response, with the
HTTP status attached to the `status` property, so callers can branch on it (e.g. 401 →
re-authenticate, 404 → unknown ID) without parsing the message string. `searchLogs`/`getLogContent`/
`failureSummary` also 422 on invalid input: an unknown `templateId`/`workloadId`, a non-positive `daysBack`/
`maxChars`, or an invalid `section`.

```typescript
import { Coolhand, HttpError } from 'coolhand-node';

try {
  await coolhand.getLogContent('does-not-exist');
} catch (err) {
  if (err instanceof HttpError && err.status === 404) {
    // handle not found
  }
  throw err;
}
```

Network failures, non-JSON response bodies, and a blank/whitespace-only or dot-segment (`.`/`..`)
`logId`, or a blank/whitespace-only `searchQuery` (all rejected client-side before the request is
made) throw a plain `Error` without a `status` property.
