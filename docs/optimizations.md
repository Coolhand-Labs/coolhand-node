# Reading Optimizations (List + Get)

An optimization is one of Coolhand's recommendations for cheaper, faster or better prompts and
workflows. `listOptimizations()` and `getOptimization()` are read-only. Linking feedback to an
optimization is separate: see [feedback-links.md](./feedback-links.md).

**Auth:** both require your **private** API key; the public key returns `401`.
The client is derived from the key; there is no `clientId` parameter.

## `listOptimizations(params)`

```typescript
import { Coolhand } from 'coolhand-node';

const coolhand = new Coolhand({ apiKey: 'your-private-api-key' });

const { optimizations, pagination } = await coolhand.listOptimizations({
  status: 'proposed',
  category: 'cost_reduction',
  sortBy: 'impact_desc',
  page: 1
});
```

| Field | Type | Description |
|---|---|---|
| `status` | `'draft' \| 'proposed' \| 'dismissed' \| 'completed' \| 'queued'` | Only optimizations in this status |
| `optimizationType` | `'improvement' \| 'suggestion' \| 'setup' \| 'error_fix' \| 'operational' \| 'wildcard_report'` | Only this type |
| `category` | `'cost_reduction' \| 'quality_improvement' \| 'maintenance' \| 'feature_suggestion' \| 'best_practices' \| 'model_deprecation' \| 'system_one_migration' \| 'task_decomposition' \| 'runtime_tool_install'` | Only this category |
| `templateId` | `string` | Only optimizations on this template (hashid) |
| `workloadId` | `string` | Only optimizations on templates in this workload (hashid) |
| `optimizationId` | `string` | Only this optimization (hashid) |
| `search` | `string` | Case-insensitive substring match against title, analysis or plan |
| `daysBack` | `number` | Created (or reopened) within this many days |
| `sortBy` | `'impact_desc' \| 'complexity_asc' \| 'created_at_desc'` | Sort order (default `impact_desc`, highest impact first) |
| `page` | `number` | Page number, 1-based |
| `per` | `number` | Page size (default 25, max 100) |

Returns `{ optimizations, pagination }`. The endpoint renders a bare array; `pagination` is read from
the `X-Page`/`X-Per-Page`/`X-Total-Count`/`X-Total-Pages` response headers, in the same shape
`searchLogs` and `searchTemplates` return.

## `getOptimization(id)`

```typescript
const optimization = await coolhand.getOptimization('a1b2c3');
if (optimization.status === 'proposed') {
  console.log(optimization.agent_instructions);
}
```

`id` is the hashid from the list. The response has the list shape plus `agent_instructions`, a
markdown brief, only while `status` is `proposed`.

## Fields

Always present: `id`, `title`, `status`, `optimization_type`, `created_at` (ISO 8601 UTC), and the
nullable `category`, `complexity` (`low_complexity`, `medium_complexity` or `high_complexity`), `impact`
(`low_impact`, `medium_impact` or `high_impact`), `client_name`, `template_id`, `template_name` and
`workload_name` (`null` when unknown).

The rest are **omitted, never `null`**, when they do not apply, so check for `undefined`:

| Field | Present when |
|---|---|
| `optimization_thesis` | the optimization has one |
| `dismissal_explanation`, `reason_code`, `dismissed_by` | it was dismissed with an explanation, a reason code (`not_relevant`, `already_done`, `wrong_analysis`, `insufficient_context`, `too_risky`, `not_now` or `other`), or by a known person |
| `dismissed_at` | `status` is `dismissed` |
| `reopen_explanation`, `reopened_at` | it was reopened once |
| `warnings` | something needs a reviewer's attention, e.g. feedback linked from another workload. Each has `kind`, `message` and `created_at`; the rest depends on `kind` (`cross_workload_link` adds `reason`, `feedback_ids` and `feedback_workload_ids`, `pr_closed_unmerged` adds `pr_url`), and new kinds can appear |
| `pr_number`, `pr_url` | a pull or merge request is linked |
| `assignment` | a proposed optimization someone says they are working on: `{ assigned_to, assigned_at, days_ago, stale, work_item_url? }`. It is only a hint; when `stale` is `true` it has gone unresolved for 7 days or more, so check before relying on it |
| `completion_note`, `completed_by` | a completion note exists, or a known person completed it |
| `work_item_url` | `status` is `completed` and one was recorded |
| `completion_source` | `status` is `completed`: `detected` (seen in LLM traffic), `fixed_by_client` (an agent or person reported it, or the fix was found already merged in your repository), `merged_change_suggestion` (a Coolhand change suggestion was merged) or `manual` |
| `completed_at` | `status` is `completed` (ISO 8601 UTC) |

`dismissed_by`, `completed_by` and `assignment.assigned_to` are `{ name, type }` where `type` is
`user` or `coolhand`.

## Errors

Both methods throw an `HttpError` whose `status` holds the HTTP status: `401` (missing, invalid or
public key), `404` (`getOptimization`: unknown id or another client's; `listOptimizations`: an
`optimizationId`, `templateId` or `workloadId` that is not yours, which looks the same as not
existing), `422` (`listOptimizations`: an invalid `sortBy`, `status`, `optimizationType`,
`category` or `daysBack`) and `504` (a query exceeded the statement timeout; retryable). `getOptimization`
also throws before any request if `id` is blank.
