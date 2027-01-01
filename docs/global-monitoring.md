# Universal Global Monitoring

Coolhand's **Global Monitoring** feature automatically logs ALL AI API calls across your entire Node.js application without requiring any code changes to your existing services or libraries. It works by patching core Node.js HTTP modules at the runtime level.

## 🌐 How Universal Monitoring Works

### Core Concept

Global monitoring operates at the **Node.js runtime level** by intercepting HTTP requests before they reach any framework or library code:

```
┌─────────────────┐    ┌──────────────────┐    ┌─────────────────┐
│   Your Code     │───▶│ Global Monitor   │───▶│  Node.js HTTP   │
│ (ChatOpenAI,    │    │ (Intercepts &    │    │  (https, http,  │
│  LangChain,     │    │  Logs AI APIs)   │    │   fetch)        │
│  Custom HTTP)   │    │                  │    │                 │
└─────────────────┘    └──────────────────┘    └─────────────────┘
```

### Response Stream Handling (http/https)

For intercepted `http.request()`/`https.request()` calls, the response object your callback receives is **not** the raw `http.IncomingMessage` — it's an independent stream (`PassThrough`) whose `IncomingMessage` fields (`statusCode`, `statusMessage`, `headers`, `headersDistinct`, `rawHeaders`, `httpVersion`, `httpVersionMajor`, `httpVersionMinor`, `method`, `url`, `req`, `socket`, `connection`, `trailers`, `trailersDistinct`, `rawTrailers`, `complete`, `aborted`) are read live from the real response (so `complete` and `trailers` reflect the end of the response rather than a snapshot; assigning to one overrides it on the stream only). It also has a `setTimeout()` shim that delegates to the real response. This exists because a raw Node `Readable` can only have one true consumer — if the interceptor read the response directly (to capture the body for logging) before your code did, a callback that consumes the response asynchronously (`await` before `res.on('data', ...)`, or a deferred `.pipe()`) would receive nothing. The independent stream sidesteps that entirely: it buffers correctly no matter when your code reads it.

In practice this is transparent for the vast majority of code — `res.on('data'/'end'/'aborted'/'timeout', ...)`, `.pipe()`, and `.destroy()` (which still aborts the real underlying response) all behave as expected. Two differences: `res instanceof http.IncomingMessage` is `false` for this stream, and `res.setTimeout(ms).on('data', ...)`-style chaining returns the tee rather than the real response (intentionally — returning the real response there would silently reintroduce the race this section describes). If any code you monitor relies on the `instanceof` check rather than duck-typing, account for it.

**Not covered**: this only applies when the response is delivered via the callback argument to `http.request()`/`https.request()`. Code that instead does `const req = https.request(options); req.on('response', handler)` still receives the raw `res` directly from Node, bypassing the tee — `handler` remains exposed to the original starvation bug if it consumes the response asynchronously. The callback form is by far the more common pattern and is what this fix targets; if you monitor code using the `req.on('response', ...)` form, be aware it isn't covered yet.

