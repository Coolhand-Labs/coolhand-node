# Comparing a Squishling Apprentice With Its Ruby Implementation

`getApprenticeComparison()` compares a Squishling method run in apprentice mode (an LLM shadowing the
Ruby implementation, the champion, which still answers every call) with the champion, using what
people did with the champion's answers. It is read-only.

**Auth:** requires your **private** API key. The public key is refused with a `401`.

## `getApprenticeComparison(params?)`

```typescript
import { Coolhand } from 'coolhand-node';

const coolhand = new Coolhand({ apiKey: 'your-private-api-key' });

const { summary, examples, pagination } = await coolhand.getApprenticeComparison({
  workloadId: 'xwjm0lgsdmy4',
  category: 'unresolved_disagreement',
  per: 50
});
summary.comparison.verdict; // 'insufficient_data' | 'no_difference' | 'apprentice_better' | 'champion_better'
```

| Option | Type | Notes |
|---|---|---|
| `workloadId` | `string` | Workload hashid. An unknown workload is a `422`. |
| `since` | `Date \| string` | Start of the window. Default: 30 days before `until`. |
| `until` | `Date \| string` | End of the window. Default: now. `since` must be before `until`, at most 180 days apart. |
| `category` | `ApprenticeComparisonCategory` | Filters `examples` only; `summary` is unaffected. `unresolved_disagreement` examples come highest apprentice confidence first, the rest newest first. An unknown value is a `422`. |
| `answerKey` | `string` | The answer field compared. Default: the first field ending in `_id`. |
| `page` | `number` | Page of `examples`. |
| `per` | `number` | Examples per page (default 25, max 100). Sent as `per`. |

### Return value

`Promise<ApprenticeComparisonResponse>`:

- `summary`: `answer_key`, `window`, `calls`, `calls_without_answer_key`, `agreement_rate`,
  `disagreements`, `label_coverage`, `truncated` (the server's call cap was hit, so `summary` covers only the newest calls in the window), `counts` (calls per category), `comparison` (the
  server's paired exact sign test: `apprentice_right`, `champion_right`, `legacy_apprentice_right`,
  `decisive`, `min_decisive`, `p_value`, `verdict`), and the open-ended `by_champion_answer` and
  `by_apprentice_confidence` breakdowns. The verdict is computed by the server, never by the SDK.
- `examples`: one page of calls (`log_id`, `call_id`, `created_at`, `category`, `agree`,
  `apprentice_answer`, `champion_answer`, `apprentice_confidence`, `human_answer`, `evidence`,
  `human_feedback_id`).
- `pagination`: read from the `X-Page`/`X-Per-Page`/`X-Total-Count`/`X-Total-Pages` headers, which
  count `examples`, not `summary`.

A window with no apprentice calls is a normal result with `summary.calls` of `0` and no examples.

## Errors

Throws an `HttpError` (exported from `coolhand-node`) on a non-2xx response, with the HTTP status on
`status`:

| Status | When |
|---|---|
| `401` | No API key, an invalid key, or the public key |
| `422` | Unknown `category` or `workloadId`, or a bad window. Body: `{ errors: { field: [messages] } }` |
| `504` | The comparison timed out. Shorten the window or pass `workloadId` |
