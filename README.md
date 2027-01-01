# Coolhand Node.js Monitor

[![npm version](https://badge.fury.io/js/coolhand-node.svg)](https://badge.fury.io/js/coolhand-node)

Monitor and log LLM API calls from multiple providers (OpenAI, Anthropic, Google AI, GitHub Models, Vertex AI, OpenRouter, OpenCode, Cloudflare AI Gateway, Azure OpenAI, DeepSeek, Mistral, Perplexity, xAI, Cohere, Ollama, Amazon Bedrock, ElevenLabs, TypeSafe Jev, and more) to the Coolhand analytics platform.

## Related Packages

| Package | Environment | Purpose |
|---------|-------------|---------|
| `coolhand-node` | Node.js | Server-side monitoring and logging of LLM API calls |
| `coolhand` | Browser | Feedback widget for collecting user sentiment on AI outputs |

This package (`coolhand-node`) is the **server-side SDK** for monitoring LLM calls. For browser-based feedback collection widgets, see [coolhand](https://github.com/Coolhand-Labs/coolhand-js).

## Installation

```bash
npm install coolhand-node
```

## Getting Started

1. **Get API Key**: Visit [coolhandlabs.com](https://coolhandlabs.com/) and get an API key
2. **Install**: `npm install coolhand-node`
3. **Initialize**: Add monitoring to your app's startup (see examples below)
4. **Configure**: Set `COOLHAND_API_KEY` in your environment variables
5. **Deploy**: Your AI calls are now automatically monitored!

## Quick Start

### Option 1: Universal Global Monitoring (Recommended)

🔥 **RECOMMENDED** - Zero Configuration AI Monitoring

> **Note:** Global monitoring works in Node.js server environments. For React frontend apps, see our [React Integration Guide](./docs/frameworks/react.md).

**Set it and forget it! Monitor ALL AI API calls across your entire application with just one line of code, so you'll never be surprised by new LLM calls added to your production codebase.**

> **Note:** `coolhand-node` ships both ESM and CommonJS builds. See [Module System Compatibility](#module-system-compatibility) for details.

**ESM projects** (`"type": "module"` in package.json):

```javascript
// Add this ONE line at the top of your main application file
import 'coolhand-node/auto-monitor';

// That's it! ALL AI API calls are now automatically monitored:
// ✅ OpenAI SDK calls
// ✅ LangChain operations
// ✅ Anthropic API calls
// ✅ Custom AI libraries
// ✅ Direct fetch/axios requests to AI APIs
// ✅ ANY library making AI API calls

// NO code changes needed in your existing services!
```

> **ESM + LangChain / OpenAI static imports:** `@langchain/openai` (and the `openai` SDK) cache a reference to `https.request` at module load time. In **CJS projects** (TypeScript compiling to CommonJS) `import 'coolhand-node/auto-monitor'` patches `https.request` synchronously and everything works automatically. In **native ESM projects** (`"type": "module"`) the patch cannot be applied synchronously from a sibling import — use one of the approaches below.
>
> **Recommended — `--import` flag (Node ≥ 20.6, no code changes):**
> ```bash
> # CLI
> node --import 'coolhand-node/auto-monitor' app.mjs
>
> # Via environment variable (Docker, CI, process managers)
> NODE_OPTIONS="--import 'coolhand-node/auto-monitor'" node app.mjs
> ```
> ```json
> { "scripts": { "start": "node --import 'coolhand-node/auto-monitor' dist/app.mjs" } }
> ```
> `--import` loads `auto-monitor` before the application's module graph is evaluated, so `https.request` is patched before any library can cache it — no refactoring needed.
>
> **Fallback — dynamic import (Node < 20.6):**
> ```js
> import { initializeGlobalMonitoring } from 'coolhand-node';
>
> await initializeGlobalMonitoring({ apiKey: process.env.COOLHAND_API_KEY });
>
> // Dynamic import runs after https.request is patched
> const { ChatOpenAI } = await import('@langchain/openai');
> const model = new ChatOpenAI({ model: 'gpt-4o' });
> await model.invoke('hello'); // ✅ intercepted
> ```

**Environment Variables:**
```bash
# .env
COOLHAND_API_KEY=your_api_key_here
COOLHAND_DEBUG=false     # Set to true for verbose logging
COOLHAND_DRY_RUN=false   # Set to true to skip API submissions (dry-run mode)
```

**Or manual initialization:**

```javascript
import { initializeGlobalMonitoring } from 'coolhand-node';

// Initialize once at application startup
await initializeGlobalMonitoring({
  apiKey: 'your-api-key',
  dryRun: false  // Set to true to skip all data submission (dry-run mode)
});

// Now ALL outbound AI API calls are automatically monitored
```

**✨ Why Global Monitoring is Recommended:**
- 🚫 **Zero refactoring** - No code changes to existing services
- 📊 **Complete coverage** - Monitors ALL AI libraries automatically
- 🔒 **Security built-in** - Automatic credential sanitization
- ⚡ **Performance optimized** - Negligible overhead
- 🛡️ **Future-proof** - Automatically captures new AI calls added by your team

### Option 2: Instance-Based Monitoring (Explicit Control)

For cases where you need explicit control over which AI calls are monitored:

```javascript
import Coolhand from 'coolhand-node';

// Initialize the monitor
const monitor = new Coolhand({
    apiKey: 'your-api-key',
    dryRun: false  // Set to true to skip data submission (dry-run mode)
});
```

## Module System Compatibility

`coolhand-node` ships both **ESM** and **CommonJS** builds, so it works in any Node.js project regardless of module system.

### ESM Projects

If your `package.json` has `"type": "module"`, or you use `.mjs` files:

```javascript
import { initializeGlobalMonitoring } from 'coolhand-node';
// or
import 'coolhand-node/auto-monitor';
```

> **LangChain / OpenAI users:** See the [ESM static import caveat](#option-1-universal-global-monitoring-recommended) above — use `await initializeGlobalMonitoring(...)` followed by a dynamic `await import('@langchain/openai')` to ensure the patch is applied before the library loads.

### CommonJS Projects

If your project uses CommonJS (no `"type": "module"`, or `.cjs` files), `require()` works directly.

**Option A — zero-config auto-monitor** (reads `COOLHAND_API_KEY` from the environment):

```javascript
require('coolhand-node/auto-monitor');
// That's it — all AI API calls are now monitored
```

**Option B — manual initialization** (explicit control over options):

```javascript
const { initializeGlobalMonitoring } = require('coolhand-node');

async function startServer() {
  await initializeGlobalMonitoring({
    apiKey: process.env.COOLHAND_API_KEY,
    silent: true
  });

  // ... start your server
}

startServer();
```

### TypeScript Compiling to CommonJS

If your `tsconfig.json` has `"module": "commonjs"`, `require()` works directly — no workarounds needed.

**Option A — zero-config auto-monitor**:

```typescript
require('coolhand-node/auto-monitor');
```

**Option B — manual initialization**:

```typescript
const { initializeGlobalMonitoring } = require('coolhand-node');

async function startServer() {
  await initializeGlobalMonitoring({
    apiKey: process.env.COOLHAND_API_KEY,
    silent: true
  });

  // ... start your server
}
```

See the [framework guides](#framework-integration) for complete examples.

## Feedback API

Collect feedback on LLM responses to improve model performance.

> **Frontend Feedback Widget**: For browser-based feedback collection, see [coolhand-js](https://github.com/Coolhand-Labs/coolhand-js) - an accessible, lightweight JavaScript widget that leverages best UX practices to capture actionable user feedback on any AI output.

```typescript
import { Coolhand } from 'coolhand-node';

const coolhand = new Coolhand({
  apiKey: 'your-api-key'
});

// Create feedback for an LLM response
const feedback = await coolhand.createFeedback({
  llm_request_log_id: 'abc123def456', // hashid from a prior response; a raw integer FK also still works
  llm_provider_unique_id: 'req_xxxxxxx',
  client_unique_id: 'workorder-chat-456',
  creator_unique_id: 'user-789'
  original_output: 'Here is the original LLM response!',
  revised_output: 'Here is the human edit of the original LLM response.',
  explanation: 'Tone of the original response read like AI-generated open source README docs',
  sentiment: 'like', // preferred; replaces `like: true`
});
```

**Field Guide:** All fields are optional, but here's how to get the best results:

### Matching Fields
- **`llm_request_log_id`** 🎯 *Exact Match* - Hashid from the Coolhand API response when the original LLM request was logged (a raw integer FK is also still accepted on write, for backward compatibility). Provides exact matching.
- **`llm_provider_unique_id`** 🎯 *Exact Match* - The x-request-id from the LLM API response (e.g., "req_xxxxxxx")
- **`original_output`** 🔍 *Fuzzy Match* - The original LLM response text. Provides fuzzy matching but isn't 100% reliable.
- **`client_unique_id`** 🔗 *Your Internal Matcher* - Connect to an identifier from your system for internal matching

### Quality Data
- **`revised_output`** ⭐ *Best Signal* - End user revision of the LLM response. The highest value data for improving quality scores.
- **`explanation`** 💬 *Medium Signal* - End user explanation of why the response was good or bad. Valuable qualitative data.
- **`sentiment`** 🎭 *Preferred* - String: `'like'`, `'dislike'`, or `'neutral'`. Takes precedence if both `sentiment` and `like` are provided.
- **`like`** 👍 *Low Signal (Deprecated)* - Boolean: `true` = like, `false` = dislike. Use `sentiment` instead. Automatically converted to `sentiment` before sending.

  | `like` (boolean) | `sentiment` (string) |
  |------------------|----------------------|
  | `true`           | `"like"`             |
  | `false`          | `"dislike"`          |
  | omitted          | *(no conversion)*    |

- **`creator_unique_id`** 👤 *User Tracking* - Unique ID to match feedback to the end user who created it
- **`workload_hashid`** 🔗 *Workload Association* - Associate feedback with a specific workload
- **`collector`** 🏷️ *Source Label* - Identifies what submitted the feedback (e.g. `'my-app/1.0'`). Sent unchanged when you set it; when omitted or blank, the SDK sets `coolhand-node-<version>-manual`.

`createFeedback` resolves to the created record (or `null` on failure). Its optional
`reference_number` is populated only when the server returns one; the REST API does not yet, so
treat it as `undefined` for now (tracked in [Coolhand-Labs/coolhand#2713](https://github.com/Coolhand-Labs/coolhand/issues/2713)).

### Reading Feedback

`searchFeedback` and `getFeedback` read back feedback that's already been submitted. Unlike
`createFeedback`, these require your **private** API key (the public key 401s):

```typescript
const coolhand = new Coolhand({ apiKey: 'your-private-api-key' });

// sentiment_eq takes the raw integer code: 0 = dislike, 1 = neutral, 2 = like
const { feedback, pagination } = await coolhand.searchFeedback({ sentiment_eq: 0, page: 1 });

const record = await coolhand.getFeedback(feedback[0].id);
```

See [docs/feedback-search.md](./docs/feedback-search.md) for the full search parameter reference
and error handling.

## Reading Logs

`searchLogs`, `getLogContent` and `failureSummary` read back logs that have already been submitted. Like
`searchFeedback`/`getFeedback`, these require your **private** API key (the public key 401s):

```typescript
const coolhand = new Coolhand({ apiKey: 'your-private-api-key' });

const { logs } = await coolhand.searchLogs({ model: 'gpt-4', sourceApiResult: 'failed', daysBack: 7 });

const content = await coolhand.getLogContent(logs[0].id);

// Roll failed requests up by error pattern, then list the logs behind one
const summary = await coolhand.failureSummary({ daysBack: 7 });
const top = summary.error_breakdown[0];
const { logs: failed } = top ? await coolhand.searchLogs({ errorContains: top.error_pattern }) : { logs: [] };
```

See [docs/log-search.md](./docs/log-search.md) for the full filter reference, large-log handling
(`section`/`maxChars`/`searchQuery`), current backend deployment status, and error handling.

## Reading Templates

`searchTemplates` and `getTemplate` read back the templates your logs are matched against. Like
the other read methods, these require your **private** API key (the public key 401s):

```typescript
const coolhand = new Coolhand({ apiKey: 'your-private-api-key' });

const { templates } = await coolhand.searchTemplates({ search: 'summar', status: 'published' });

const template = await coolhand.getTemplate(templates[0].id);
```

Search is a parameter on the list endpoint, not a route of its own. The `Unmatched` /
`Ignored API Calls` system buckets are hidden unless you pass `includeSystem: true`, and prompt
patterns come from `getTemplate` only.

See [docs/template-search.md](./docs/template-search.md) for the full filter reference, pagination,
and error handling (including the retryable `504` on the `log_count` aggregate).

## Reading Step Templates

`listStepTemplates` and `getStepTemplate` read the skills and other recurring steps Coolhand
detects in your captured agent sessions. They need your **private** API key; `includeMetrics` adds
run, turn, tool and efficiency figures:

```typescript
const { stepTemplates, pagination } = await coolhand.listStepTemplates({ stepType: 'prompt_step', includeMetrics: true });

const stepTemplate = await coolhand.getStepTemplate(stepTemplates[0].id);
stepTemplate.metrics?.notes;
```

See [docs/step-templates.md](./docs/step-templates.md) for the parameters, `metrics` fields and errors.

## Reading Optimizations

`listOptimizations` and `getOptimization` read Coolhand's recommendations for cheaper, faster or
better prompts and workflows, including how each one ended (`completion_source`, `completed_at`,
`dismissed_at`). Read-only; they need your **private** API key:

```typescript
const { optimizations, pagination } = await coolhand.listOptimizations({ status: 'completed' });
optimizations[0].completion_source; // 'detected' | 'fixed_by_client' | 'merged_change_suggestion' | 'manual'

const optimization = await coolhand.getOptimization(optimizations[0].id);
```

Fields that do not apply to an optimization are absent, not `null`. See
[docs/optimizations.md](./docs/optimizations.md) for the parameters, fields and errors.

## Reading Workloads and Cost Metrics

`searchWorkloads` lists your workloads, `getWorkload(id)` fetches one by its hashid or slug, and
`includeMetrics` adds the dashboard's cost and performance numbers to workloads and templates, over
a rolling `daysBack` window or an explicit `since`/`until` one. `searchLogs` returns a per-log `cost` and can filter and sort on it. All need
your **private** API key:

```typescript
const { workloads } = await coolhand.searchWorkloads({ includeMetrics: true, daysBack: 30 });
workloads[0].metrics?.total_cost;
workloads[0].url; // dashboard link, e.g. https://coolhandlabs.com/c/<client>/workloads/Super-Agent

const workload = await coolhand.getWorkload(workloads[0].id); // by hashid; a slug works too

const { logs } = await coolhand.searchLogs({
  since: new Date('2026-09-01T00:00:00Z'),
  minCost: 0.5,
  order: 'cost_desc'
});
```

See [docs/workload-search.md](./docs/workload-search.md) for the workload reference and
[docs/template-search.md](./docs/template-search.md#metrics) for the `metrics` fields and window rules.

## Reading Realized Savings

`getRealizedSavings` returns what switching templates or models has saved you, in total and per
workload (the dashboard's figure). It needs your **private** API key and takes no parameters:

```typescript
const { total, percent, workloads } = await coolhand.getRealizedSavings();
```

The comparison window is fixed server-side and is not windowed by `daysBack`, unlike workload
`metrics`; join the two on workload `id`. A `503` means it could not be computed, not zero savings.
See [docs/savings.md](./docs/savings.md).

## Experiments (A/B Tests)

Register, read and end A/B tests with your **private** API key, report Squishling's experiment
events with the ingest key, and ask whether an experiment should still run:

```typescript
await coolhand.registerExperiment({ key: 'checkout-copy', name: 'Shorter copy', evaluate_at: new Date('2026-12-21'),
  arms: [{ key: 'control', role: 'champion' }, { key: 'short', role: 'challenger' }] });
const { experiments } = await coolhand.listExperiments({ status: 'running' });

coolhand.experiments.expose(exposureEvent);                  // queued and batched, never throws
const status = await coolhand.experimentStatus('checkout-copy'); // null on any error
```

Tag captured calls with an arm via `withContext({ experiment: { key, arm } }, fn)`. See
[docs/experiments.md](./docs/experiments.md).

## Reading the Help Center

`HelpCenterDocsService` reads the Coolhand help center (the same pages as coolhandlabs.com/help and
/updates) — no API key required, so it works without a `Coolhand` instance:

```typescript
import { HelpCenterDocsService } from 'coolhand-node';

const helpCenter = new HelpCenterDocsService();

const { articles, pagination } = await helpCenter.searchHelpArticles({ query: 'match rate', perPage: 5 });
const article = await helpCenter.getHelpArticle(articles[0].slug); // full markdown `body`
const categories = await helpCenter.listHelpCategories();
```

Anonymous callers are limited to 30 requests per minute per IP. If `apiKey` is passed (or
`COOLHAND_API_KEY` is set) it is sent and lifts the limit; a key the server rejects is a `401`. A
`Coolhand` instance exposes the same three methods and sends its own key.

See [docs/help-center.md](./docs/help-center.md) for parameters, the category filter and errors.

## Reading the Model Catalog

`ModelCatalogService` reads Coolhand's public model and pricing catalog (per-token costs, context
windows, capabilities) — no API key required:

```typescript
import { ModelCatalogService } from 'coolhand-node';

const catalog = new ModelCatalogService();

const models = await catalog.searchModels({ provider: 'openai', capability: ['vision'], sort: 'per_input_cost asc' });
const model = await catalog.getModel(models[0].slug); // full record: pricing_tiers, history, ...
```

The endpoint returns a plain array with no pagination, so cache the result rather than calling it
repeatedly. Anonymous callers are limited to 1 request per minute per IP (`429` beyond that). Only a
**private** API key (`apiKey` or `COOLHAND_API_KEY`) lifts the limit; a public key does not. A
`Coolhand` instance exposes `searchModels` and `getModel` too. See [docs/model-catalog.md](./docs/model-catalog.md).

## Reading Referenced Files

`searchReferencedFiles` and `listReferencedFileSessions` read back which files your logged requests
are associated with. Like the other read methods, these require your **private** API key (the
public key 401s):

```typescript
const coolhand = new Coolhand({ apiKey: 'your-private-api-key' });

const { files } = await coolhand.searchReferencedFiles({ filePathContains: 'routes' });

const { sessions } = await coolhand.listReferencedFileSessions({ filePath: files[0].file_path });
```

`searchReferencedFiles` aggregates to one row per distinct `file_path`, ranked by `reference_count`
descending. `listReferencedFileSessions` is the per-file drill-down it intentionally omits — raw,
un-aggregated rows for one exact `file_path` — since file paths aren't URL-safe as a path segment
and so have no `GET .../:file_path` show route. Both are bounded to the last 90 days.

See [docs/llm-reference-search.md](./docs/llm-reference-search.md) for the full filter reference,
pagination, and error handling (including the retryable `504` both methods can throw under load).

### Link Feedback to an Optimization

`linkFeedback`, `bulkLinkFeedback` (batches of 100) and `unlinkFeedback` attach feedback to an
optimization as evidence. Private API key required. See [docs/feedback-links.md](./docs/feedback-links.md).

### Declare Workloads and Templates

Wrap LLM calls in `withContext({ reporter, workload, template }, fn)` to tell Coolhand which
workload and template they belong to, skipping log-to-template matching. `upsertWorkload` and
`upsertTemplate` create or rename them by key (private API key). See
[docs/declared-workloads.md](./docs/declared-workloads.md).

## Framework Integration

📚 **[Framework Integration Guide](./docs/framework-integration.md)** - Complete documentation for all supported frameworks

**Supported Frameworks:** Works with any Node.js framework (Express.js, NestJS, Fastify, Koa, AWS Lambda, Vercel Functions), extensively tested with Next.js/T3 Stack

### Quick Links by Framework:
- **[Next.js / T3 Stack](./docs/frameworks/nextjs.md)** - ✅ Production-ready
- **[Fastify](./docs/frameworks/fastify.md)** - ✅ Tested with working example app
- **[React Frontend](./docs/frameworks/react.md)** - 🧪 Frontend integration patterns
- **[Express.js](./docs/frameworks/express.md)** - 🧪 Needs testing
- **[NestJS](./docs/frameworks/nestjs.md)** - 🧪 Needs testing
- **[Koa.js](./docs/frameworks/koa.md)** - 🧪 Needs testing
- **[Serverless (AWS Lambda, Vercel, Netlify)](./docs/frameworks/serverless.md)** - 🧪 Needs testing

## Configuration Options

### Global Monitoring Options

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `apiKey` | string | *required* | Your Coolhand API key for authentication |
| `silent` | boolean | `true` | Whether to suppress console output |
| `debug` | boolean | `false` | Enable verbose logging (endpoint URL and payload size logged before each call) |
| `dryRun` | boolean | `false` | Skip all API submissions — no data is sent to Coolhand |
| `patternsFile` | string | `undefined` | Path to custom API patterns file |
| `excludeApiPatterns` | string[] | `DEFAULT_EXCLUDE_API_PATTERNS` | URL substrings (not globs) to exclude from monitoring — a request is skipped if its full URL contains any entry. See [Excluding endpoints](./docs/exclude-patterns.md). |
| `baseUrl` | string | `'https://coolhandlabs.com'` | Override the API host for self-hosted deployments. Must be `https://` (or `http://localhost` for local dev). |
| `requestTimeoutMs` | number | `30000` | Timeout for Coolhand API calls in milliseconds. Raise it for slow self-hosted backends. File uploads use a separate, longer limit. |

### Environment Variables

| Variable | Type | Default | Description |
|----------|------|---------|-------------|
| `COOLHAND_API_KEY` | string | *required* | Your Coolhand API key |
| `COOLHAND_SILENT` | `'true'` \| `'false'` | `'true'` | Whether to suppress console output |
| `COOLHAND_DEBUG` | `'true'` \| `'false'` | `'false'` | Enable verbose logging |
| `COOLHAND_DRY_RUN` | `'true'` \| `'false'` | `'false'` | Skip all API submissions (dry-run mode) |
| `COOLHAND_PATTERNS_FILE` | string | `undefined` | Path to custom API patterns file |
| `COOLHAND_BASE_URL` | string | `undefined` | Override the API host (e.g. `https://feedback.example.com`). Same rules as `baseUrl` option. |
| `COOLHAND_EXCLUDE_API_PATTERNS` | string | `undefined` | Comma-separated URL substrings (not globs) to exclude from monitoring. See [Excluding endpoints](./docs/exclude-patterns.md). |

### Instance-Based Monitoring Options

Same options as global monitoring, passed to the `Coolhand` constructor. Includes `baseUrl`.

## TypeScript Support

Full TypeScript support with exported types:

```typescript
import { Coolhand, CoolhandOptions, CoolhandCallData, CoolhandStats } from 'coolhand-node';

const monitor = new Coolhand({
  apiKey: 'your-api-key',
  silent: true,
  dryRun: false
});
```

## What Gets Logged

The monitor captures:

- **Request Data**: Method, URL, headers, request body
- **Response Data**: Status code, headers, response body
- **Metadata**: Timestamp, protocol used
- **LLM-Specific**: Model used, token counts, temperature settings

Headers containing API keys are automatically sanitized for security.

## Supported Libraries

The monitor works with any Node.js library that makes HTTP(S) requests to LLM APIs, including:

- OpenAI official SDK
- Anthropic SDK
- Google AI SDK
- GitHub Models (via OpenAI SDK pointed at `models.github.ai` or `models.inference.ai.azure.com`)
- Vertex AI (native Gemini and OpenAI-compatible endpoints on `aiplatform.googleapis.com`)
- OpenRouter (`openrouter.ai`, unified access to 200+ models)
- OpenCode (`opencode.ai`, OpenCode Zen model gateway)
- Cloudflare AI Gateway (`gateway.ai.cloudflare.com`, proxying any upstream provider)
- Azure OpenAI (`*.openai.azure.com`, dedicated Azure OpenAI resources)
- Azure AI Services and Azure AI Foundry (`*.cognitiveservices.azure.com`, `*.services.ai.azure.com` — `/openai/`, `/models/` and `/api/projects/` inference paths only; serverless endpoints on `*.inference.ai.azure.com` and `*.models.ai.azure.com`)
- Azure Machine Learning managed online endpoints (`*.inference.ml.azure.com`)
- DeepSeek (`api.deepseek.com`)
- Mistral (`api.mistral.ai`)
- Perplexity (`api.perplexity.ai`)
- xAI (`api.x.ai`)
- Cohere (`api.cohere.com`, `api.cohere.ai` — v2 chat and v1/v2 embed endpoints only)
- Ollama (self-hosted at port `11434`, or `ollama.com` — chat, generate and embedding endpoints only)
- Amazon Bedrock (`bedrock-runtime.<region>.amazonaws.com`, plus `.amazonaws.com.cn`, the `.api.aws` dual-stack hosts and the `bedrock-runtime-fips.<region>` variants — model invoke, Converse and OpenAI-compatible endpoints)
- ElevenLabs (`api.elevenlabs.io`)
- TypeSafe Jev (`api.typesafe.ai`, the System One `/v1/systemone` endpoint)
- LangChain
- Direct `fetch()` calls
- `https`/`http` module usage
- Any other HTTP client

## Custom AI Providers

Add support for custom AI providers by creating a patterns file:

```javascript
import Coolhand from 'coolhand-node';

const monitor = new Coolhand({
    apiKey: 'your-api-key',
    patternsFile: './my-patterns.json'
});
```

Example patterns file (`my-patterns.json`):

```json
{
  "patterns": [
    {
      "name": "My Custom AI",
      "domains": ["api.mycustomai.com"],
      "headers": {
        "authorization": "[REDACTED]",
        "api-key": "[REDACTED]"
      }
    }
  ]
}
```

A `domains` match applies to **every** path on that host — `paths` isn't a further restriction on top of it. `paths` only matters on its own, as a fallback for hosts that didn't match any pattern's `domains` at all, and only when the pattern explicitly opts in via `allowPathMatchAcrossDomains: true` (off by default, since a wrong opt-in lets unrelated hosts that happen to share a path fragment — e.g. `/v1/chat` — get captured and forwarded to Coolhand). Without that flag, a pattern's `paths` field (like `"My Custom AI"`'s above) has no effect.

The built-in Cohere, TypeSafe Jev, Bedrock and Ollama patterns only match specific paths (`requiresPathMatch`). For that option, `ports`, `*` wildcard domains, and a custom Ollama port, see the [Global Monitoring Guide](./docs/global-monitoring.md).

## Monitoring Statistics

Track monitoring statistics in your application:

```javascript
import { getGlobalStats } from 'coolhand-node';

setInterval(() => {
  const stats = getGlobalStats();
  console.log(`AI Calls: ${stats.interceptedCalls}, Total Requests: ${stats.totalRequests}`);
}, 60000);
```

Testing that interception actually happened (e.g. in your own CI) needs a delta, not a raw check — `coolhand-node/test-utils` exports `captureInterceptionSnapshot()`/`assertInterceptionOccurred()` for exactly that. This only observes the global monitoring path (`initializeGlobalMonitoring()` / `coolhand-node/auto-monitor`) — it does not see requests made through an instance-based `new Coolhand({...})` monitor, which keeps its own separate counter via `coolhand.getStats()`. See [docs/global-monitoring.md](./docs/global-monitoring.md)'s Troubleshooting section.

## Dry-Run Mode

Use `dryRun: true` (or `COOLHAND_DRY_RUN=true`) to prevent any data from being sent to Coolhand — useful for CI environments or initial integration testing:

```javascript
// Via environment variable
// Set COOLHAND_DRY_RUN=true in .env, then:
import 'coolhand-node/auto-monitor';

// Or via manual initialization
import { initializeGlobalMonitoring } from 'coolhand-node';

await initializeGlobalMonitoring({
  apiKey: 'your-api-key',
  dryRun: true
});
```

When dry-run mode is enabled:
- All API calls to Coolhand are skipped
- Log messages indicate what would have been sent
- No data reaches Coolhand servers

## Debug Mode (Verbose Logging)

Use `debug: true` (or `COOLHAND_DEBUG=true`) to enable extra logging — the endpoint URL and payload size are printed before each outbound call. Data is still submitted normally.

```javascript
await initializeGlobalMonitoring({
  apiKey: 'your-api-key',
  debug: true  // extra logs, data still sent
});
```

### Migrating from v0.3.x to v0.4.0

The `environment` option has been removed. Use `baseUrl` instead:

```ts
// before (≤0.3.x)
new Coolhand({ apiKey, environment: 'local' });
initializeGlobalMonitoring({ apiKey, environment: 'local' });

// after (≥0.4.0)
new Coolhand({ apiKey, baseUrl: 'http://localhost:3000' });
initializeGlobalMonitoring({ apiKey, baseUrl: 'http://localhost:3000' });
```

`environment: 'production'` can simply be removed — the default endpoint (`https://coolhandlabs.com`) is unchanged.

### Migrating from v0.4.x

Prior to v0.5.0, `debug: true` suppressed all API submissions. This behavior has been renamed to `dryRun: true`. If you previously used `debug: true` to prevent data from being sent, replace it with `dryRun: true`. Passing `debug: true` without `dryRun: true` will emit a `console.warn` deprecation notice.

## Advanced Usage

### Modular Architecture

Access individual services for advanced use cases:

```typescript
import { PatternMatchingService, LoggingService } from 'coolhand-node';

// Use pattern matching independently
const patternService = new PatternMatchingService('./custom-patterns.json');
const match = patternService.matchesAPIPattern(requestOptions);

// Use logging service independently
const loggingService = new LoggingService({
  apiKey: 'your-key',
  silent: false,
  dryRun: false
});
```

## API Key

🆓 **Sign up for free** at [coolhandlabs.com](https://coolhandlabs.com/) to get your API key and start monitoring your LLM usage.

**What you get:**
- Complete LLM request and response logging
- Usage analytics and insights
- Feedback collection and quality scoring
- No credit card required to start

## Error Handling

Write methods (`logRequest`, `createFeedback`) never throw — a failed API call, invalid key, or
network issue is logged to console and resolves to `null` instead of interrupting your
application.

`uploadClientFile` follows the same null-on-failure convention for API/network errors, but throws
if global `fetch` is unavailable (Node.js < 18) — there's no fallback path for multipart uploads,
unlike `logRequest`/`createFeedback`'s JSON requests. Unlike those two, it requires your **private**
API key (the public key 401s) — same as the read methods below. See
[docs/client-file-upload.md](./docs/client-file-upload.md).

`listClientFiles`, `downloadClientFile` and `updateClientFileStatus` throw like the read methods,
but need a client admin's **per-user** API key rather than the client-level private key.

Read methods (`searchFeedback`, `getFeedback`, `searchLogs`, `getLogContent`, `failureSummary`, `searchTemplates`,
`getTemplate`, `listStepTemplates`, `getStepTemplate`, `listOptimizations`, `getOptimization`, `searchWorkloads`, `getWorkload`, `getRealizedSavings`, `getApprenticeComparison`, `searchReferencedFiles`, `listReferencedFileSessions`, `searchHelpArticles`, `getHelpArticle`, `listHelpCategories`, `searchModels`, `getModel`) throw instead, since callers
need to react to the result — a non-2xx response throws an `HttpError` with the status code
attached; see [docs/feedback-search.md](./docs/feedback-search.md),
[docs/log-search.md](./docs/log-search.md), [docs/template-search.md](./docs/template-search.md), [docs/step-templates.md](./docs/step-templates.md), [docs/optimizations.md](./docs/optimizations.md),
[docs/workload-search.md](./docs/workload-search.md), [docs/savings.md](./docs/savings.md), [docs/apprentice-comparison.md](./docs/apprentice-comparison.md), [docs/llm-reference-search.md](./docs/llm-reference-search.md) and [docs/help-center.md](./docs/help-center.md) and [docs/model-catalog.md](./docs/model-catalog.md) for details.
`upsertWorkload` and `upsertTemplate` also throw (invalid keys, or an `HttpError` such as `422` for a
taken name); see [docs/declared-workloads.md](./docs/declared-workloads.md).
The experiment reads and writes (`listExperiments`, `getExperiment`, `getExperimentByKey`,
`registerExperiment`, `updateExperiment`) throw the same way. The experiment service
(`coolhand.experiments`) and `experimentStatus` never throw: they log and drop, or resolve to `null`;
see [docs/experiments.md](./docs/experiments.md).

## Security

- API keys and other credentials in request headers, URL query strings and request and response bodies (Azure OpenAI "On Your Data" datastore credentials, MCP tokens, realtime client secrets, OAuth tokens) are automatically redacted; see [docs/global-monitoring.md](./docs/global-monitoring.md) for the full list. Data you submit yourself through `logRequest()` is redacted the same way; see [docs/manual-submission.md](./docs/manual-submission.md#redaction)
- No sensitive data is exposed in logs
- Dry-run mode (`dryRun: true`) prevents any data from being sent to external servers

## Documentation

- **[Framework Integration Guide](./docs/framework-integration.md)** - Complete setup for all frameworks. (Well, some are more complete than others.)
- **[Global Monitoring Guide](./docs/global-monitoring.md)** - Advanced global monitoring features. Even easier than asking your favorite LLM coding tool to do it for you.
- **[React Integration Guide](./docs/frameworks/react.md)** - Frontend integration patterns. We won't ask about how you are planning to keep your API keys secret.
- **[Excluding Endpoints](./docs/exclude-patterns.md)** - How `excludeApiPatterns` matches (substrings, not globs) and how to avoid over-matching.
- **[Manual Submission API](./docs/manual-submission.md)** - Submit captured LLM requests outside of automatic monitoring (e.g. from a CLI tool).
- **[Client Files API](./docs/client-file-upload.md)** - Upload a slide deck, report, or document to Coolhand; client admins can list, download and publish them.
- **[Reading Feedback (Search + Get)](./docs/feedback-search.md)** - Search and fetch previously submitted feedback records using the private API key.
- **[Reading Logs (Search + Get Content)](./docs/log-search.md)** - Search logged requests and fetch full input/output content using the private API key.
- **[Reading Workloads (Search)](./docs/workload-search.md)** - List workloads with cost and performance metrics using the private API key.
- **[Reading Realized Savings](./docs/savings.md)** - Get what switching templates or models has saved you, in total and per workload, using the private API key.
- **[Comparing a Squishling Apprentice](./docs/apprentice-comparison.md)** - Compare an apprentice LLM with its Ruby champion from what people did with the champion's answers, using the private API key.
- **[Reading Templates (Search + Get)](./docs/template-search.md)** - Search LLM request templates and fetch a single one, prompt patterns included, using the private API key.
- **[Reading Step Templates (List + Get)](./docs/step-templates.md)** - List the skills and recurring steps detected in captured agent sessions, with run and efficiency metrics, using the private API key.
- **[Reading Optimizations (List + Get)](./docs/optimizations.md)** - List and fetch Coolhand's optimization recommendations, including how each was completed or dismissed, using the private API key.
- **[Reading Referenced Files (Search + Sessions)](./docs/llm-reference-search.md)** - Search files your logged requests reference, and drill down to the individual sessions for one file, using the private API key.
- **[Reading the Help Center (Search + Get + Categories)](./docs/help-center.md)** - Search and read Coolhand's help center articles, with no API key required.
- **[Reading the Model Catalog (Search + Get)](./docs/model-catalog.md)** - Search Coolhand's public model and pricing catalog and fetch one model's full pricing record, with no API key required.
- **[Linking Feedback to an Optimization](./docs/feedback-links.md)** - Attach feedback to an optimization as evidence, singly or in bulk, using the private API key.
- **[Experiments (A/B Tests)](./docs/experiments.md)** - Register, read and end A/B tests, report Squishling's experiment events in batches, check whether an experiment should still run, and tag captured calls with an arm.
- **[Declared Workloads and Templates](./docs/declared-workloads.md)** - Declare which workload and template captured calls belong to with `withContext`, and create or rename them by key.
- **[diagnostics_channel Interception (design)](./docs/diagnostics-channel-interception.md)** - Design exploration of a structural fix for requests that bypass global monitoring.

## Related Packages

- **Frontend (Feedback Collection Widget)**: [coolhand-js](https://github.com/Coolhand-Labs/coolhand-js) - Frontend feedback widget for collecting user feedback on AI outputs
- **Ruby**: [coolhand gem](https://github.com/Coolhand-Labs/coolhand-ruby) - Coolhand monitoring for Ruby applications
- **Python**: [coolhand package](https://github.com/Coolhand-Labs/coolhand-python) - Coolhand monitoring for Python applications

## About Coolhand Labs

[Coolhand Labs](https://coolhandlabs.com) builds observability and feedback tooling for AI-powered applications. Our platform helps teams monitor LLM usage, collect structured human feedback, and improve output quality over time — across every provider and framework.

## Community

- **Questions?** [Create a discussion](https://github.com/coolhand-io/coolhand-node/discussions)
- **Issues?** [Report bugs](https://github.com/coolhand-io/coolhand-node/issues)
- **Contribute?** [Submit a pull request](https://github.com/coolhand-io/coolhand-node/pulls)