`fetch()` interception is unaffected by that race — the body is captured as your code reads it. The `Response` you receive is a thin wrapper (same status, headers, `url`, `redirected` and `type`) around a pull-driven stream, rather than a `response.clone()` tee: nothing is buffered ahead of your reads, and cancelling the body (e.g. aborting an SSE stream) cancels the underlying download. The request is logged once your code finishes reading or cancels the body. If your code stops asking for data for 30 seconds (including never reading it, e.g. a status-only `if (!res.ok)` check), the request is logged with the body read so far (empty if none) and the body stays usable. Bodies that did not reach their end are flagged, see [Abandoned streams](#abandoned-streams-stream_incomplete). Default readers, async iteration, `pipeTo()` and `.text()`/`.json()` all work; BYOB readers (`getReader({ mode: 'byob' })`) are not supported on the wrapped body.

### Abandoned streams (`stream_incomplete`)

A streamed response your code stops reading before it ends (a `break` out of `for await`, `reader.cancel()`, an `AbortController` abort, `res.destroy()`, a dropped connection, or an SDK that stops at `data: [DONE]` without draining the stream) is logged with whatever had arrived, and `raw_request.stream_incomplete: true`. A response that ends normally is sent without the field. The backend then nulls latency, and nulls token counts unless the provider's final usage event is in the captured body; the SDK never computes tokens, cost or latency for a partial body.

| Path | Marked `stream_incomplete: true` when |
|---|---|
| `fetch` | the body was cancelled, the stream errored (abort, reset), or the capture was finalized early (no read for 30 seconds, or the process is exiting) before the source reached its end |
| `http`/`https` | `res` emitted `aborted` or `close` without a completed `end`, e.g. after `res.destroy()`, `req.destroy()` or a dropped connection |

- One record per call: the first outcome wins, so a late `close`, a second cancel or the idle timer cannot send a second record.
- A `fetch` consumer that stops at `[DONE]` is incomplete even though the provider's last frame was seen: only reading the body to its end counts as complete. An `http`/`https` response is captured independently of your reads, so if the whole response had already been received by the time you stop reading, it is a complete record. If slow reads applied backpressure and part of the response had not yet been delivered to the capture when you stopped, that tail never reached the capture and the record is marked incomplete.
- The 50 MiB capture cap is independent of the marker: a body that was truncated by the cap but read to its end is not marked, and one that is both truncated and abandoned is. The `fetch` capture buffer is dropped as soon as the record is settled (the `http`/`https` one goes with the response), so an abandoned stream never pins more than the cap.
- When the cap cuts a body, the captured text ends on a whole UTF-8 character: a character the cap split in two is dropped rather than logged as a trailing `�`. Your own request and response are unaffected.
- A gzip, deflate or Brotli body cut off mid-stream is decoded as far as the received bytes allow, so the partial `response_body` is readable text rather than compressed bytes.
- A `fetch` response the SDK cannot wrap (a `Response`-like object with no readable stream) is captured through `clone()` and never marked.
- Applies to any response body that is cut off, not only SSE. Calls made with `logRequest()` can set `stream_incomplete: true` themselves ([manual submission](./manual-submission.md)).
- A fetch whose body is never read (a status-only `if (!res.ok)` check) is logged after the 30-second idle window with the body read so far and `stream_incomplete: true`.

### Capture memory limits

Capturing a body never costs your own request or response any data, and the memory it keeps is bounded twice:

- **Per request: 50 MiB.** Each captured request body, response body and decompressed response is cut at 50 MiB (see the truncation notes above).
- **Across the process: 256 MiB.** All captures in flight at once draw on one shared budget (`MAX_GLOBAL_CAPTURE_BYTES`), so a burst of large LLM responses cannot make the capture buffers add up past it (the uncounted items listed below, such as the text of a finished call while it is parsed and queued for logging, are outside this bound). A capture reserves bytes from the budget as it buffers them and returns them when the call is logged, abandoned, aborted or errors (and, as a backstop, when it is garbage-collected).

When the shared budget runs out, a capture degrades exactly as if it had hit its 50 MiB cap: it keeps what it has already buffered, drops the rest, and the record is logged with the truncated body (a debug-mode line says the capture budget was the reason; a record logged while the budget is empty can carry an empty or `null` body, indistinguishable from a call without one). It never waits for budget, and it never delays, truncates or fails your own request or response: your code always receives the full body. A `fetch` response your code has stalled on (stopped reading without cancelling) keeps its buffered bytes reserved until the 30-second idle finalize, so a few large stalled streams can briefly squeeze other captures. Likewise, a `fetch` `Request` whose body stream stays open (an upload that never finishes) keeps what it has read so far reserved until that stream ends. Once a capture has been cut it stays cut, even if other calls free budget meanwhile, so a logged body never has a gap in the middle.

What the budget counts: the raw bytes each capture buffers (request bodies, `http`/`https` response bodies, and `fetch` response and `Request` bodies). It does not count the stream handed to your code (it carries your data, so it can never be shed; it has its own per-request cap), the text of a finished call while it is decompressed, parsed, sanitized and queued for logging, or a `fetch` body from a non-standard `Response`-like object without a readable stream. The limit is not configurable.

### Request duration (`duration_ms`)

Every captured call carries `raw_request.duration_ms`: wall-clock milliseconds, on a monotonic clock, from the moment the SDK intercepts the request to the moment the response ends. For a streamed response that is the end of the stream, not the first byte. A call that ends with an HTTP error status (4xx/5xx) reports its real elapsed time like any other, and a stream cut off by `stream_incomplete` reports the time until it was cut off (the backend nulls latency for those). The backend stores it as the log's latency for providers that do not report their own. Requests that fail before any response arrives (a refused connection, a thrown `fetch()` error) are not logged, so they carry no duration.

### What Gets Monitored

✅ **Automatically Detected & Logged:**
- OpenAI API calls (`api.openai.com`)
- Anthropic API calls (`api.anthropic.com`)
- Google AI API calls (`generativelanguage.googleapis.com`)
- GitHub Models API calls (`models.github.ai`, `models.inference.ai.azure.com`)
- Vertex AI API calls (`aiplatform.googleapis.com`)
- OpenRouter API calls (`openrouter.ai`)
- OpenCode API calls (`opencode.ai`)
- Cloudflare AI Gateway API calls (`gateway.ai.cloudflare.com`)
- Azure OpenAI (`*.openai.azure.com`), Azure AI Services and AI Foundry (`*.cognitiveservices.azure.com`, `*.services.ai.azure.com` — `/openai/`, `/models/` and `/api/projects/` paths only), Azure AI Foundry serverless endpoints (`*.inference.ai.azure.com`, `*.models.ai.azure.com`) and Azure Machine Learning managed online endpoints (`*.inference.ml.azure.com`)
- DeepSeek, Mistral, Perplexity, xAI and ElevenLabs API calls (`api.deepseek.com`, `api.mistral.ai`, `api.perplexity.ai`, `api.x.ai`, `api.elevenlabs.io`)
- Cohere (`api.cohere.com`, `api.cohere.ai` — v2 chat and v1/v2 embed only), TypeSafe Jev (`api.typesafe.ai`, `/v1/systemone` only), Ollama (port `11434` or `ollama.com` — chat, generate and embedding endpoints only) and Amazon Bedrock (`bedrock-runtime.<region>.amazonaws.com`, `.amazonaws.com.cn`, `.api.aws` and the `bedrock-runtime-fips.<region>` variants — `/model/` and `/openai/` paths only)
- Custom AI APIs (configurable)

✅ **HTTP Methods Supported:**
- `https.request()` / `https.get()`
- `http.request()` / `http.get()`
- `fetch()` (Node.js 18+)
- Any library using these methods (LangChain, OpenAI SDK, Axios, etc.)

✅ **Framework Compatibility:**
- **Next.js/T3** - ✅ **Production Tested** (via next.config.js)
- **Express.js** - 🧪 Theoretical (startup initialization)
- **NestJS** - 🧪 Theoretical (bootstrap method)
- **Fastify** - 🧪 Theoretical (register hook)
- **Koa.js** - 🧪 Theoretical (startup method)
- **Hapi.js** - 🧪 Theoretical (plugin system)
- **AWS Lambda** - 🧪 Theoretical (handler wrapper)
- **Vercel Functions** - ⚠️ Limited (Edge runtime restrictions)
- **Any Node.js app** - ✅ Universal (Node.js runtime only)

> **📝 Note**: Only Next.js integration has been thoroughly tested. See [Framework Integration Guide](./framework-integration.md) for detailed examples and testing status.

## 🚀 Quick Start

### Option 1: Auto-Monitor (Zero Configuration)

```javascript
// At the very top of your main application file
require('coolhand-node/auto-monitor');

// That's it! All AI API calls are now automatically logged
// No other code changes needed
```

**Environment Variables:**
```bash
COOLHAND_API_KEY=your_api_key_here
COOLHAND_SILENT=true            # or 'false'
```

### Option 2: Manual Initialization (Recommended)

```javascript
const { initializeGlobalMonitoring } = require('coolhand-node/auto-monitor');

// Async initialization at application startup
async function initializeMonitoring() {
  try {
    if (process.env.COOLHAND_API_KEY) {
      console.log('🌐 Initializing Coolhand global monitoring...');
      await initializeGlobalMonitoring({
        apiKey: process.env.COOLHAND_API_KEY,
        silent: process.env.NODE_ENV === 'production'
      });
      console.log('✅ Global monitoring enabled for all AI API calls!');
    }
  } catch (error) {
    console.error('❌ Failed to initialize global monitoring:', error);
  }
}

// Initialize before starting your application
initializeMonitoring();
```

## 🔧 Configuration Options

### `initializeGlobalMonitoring(config)`

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `apiKey` | string | *required* | Your Coolhand API key. Surrounding whitespace is trimmed; an empty key, or one containing characters that are not valid in an HTTP header (e.g. a newline from a bad `.env` parse), throws when the client is constructed. The key is masked as `[redacted]` in the SDK's own error logs and thrown errors |
| `silent` | boolean | `true` | Suppress console output |
| `patternsFile` | string | `undefined` | Path to custom API patterns file |
| `debug` | boolean | `false` | Enable verbose logging (does not affect data submission) |
| `dryRun` | boolean | `false` | Suppress all API submissions to Coolhand |
| `baseUrl` | string | `undefined` | Self-hosted Coolhand endpoint, e.g. `'https://feedback.example.com'` |
| `requestTimeoutMs` | number | `30000` | Timeout in ms for Coolhand API calls (positive integer). File uploads use a separate, longer limit. |

### Environment Variables (Auto-Monitor)

| Variable | Type | Default | Description |
|----------|------|---------|-------------|
| `COOLHAND_API_KEY` | string | *required* | Your Coolhand API key |
| `COOLHAND_SILENT` | `'true'` \| `'false'` | `'true'` | Suppress console output |
| `COOLHAND_PATTERNS_FILE` | string | `undefined` | Custom patterns file path |
| `COOLHAND_DEBUG` | `'true'` \| `'false'` | `'false'` | Enable verbose logging only |
| `COOLHAND_DRY_RUN` | `'true'` \| `'false'` | `'false'` | Suppress all API submissions |
| `COOLHAND_BASE_URL` | string | `undefined` | Self-hosted endpoint, e.g. `'https://feedback.example.com'` |

## 🚨 Runtime Environment Considerations

### Node.js Runtime vs Edge Runtime

Global monitoring has **different capabilities** depending on the runtime environment:

| Runtime | HTTP/HTTPS Patching | Fetch Patching | File System Access | Recommended Use |
|---------|-------------------|----------------|-------------------|-----------------|
| **Node.js** | ✅ Full Support | ✅ Full Support | ✅ Available | **Recommended** |
| **Edge** | ❌ Limited | ✅ Available | ❌ Restricted | Limited monitoring |

### 🎯 Next.js Specific Considerations

- **Next.js middleware** runs in **Edge runtime** (limited HTTP patching)
- **API routes** run in **Node.js runtime** (full HTTP patching)
- **Solution**: Initialize in `next.config.js` (Node.js runtime) for full monitoring

```javascript
// ✅ Recommended: next.config.js (Node.js runtime)
(async () => {
  const { initializeGlobalMonitoring } = await import('coolhand-node/auto-monitor');
  await initializeGlobalMonitoring({
    apiKey: process.env.COOLHAND_API_KEY,
    silent: process.env.NODE_ENV === 'production'
  });
})();

// ❌ Limited: middleware.ts (Edge runtime - fetch only)
export async function middleware(request) {
  // Can only monitor fetch() calls, not HTTP/HTTPS modules
}
```

### Edge Runtime Fallback

When running in Edge runtime, the package automatically:
- ✅ **Detects Edge environment**
- ✅ **Loads fallback patterns** (OpenAI, Anthropic, Google AI)
- ✅ **Monitors fetch() calls only**
- ⚠️ **Cannot patch HTTP/HTTPS modules**

## 🎯 Core Features

### 1. **Zero Configuration Required**

```javascript
// Before: Manual Coolhand setup in every service
class EmailService {
  constructor() {
    this.coolhand = new Coolhand({ apiKey: '...' }); // Manual setup
    this.openai = new OpenAI({ apiKey: '...' });
  }

  async generate(prompt) {
    const result = await this.openai.chat.completions.create(...);
    // Manual logging required
    return result;
  }
}

// After: No Coolhand code needed anywhere!
class EmailService {
  constructor() {
    this.openai = new OpenAI({ apiKey: '...' }); // Just your AI service
  }

  async generate(prompt) {
    const result = await this.openai.chat.completions.create(...);
    // Automatically logged by global monitoring!
    return result;
  }
}
```

### 2. **Universal Library Support**

Works with ANY Node.js library that makes HTTP requests:

```javascript
// All of these are automatically monitored:

// OpenAI Official SDK
const openai = new OpenAI({ apiKey: '...' });
await openai.chat.completions.create(...); // ✅ Logged

// LangChain
const model = new ChatOpenAI({ apiKey: '...' });
await model.invoke('Hello'); // ✅ Logged

// Anthropic SDK
const anthropic = new Anthropic({ apiKey: '...' });
await anthropic.messages.create(...); // ✅ Logged

// Direct fetch calls
await fetch('https://api.openai.com/v1/chat/completions', {...}); // ✅ Logged

// Axios requests
await axios.post('https://api.openai.com/v1/chat/completions', {...}); // ✅ Logged

// Custom HTTP clients
const https = require('https');
https.request('https://api.openai.com/v1/chat/completions', {...}); // ✅ Logged
```

### 3. **Comprehensive Coverage**

Monitors all AI API calls regardless of how they're made:

```javascript
// All of these are automatically monitored:

// Direct AI SDK calls
const openai = new OpenAI({ apiKey: '...' });
await openai.chat.completions.create(...); // ✅ Logged

// Framework wrappers
const model = new ChatOpenAI({ apiKey: '...' });
await model.invoke('Hello'); // ✅ Logged

// Custom HTTP requests
await fetch('https://api.openai.com/v1/chat/completions', {...}); // ✅ Logged

// Third-party libraries making AI calls internally
await someLibrary.processWithAI(data); // ✅ Logged if it uses AI APIs
```

### 4. **Rich Metadata Capture**

Every AI API call is logged with complete context:

```json
{
  "id": 123,
  "timestamp": "2025-01-15T10:30:45.123Z",
  "method": "POST",
  "url": "https://api.openai.com/v1/chat/completions",
  "protocol": "fetch",
  "status_code": 200,
  "duration_ms": 842.31,
  "headers": {
    "authorization": "[REDACTED]",
    "content-type": "application/json"
  },
  "request_body": {
    "model": "gpt-3.5-turbo",
    "messages": [{"role": "user", "content": "Hello"}],
    "temperature": 0.7,
    "max_tokens": 150
  },
  "response_body": {
    "choices": [{"message": {"content": "Hello! How can I help you?"}}],
    "usage": {"prompt_tokens": 10, "completion_tokens": 8}
  }
}
```

### 5. **Performance Optimized**

- **Zero overhead** for non-AI requests
- **Minimal overhead** for AI requests (microseconds)
- **Asynchronous logging** - doesn't block your application
- **Memory efficient** - lightweight tracking with automatic cleanup

## 📊 Monitoring & Statistics

### Real-time Statistics

```javascript
const { getGlobalStats, isGlobalMonitoringActive } = require('coolhand-node');

// Check if monitoring is active
console.log('Active:', isGlobalMonitoringActive()); // true/false

// Get real-time statistics
const stats = getGlobalStats();
console.log('Stats:', {
  totalRequests: stats.totalRequests,      // All HTTP requests seen
  interceptedCalls: stats.interceptedCalls, // AI API calls logged
  apiEndpoint: stats.apiEndpoint,          // Logging destination
  isInitialized: stats.isInitialized       // Monitoring status
});
```

### Console Output (when `silent: false`)

```
🌐 Global Coolhand monitoring initialized
🎯 API Endpoint: https://coolhandlabs.com/api/v2/llm_request_logs
📋 Loaded 7 AI API patterns
🔍 Now monitoring ALL outbound HTTP requests for AI API calls...

🌐 FETCH to: https://api.openai.com/v1/chat/completions
🎯 INTERCEPTING OpenAI FETCH call
📞 Starting FETCH call #1 to https://api.openai.com/v1/chat/completions

🎉 LOGGING OpenAI API Call #1
🕐 Time: 2025-01-15T10:30:45.123Z
🎯 POST https://api.openai.com/v1/chat/completions
📊 Status: 200
🔧 Protocol: fetch
🔍 Matched by: domain (api.openai.com)
🤖 Model: gpt-3.5-turbo
💬 Messages: 1
🌡️  Temperature: 0.7
📤 Sending to: https://coolhandlabs.com/api/v2/llm_request_logs
```

## 🎨 Advanced Usage

### Custom API Patterns

Monitor additional AI APIs by providing a custom patterns file:

```json
// custom-patterns.json
{
  "patterns": [
    {
      "name": "Custom AI Service",
      "domains": ["api.customai.com"],
      "headers": {
        "authorization": "[REDACTED]",
        "x-api-key": "[REDACTED]"
      }
    }
  ]
}
```

```javascript
initializeGlobalMonitoring({
  apiKey: 'your-api-key',
  patternsFile: './custom-patterns.json'
});
```

The built-in provider patterns are compiled into the package (generated from `api-patterns.json`), so they work in CommonJS, native ESM and Edge runtimes on every Node.js version without any file lookup. A `patternsFile` replaces them.

**Native ESM on Node.js < 20.16 / < 22.3:** these versions have no synchronous way to read a file from ESM, so the built-in patterns stay active (with a warning) until the file is loaded asynchronously. `initializeGlobalMonitoring()` and `coolhand-node/auto-monitor` (including `COOLHAND_PATTERNS_FILE`) do this for you. With the `Coolhand` class, call it yourself:

```javascript
const coolhand = new Coolhand({ apiKey: 'your-api-key', patternsFile: './custom-patterns.json' });
await coolhand.loadPatterns(); // resolves immediately where the file was already loaded
```

A `domains` match applies to every path on that host, so `paths` isn't needed here — it only matters as a separate, domain-agnostic fallback for hosts that didn't match any pattern's `domains` at all (e.g. detecting a self-hosted proxy by its provider-shaped path alone), and only for a pattern that explicitly opts in via `allowPathMatchAcrossDomains: true`. That flag is off by default: a wrong opt-in would let unrelated hosts sharing a common path fragment (e.g. `/v1/chat`) get captured and forwarded to Coolhand.

To make `paths` binding for one pattern, set `requiresPathMatch: true`. The pattern then matches only when the request path also starts with one of its `paths`, ending on a path-segment boundary (`/v1/embed` matches `/v1/embed?x=1` and `/v1/embed/x`, not `/v1/embed-jobs`). It is opt-in per pattern because making `paths` binding for every pattern would stop capturing traffic that is captured today. A `requiresPathMatch` pattern with no `paths` matches nothing, and the check applies identically to `http`/`https` requests and `fetch()`.

Two pattern features are typically used together with `requiresPathMatch`:

- `ports`: honored only together with `requiresPathMatch`, so a port alone can never capture a request. Numbers that identify the provider on any host. The built-in Ollama pattern uses `[11434]` plus the `/api/chat`, `/api/generate`, `/api/embed` and `/api/embeddings` paths, so a local Ollama at `localhost:11434` is captured while an unrelated app's own `/api/chat` on another port is not. An Ollama on a different port, or behind a custom hostname, needs its own pattern.
- `*` in `domains`: works with or without `requiresPathMatch` (without it, every path on a matching host is captured, so pair it with `requiresPathMatch` unless that is what you want). Stands for exactly one DNS label, e.g. `bedrock-runtime.*.amazonaws.com` for every Bedrock region. Like plain domains, it also matches subdomains in front of it.

```json
{
  "name": "My Ollama",
  "domains": [],
  "ports": [8080],
  "paths": ["/api/chat", "/api/generate"],
  "requiresPathMatch": true
}
```

### Conditional Initialization

```javascript
// Only enable monitoring in specific environments
if (process.env.NODE_ENV !== 'test') {
  initializeGlobalMonitoring({
    apiKey: process.env.COOLHAND_API_KEY
  });
}
```

### Multiple Service Support

Perfect for microservices architectures:

```javascript
// service-a/index.js
require('coolhand-node/auto-monitor');
// All AI calls in Service A are monitored

// service-b/index.js
require('coolhand-node/auto-monitor');
// All AI calls in Service B are monitored

// service-c/index.js
require('coolhand-node/auto-monitor');
// All AI calls in Service C are monitored
```

## 🔒 Security Features

### Automatic Header Sanitization

Sensitive headers are automatically redacted:

```javascript
// Original request headers
{
  "authorization": "Bearer sk-1234567890abcdef",
  "x-api-key": "secret-key-123",
  "content-type": "application/json"
}

// Logged headers (sanitized)
{
  "authorization": "[REDACTED]",
  "x-api-key": "[REDACTED]",
  "content-type": "application/json"
}
```

Any header whose name contains `auth`, `key`, `token`, `secret` or `cookie` (for example
`x-auth-token` or `cf-access-client-secret`) is redacted too. Rate-limit headers such as
`anthropic-ratelimit-tokens-remaining` are left intact.

### Query Parameter, URL and Body Sanitization

- **URLs:** credential-like query parameters (`key`, `api_key`, `accessToken`, `signature`, ...) and
  `user:password@` userinfo are redacted.
- **Request and response bodies:** Azure OpenAI `data_sources` credentials, Anthropic
  `mcp_servers[].authorization_token`, OpenAI Responses MCP tool `authorization`/`headers`, and
  OpenAI realtime `client_secret` are redacted. So are string values under `api_key`, `password`,
  `access_token`, `refresh_token`, `id_token` and a fixed list of similar names (`secret`,
  `private_key`, `session_token`, `new_password`, ...) anywhere in a JSON or `FormData` body.
  Matching is exact once case and `_`/`-` are ignored, and a bracketed name such as
  `user[password]` or `password[]` matches on any segment. Object values (a tool-schema property
  named `password`) and non-string values are left alone. Form-urlencoded bodies get the same
  names, plus bare `token`, `assertion` and `client_assertion` (OAuth revocation, introspection and
  JWT-bearer requests). Bodies that are not a single JSON document (NDJSON, truncated bodies) are
  scrubbed too. Raw `multipart/form-data` bodies sent through `http`/`https` (file uploads) have the
  values of parts with those names redacted, recognized by shape rather than `Content-Type`.

  Known gaps, by design:

  - **`pwd` is not redacted in bodies.** Agent and shell tool payloads use `pwd` for the working
    directory, so redacting it would blank ordinary data. It is still redacted in URL query strings
    and under `data_sources`. If your API uses `pwd` as a password, there is no body-key option
    today; add the endpoint to `excludeApiPatterns` so it is not captured, or rename the field.
  - **JSON inside a string is not scanned.** OpenAI `tool_calls[].function.arguments` (and any
    other string that happens to hold JSON) is logged as-is, so `{"password":"..."}` in a tool
    call's arguments is not redacted. Only object keys are matched, because parsing every string
    value would be costly and would risk altering ordinary text.
  - **Non-string values and object values are left alone** (for example `"password": 12345`).

### Configurable Sanitization

```json
// In patterns file
{
  "name": "Custom Service",
  "domains": ["api.example.com"],
  "headers": {
    "authorization": "[REDACTED]",
    "secret-header": "[REDACTED]",
    "custom-key": "[REDACTED]"
  }
}
```

## 🚨 Troubleshooting

### Common Issues

**1. "Global monitoring not working"**
```javascript
// Check initialization status
const { isGlobalMonitoringActive } = require('coolhand-node');
console.log('Active:', isGlobalMonitoringActive());

// Verify API key is set
console.log('API Key:', process.env.COOLHAND_API_KEY ? 'Set' : 'Missing');
```

**2. "AI calls not being logged"**
```javascript
// Check if requests match patterns
const { getGlobalStats } = require('coolhand-node');
const stats = getGlobalStats();
console.log('Total requests:', stats.totalRequests);
console.log('Intercepted calls:', stats.interceptedCalls);
```

**3. "Initialize before AI libraries"**
```javascript
// ✅ Correct order
const { initializeGlobalMonitoring } = require('coolhand-node');
initializeGlobalMonitoring({...});
const { ChatOpenAI } = require('@langchain/openai'); // After initialization

// ❌ Wrong order
const { ChatOpenAI } = require('@langchain/openai'); // Before initialization
const { initializeGlobalMonitoring } = require('coolhand-node');
initializeGlobalMonitoring({...});
```

**4. "LangChain / OpenAI calls not intercepted with ESM static imports"**

`@langchain/openai` (and the `openai` SDK) cache a reference to `https.request` at module evaluation time. Whether this is an issue depends on your module system:

**CJS projects** (TypeScript compiling to CommonJS): `import 'coolhand-node/auto-monitor'` patches `https.request` synchronously — calls are intercepted with no extra steps.

**Native ESM projects** (`"type": "module"`): static imports are hoisted and evaluated before any module body runs, so a sibling `import 'coolhand-node/auto-monitor'` cannot patch `https.request` in time.

```javascript
// ❌ Broken in native ESM
import 'coolhand-node/auto-monitor';
import { ChatOpenAI } from '@langchain/openai'; // captures original https.request first
```

**Recommended fix — `--import` flag (Node ≥ 20.6, no code changes):**

`--import` runs `auto-monitor` outside the application module graph, before any library is loaded:

```bash
node --import 'coolhand-node/auto-monitor' app.mjs
# or
NODE_OPTIONS="--import 'coolhand-node/auto-monitor'" node app.mjs
```

```json
{ "scripts": { "start": "node --import 'coolhand-node/auto-monitor' dist/app.mjs" } }
```

**Fallback — dynamic import (Node < 20.6):**

```javascript
import { initializeGlobalMonitoring } from 'coolhand-node';

await initializeGlobalMonitoring({ apiKey: process.env.COOLHAND_API_KEY });

const { ChatOpenAI } = await import('@langchain/openai'); // loads after patch
const model = new ChatOpenAI({ model: 'gpt-4o' });
await model.invoke('hello'); // ✅ intercepted
```

This only affects libraries that cache `https.request` at import time in native ESM projects. All other interception (including `fetch`) works in both module systems (see item 5 below for an exception involving construction-time `fetch` capture).

**Which entry point patches `http`/`https` in native ESM?** `new Coolhand(...)` patches `http`/`https` synchronously on Node 20.16+ / 22.3+ (via `process.getBuiltinModule`). On older Node versions under native ESM it cannot, so only `fetch` is intercepted (and, unless `silent: true`, a warning says so) — use `await initializeGlobalMonitoring(...)` or the CommonJS build for `http`/`https` interception there.

**5. "AI calls not intercepted even though fetch patching succeeded"**

Some client libraries capture a *reference* to `fetch` once, at construction time, instead of calling `globalThis.fetch` fresh on every request:

```javascript
// Inside the library's constructor (e.g. the `openai` SDK v5+)
this.fetch = options.fetch ?? globalThis.fetch;
```

If the client is constructed before `initializeGlobalMonitoring()` (or `coolhand-node/auto-monitor`) runs, `this.fetch` permanently holds the original, unpatched `fetch` — even though `globalThis.fetch` itself gets reassigned to the patched version moments later. Every subsequent call the client makes bypasses monitoring, silently, with no error and no log lines.

This is different from the `https.request` caching in item 4 above: that only bites native ESM projects, because it's about *when the module is evaluated*. This bites CJS and ESM alike, because it's about *when the client instance is constructed* — any library that captures `fetch` by value in its constructor is exposed, whether construction happens at module scope or inside a handler that just happens to fire before monitoring initializes.

```javascript
// ❌ Broken — client constructed before monitoring is initialized
import OpenAI from 'openai';
const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY }); // captures unpatched fetch

await initializeGlobalMonitoring({ apiKey: process.env.COOLHAND_API_KEY });
// openai.chat.completions.create(...) never gets intercepted
```

```javascript
// ✅ Fixed — construct the client lazily, after monitoring is initialized
import OpenAI from 'openai';

let openai;
function getOpenAIClient() {
  openai ??= new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
  return openai;
}

await initializeGlobalMonitoring({ apiKey: process.env.COOLHAND_API_KEY });

await getOpenAIClient().chat.completions.create({ /* ... */ }); // ✅ intercepted
```

**Recommended fix:** Never construct AI client instances at module scope in an app that relies on `initializeGlobalMonitoring()`/`coolhand-node/auto-monitor` for interception. Construct clients lazily (on first use, e.g. inside a request handler) rather than eagerly at import time — this guarantees monitoring has already patched `fetch` by construction time, regardless of import order. See `examples/fastify-openai-unbundled` for a worked example of exactly this issue.

**Catching this in your own CI:** since this failure mode produces no error or warning — the app just silently stops monitoring — a test that only checks for a successful HTTP response won't catch it. `coolhand-node/test-utils` exports a small helper for asserting interception actually happened:

```javascript
import { captureInterceptionSnapshot, assertInterceptionOccurred } from 'coolhand-node/test-utils';

const before = captureInterceptionSnapshot();
await getOpenAIClient().chat.completions.create({ /* ... */ });
assertInterceptionOccurred(before); // throws if interceptedCalls didn't increase
```

A snapshot/diff (rather than checking `getGlobalStats().interceptedCalls > 0` directly) is required because a long-running process will already have a nonzero count from earlier requests — only the delta since `before` shows something new was intercepted.

`interceptedCalls` is a single process-wide counter, not scoped to a URL or request, so this proves *some* matched request was intercepted in the window between the snapshot and the assertion — not specifically the one call in between, if other monitored traffic can happen concurrently. Run this in an isolated test (no other AI calls in flight) for a precise signal. It's also a stopgap, not a fix: it only tells you *after the fact* that a specific test's traffic bypassed monitoring, one client/code-path at a time — a client library or code path nobody wrote a test for can still bypass monitoring in production with nothing to catch it. See [`docs/diagnostics-channel-interception.md`](./diagnostics-channel-interception.md) for the structural exploration into closing that gap at the source.

This helper only reads the counter maintained by the global monitoring path described in this doc (`initializeGlobalMonitoring()` / `coolhand-node/auto-monitor`). If your app instead uses the instance-based `new Coolhand({...})` monitor (see the README's "Instance-Based Monitoring" option), that monitor keeps its own separate counter — `coolhand.getStats().interceptedCalls` — which `captureInterceptionSnapshot()`/`assertInterceptionOccurred()` never reads; using them against an instance-based monitor will assert-fail even when interception is working correctly.

### Debug Mode

```javascript
initializeGlobalMonitoring({
  apiKey: 'your-api-key',
  silent: false // Enable verbose logging
});
```

## 🎯 Use Cases

### 1. **Legacy Application Monitoring**
Add AI monitoring to existing applications without refactoring:

```javascript
// Just add one line to your existing app
require('coolhand-node/auto-monitor');

// Your existing code works unchanged
const openai = new OpenAI({...});
await openai.chat.completions.create({...}); // Now monitored!
```

### 2. **Microservices Architecture**
Monitor AI usage across multiple services:

```javascript
// Each service: 1 line of code
require('coolhand-node/auto-monitor');

// Central dashboard shows AI usage from all services
```

### 3. **Third-Party Library Monitoring**
Monitor AI calls from libraries you don't control:

```javascript
// Some third-party library that uses AI internally
const smartLibrary = require('some-ai-library');

// Their AI calls are automatically monitored
await smartLibrary.processDocument(document);
```

### 4. **Development & Debugging**
Track AI usage during development:

```javascript
// See exactly what AI calls your app makes
initializeGlobalMonitoring({
  apiKey: 'dev-key',
  baseUrl: 'http://localhost:3000',
  silent: false // See all AI calls in console
});
```

## 📈 Benefits Summary

✅ **Zero Refactoring** - No code changes to existing services
✅ **Universal Compatibility** - Works with any Node.js framework
✅ **Complete Coverage** - Monitors ALL AI API calls automatically
✅ **Performance Optimized** - Negligible overhead
✅ **Security Built-in** - Automatic credential sanitization
✅ **Rich Metadata** - Complete request/response context
✅ **Easy Integration** - One line of code setup
✅ **Debugging Friendly** - Detailed logging and statistics

## 🚀 Getting Started

1. **Install the package:**
   ```bash
   npm install coolhand-node
   ```

2. **Get your API key:**
   Contact the Coolhand team for your API key

3. **Add one line to your app:**
   ```javascript
   require('coolhand-node/auto-monitor');
   ```

4. **Set environment variable:**
   ```bash
   COOLHAND_API_KEY=your_api_key_here
   ```

5. **That's it!** All your AI API calls are now automatically logged

## 🧪 Testing & Contributing

### Current Testing Status

- ✅ **Next.js/T3**: Thoroughly tested and production-ready
- 🧪 **Other frameworks**: Theoretical implementations need community validation

### Help Us Improve!

If you're using global monitoring with any framework:

1. **Test the integration** with your framework
2. **Verify AI API calls are being logged**
3. **[Create an issue](https://github.com/Coolhand-Labs/coolhand-node/issues)** with your results:
   - ✅ Working: Share your setup for others
   - ❌ Issues: Help us fix and improve
   - 💡 Suggestions: Propose better approaches

4. **Contribute examples** to our [Framework Integration Guide](./framework-integration.md)

### What to Test

- [ ] Global monitoring initialization
- [ ] AI API calls being captured and logged
- [ ] Error handling and edge cases
- [ ] Performance impact (should be negligible)
- [ ] Runtime environment compatibility

Your testing and feedback helps make global monitoring reliable for everyone! 🚀

---

Universal Global Monitoring makes AI observability effortless across any Node.js application! 🎉