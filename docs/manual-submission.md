# Manual Submission API

`logRequest()` lets you submit a captured LLM request/response that did not flow through automatic monitoring — for example, a CLI tool replaying locally-saved session turns.

## Usage

```typescript
import { Coolhand } from 'coolhand-node';

const coolhand = new Coolhand({
  apiKey: 'your-api-key'
});

const result = await coolhand.logRequest(rawRequest, {
  collector: 'my-cli/1.0.0', // optional: overrides the default SDK collector string
  metadata: { project_path: '/Users/me/my-project' } // optional: free-form, echoed back on the response
});

// result is CoolhandLogResponse | null
// null is returned on submission failure, in dry-run mode, or when using
// the HTTPS fallback path (Node.js < 18, where the response body is not parsed)
console.log(result?.id); // Coolhand log ID assigned by the API
```

## Parameters

**`rawRequest: CoolhandCallData`** — the captured request/response payload. Fields:

| Field | Type | Description |
|---|---|---|
| `id` | `number` | Local sequence ID for the call |
| `timestamp` | `string` | ISO 8601 capture time |
| `method` | `string` | HTTP method (`POST`, `GET`, …) |
| `url` | `string` | Full request URL |
| `headers` | `object` | Request headers |
| `request_body` | `object \| null` | Parsed request body |
| `response_body` | `object \| null` | Parsed response body |
| `response_headers` | `object \| null` | Response headers |
| `status_code` | `number` | HTTP status code |
| `protocol` | `string` | Protocol identifier (e.g. `claudecode`) |
| `duration_ms?` | `number` | Milliseconds from request start to response complete (to the end of the stream for streamed responses), from your own monotonic timer. The backend stores it as the log's latency for providers that don't report their own; omit it if you didn't measure it. The automatic interceptors set it for you |
| `stream_incomplete?` | `true` | Set only when a streamed response was cut off and `response_body` holds what was received. Omit it otherwise (a strict `true` is the only value the backend acts on). See [Abandoned streams](./global-monitoring.md#abandoned-streams-stream_incomplete) |

**`options.collector?: string`** — overrides the default SDK collector string (e.g. `'coolhand-cli/claude-code'`). When omitted, the SDK derives the collector from the package name and version.

**`options.metadata?: Record<string, unknown>`** — a free-form object attached to the log. The one convention the backend cares about is a `project_path` key (e.g. `{ project_path: '/Users/me/my-project' }`); anything else you include is stored and echoed back as-is. Omit it entirely to leave the field unset.

## Redaction

`logRequest()` redacts credentials in `rawRequest` before anything is sent, using the same rules as the automatic interceptors. This also applies to what `dryRun` and `debug` print, so raw captured data never reaches the console or Coolhand unredacted:

- **Headers** (`headers` and `response_headers`): credential-bearing headers such as `Authorization`, `x-api-key`, `Cookie` and `Set-Cookie` become `[REDACTED]`. Header names are lowercased and repeated values are joined, as for intercepted calls.
- **URL** (`url`): sensitive query parameters (`key`, `api_key`, `token`, `signature`, ...) become `[REDACTED]` (percent-encoded as `%5BREDACTED%5D` in the URL string) and any `user:password@` userinfo is removed. URLs with no secret in them, such as `claudecode://session/...`, pass through unchanged; relative URLs have their query string redacted the same way.
- **Bodies** (`request_body` and `response_body`): credential fields such as `api_key`, `password`, `client_secret` and MCP `authorization_token` are redacted, as are credential-bearing form-encoded and multipart fields in string bodies. If a body cannot be sanitized it is dropped (`null`) rather than sent as is, and a body that cannot be serialized to JSON (a circular reference or a `BigInt`) makes the whole `logRequest()` call resolve to `null` without sending anything.

Everything else (`id`, `timestamp`, `method`, `status_code`, `protocol`, `duration_ms`, message content, ...) is sent as you provided it, as are any extra properties on `rawRequest` and `options.metadata`, so keep credentials out of those. A `headers` or `response_headers` value that is not an object is dropped (`headers` becomes `{}`, `response_headers` becomes `null`). Your `rawRequest` object is never modified; redaction is applied to a copy. Redaction is key-name based, so a secret embedded in free-form message text is not detected. Only the query string of a URL is redacted, not its `#fragment`, so do not submit URLs whose fragment carries a token (for example an OAuth implicit-flow redirect).

## Return value

`Promise<CoolhandLogResponse | null>` — resolves to the API response on success, or `null` when:
- the submission failed (network error or non-2xx response)
- `dryRun` mode is enabled
- the request was sent via the HTTPS fallback (Node.js < 18, where the response body is not parsed)
