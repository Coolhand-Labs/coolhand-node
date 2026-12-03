# Reading the Model Catalog

`ModelCatalogService` reads Coolhand's public model and pricing catalog: every inference model the
platform knows about, with its per-token costs, context window and capabilities. On the wire the
resource is `inference_apis` (`GET /api/v2/inference_apis` and `/:slug`). It is read-only.

**Auth:** none required, but anonymous callers are limited to **1 request per minute per IP**. Like
the help center, this service can be constructed with no key, and without a `Coolhand` instance
(whose constructor requires one):

```typescript
import { ModelCatalogService } from 'coolhand-node';

const catalog = new ModelCatalogService();                 // anonymous
const keyed = new ModelCatalogService({ apiKey: 'your-private-key' }); // lifts the rate limit
```

- No key is configured: no `X-API-Key` header is sent, and the calls work, limited to 1 request per
  minute per IP. Beyond that the server answers `429` ("Rate limit exceeded. Maximum 1 request per
  minute.").
- Only your **private** API key lifts the limit. A public API key does not: it is meant to be
  published, so it cannot prove identity, and the call is still limited.
- A key is sent as `X-API-Key` when `apiKey` is passed, else when `COOLHAND_API_KEY` is set. Pass
  `apiKey: ''` to force an anonymous call even when `COOLHAND_API_KEY` is set.
- A key the server does not recognise is a `401`, even though the endpoint is public. It is thrown,
  not retried anonymously. The server checks the anonymous per-IP limit first, so you get a `429`
  instead when that IP has already used its one request for the minute.
- The whole catalog comes back in one call, so cache the result instead of calling repeatedly.

A `Coolhand` instance exposes the same methods (`coolhand.searchModels(...)`, `coolhand.getModel(...)`)
and sends its own key, which lifts the limit only if it is the private key.

## `searchModels(params)`

```typescript
const models = await catalog.searchModels({
  provider: 'openai',
  capability: ['vision', 'function_calling'],
  sort: 'per_input_cost asc',
  predicates: { context_window_gteq: 100000 }
});
```

`params: SearchModelsParams` — all optional:

| Field | Type | Sent as | Description |
|---|---|---|---|
| `sourceApi` | `string` | `q[source_api_eq]` | Exact source API |
| `provider` | `string` | `q[provider_eq]` | Exact provider |
| `model` | `string` | `q[model_cont]` | Substring of the model name |
| `modelType` | `string` | `q[model_type_eq]` | Exact model type |
| `sort` | `string` | `q[s]` | Ransack sort expression, e.g. `per_input_cost asc` |
| `capability` | `string \| string[]` | `capability` | Required capabilities, comma-joined |
| `inputModality` | `string \| string[]` | `input_modality` | Accepted input modalities, comma-joined |
| `outputModality` | `string \| string[]` | `output_modality` | Produced output modalities, comma-joined |
| `availableForBakeoff` | `boolean` | `available_for_bakeoff` | `true` returns only bake-off models, `false` only the others; omit for no filter. `false` is sent as `false` |
| `includeDeprecated` | `boolean` | `include_deprecated` | `false` hides models already retired (one with a future `deprecated_at` is still returned); the server includes them by default. `false` is sent as `false` |
| `predicates` | `Record<string, string \| number \| boolean>` | `q[<key>]` | Any other Ransack predicate; named fields win on a clash |

Blank or empty capability/modality lists are omitted. The server accepts only known values: capabilities are `function_calling`, `structured_output`, `reasoning`, `vision`, `streaming` and `caching`, and an unknown capability or modality is a `400`. The Ransackable fields are `source_api`,
`model`, `display_name`, `provider`, `deprecated_at`, `updated_at`, `slug`, `model_type`,
`size_tier`, `context_window`, `max_output_tokens`, `weights_access`, `weights_license`,
`knowledge_cutoff` and the cost fields (`per_input_cost`, `per_output_cost`, `per_input_cost_batch`,
`per_output_cost_batch`, `per_cached_input_cost`, `per_reasoning_output_cost`, and more). Combine them
with Ransack predicates (`_eq`, `_lt`, `_gteq`, `_cont`, ...) through `predicates`.

### Return value

`Promise<ModelCatalogEntry[]>` — the bare array the endpoint renders. **There is no pagination**:
every match comes back in one response. A body that is not an array throws.

```typescript
{
  slug: 'openai-gpt-4o',
  source_api: 'openai',
  provider: 'openai',
  model: 'gpt-4o',
  display_name: 'GPT-4o',
  context_window: 128000,
  per_input_cost_per_token: 0.0000025,
  per_output_cost_per_token: 0.00001
}
```

Every row carries its `slug`, so a search result feeds `getModel` directly:
`getModel(models[0].slug)`.

Costs are per token. Fields the server adds later are kept on the object (`ModelCatalogEntry` has an
index signature). Decimal costs may arrive as numbers or strings, so wrap them in `Number()` before
doing arithmetic.

## `getModel(slug)`

```typescript
const model = await catalog.getModel('openai-gpt-4o');
model.pricing_tiers; model.edge_model; model.downstep_model; model.history;
```

Returns a `ModelDetail`: the list fields plus batch and reasoning costs, `pricing_tiers`,
`edge_model`, `downstep_model` and `history`. Throws before any request if `slug` is blank or a bare
`.`/`..`. An unknown slug throws an `HttpError` with `status: 404`.

## Errors

Both throw on network failure or a non-JSON body. A non-2xx response throws an `HttpError` whose
`status` holds the HTTP status code: `400` for a bad filter, `401` for an invalid key, `404` for an
unknown slug, `429` when the anonymous rate limit (1 request per minute per IP) is exceeded.

## Verifying against a live server

`test/live/model-catalog.live.ts` runs against a real server. It needs no key, but makes about eight
requests, so with the 1-per-minute anonymous limit it hits the `429` unless you set
`COOLHAND_LIVE_API_KEY` to your private key:

```bash
COOLHAND_LIVE_BASE_URL=http://127.0.0.1:3111 COOLHAND_LIVE_API_KEY=your-private-key pnpm exec jest --config jest.live.config.cjs --runInBand --testPathPatterns 'test/live/model-catalog'
```
