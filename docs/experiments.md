# Experiments (A/B Tests)

Coolhand tracks A/B tests ("experiments"): ones it detects in your traffic, ones you register over
the API, and ones Squishling runs on live calls. Coolhand scores each one nightly against its
`primary_metric` and records a verdict. The SDK covers three parts:

- **Register, read and end** experiments with your **private** API key.
- **The experiment service** (`coolhand.experiments`): sends Squishling-style registrations,
  exposures and endings in batches with the ingest (public) key, and checks whether an experiment
  should still run (`experimentStatus`).
- **Experiment tags** on captured logs, so an arm can be scored on the calls you tag with it.

## Register, read and end (private API key)

```ts
import { Coolhand } from 'coolhand-node';

const coolhand = new Coolhand({ apiKey: process.env.COOLHAND_PRIVATE_API_KEY! });

const experiment = await coolhand.registerExperiment({
  key: 'checkout-copy',
  name: 'Shorter checkout copy',
  hypothesis: 'Shorter copy gets better feedback',
  primary_metric: 'feedback',
  evaluate_at: new Date('2026-12-21T00:00:00Z'),
  arms: [
    { key: 'control', role: 'champion', template_id: 'tmpl_hashid' },
    { key: 'short', role: 'challenger' } // scored on the logs you tag with it
  ]
});

const { experiments, pagination } = await coolhand.listExperiments({ status: 'running', per: 50 });
const byKey = await coolhand.getExperimentByKey('checkout-copy');   // by your key
if (experiment) { // null on a dry run
  const same = await coolhand.getExperiment(experiment.id);         // by hashid
  await coolhand.updateExperiment(experiment.id, { status: 'concluded' });
}
```

| Method | Endpoint | Notes |
|---|---|---|
| `listExperiments(params?)` | `GET /api/v2/experiments` | Filters: `status`, `origin`, `kind`, `workloadId`, `q` (case-insensitive substring of the key or name; blank is ignored), `page`, `per` (max 100). Returns `{ experiments, pagination }`, pagination read from the `X-*` headers. |
| `getExperiment(id)` | `GET /api/v2/experiments/{id}` | Adds `result` (the last evaluation), `revisions` and each arm's `live` traffic. |
| `getExperimentByKey(key)` | `GET /api/v2/experiments/by_key/{key}` | With the ingest key the server returns only the status fields, and only for experiments Squishling reported; use `experimentStatus(key)` for that. Each `/`-separated part of the key is URL-encoded on its own (`a#b/c` → `a%23b/c`). A key with an empty, `.` or `..` part (`a/`, `a//b`, `a/../b`) can't be put in that path, so it is refused before sending. |
| `registerExperiment(params)` | `POST /api/v2/experiments` | 2-10 `arms`, exactly one `champion`. `Date`s are sent as ISO 8601. |
| `updateExperiment(id, params)` | `PATCH /api/v2/experiments/{id}` | `name`, `hypothesis`, `primary_metric`, `evaluate_at`, or `status: 'concluded' \| 'cancelled'`. An ended test can't be reopened. |

The bodies use the wire's snake_case field names (`evaluate_at`, `template_id`); the list filters
are camelCase like the other read methods. Every method throws an `HttpError` with `status` on a
non-2xx response: `401` for a missing, invalid or public key, `404` for an unknown id or key (or
another client's), and `422` (`{ errors: { field: [messages] } }`) for an invalid filter or body.
`registerExperiment` and `updateExperiment` resolve to `null` on a dry run.

An arm registered without a template is scored on tagged logs: send its `declared.experiment`
value (on the arm in the response) as the experiment tag on its calls; see below.

### Reading an evaluation

`result` is `{}` until the first nightly evaluation has run. After that it has the `window` of
traffic it scored and, in `metrics`, every metric as a map of arm key to that arm's score:

```ts
const { result } = await coolhand.getExperiment(id);
for (const [metric, arms] of Object.entries(result.metrics ?? {})) {
  for (const [arm, score] of Object.entries(arms ?? {})) {
    console.log(metric, arm, score.value, score.delta, score.confidence, score.p_winner, score.note);
  }
}
```

Every score has `n`, `value`, `delta` (against the champion), `z`, `confidence` (`0.9`, `0.95`,
`0.99` or `null`), `p_winner` (the probability the arm is best) and `note` (why a difference wasn't
tested). Rate metrics (`correctness_pass_rate`, `feedback`, `failures`) add `conversions`; average
metrics (`correctness_score`, `cost`, `latency`) add `mean` and `stddev`. Fields the server adds
later, on the experiment, in `result` or in a score, are returned as they are, so they reach you
without an SDK update.

### Live traffic per arm

On the detail view (`getExperiment`, `getExperimentByKey` with the private key, and what
`registerExperiment` and `updateExperiment` return) every arm has a `live` object: its traffic so far, counted from its logs
the way the next score will count them. The list does not carry it.

```ts
const { arms } = await coolhand.getExperiment(id);
for (const { key, live } of arms) {
  console.log(key, live.calls, live.failures, live.cost.mean, live.latency_ms.mean, live.latency_ms.coverage);
}
```

`live` has `as_of` (when it was computed), `exposures` (what Squishling reported for the arm: `null`
unless the experiment comes from Squishling, `0` for registered but none received yet),
`first_exposure_at` and `latest_exposure_at` (both nullable), `calls`, `failures`, and `cost` and
`latency_ms`, each `{ n, total, mean, coverage }`. `n` counts successful calls with a price or a
latency; `total` and `mean` are `null` when there are none; `coverage` is the share (0 to 1) of the
arm's successful calls that carry the value, `null` when there are no successful calls. A low
`coverage` means the value is not being captured on every call. To list the logs behind an arm, pass
its `declared.experiment` to `searchLogs({ experimentKey, experimentArm })`.

## The experiment service (ingest key)

`coolhand.experiments` takes Squishling's experiment events and sends them, unchanged, to
`POST /api/v2/experiment_events` with the key the SDK is configured with. The ingest key is enough.

```ts
coolhand.experiments.register({ type: 'experiment.registered', experiment_key, fingerprint, /* ... */ });
coolhand.experiments.expose({ type: 'experiment.exposure', experiment_key, fingerprint, arm, /* ... */ });
coolhand.experiments.ended({ type: 'experiment.ended', experiment_key, fingerprint, ended_at });

await coolhand.flush(); // before process.exit(), or in a shutdown handler
```

- Each method queues the event and returns at once; nothing is awaited and **nothing ever throws**.
  The event's `type` must match the method, or the event is dropped with a warning.
- Events queued in one turn of the event loop are sent together: up to 500 per request, at most 50
  of them registrations and endings (the rest wait for the next request), and under the 10MB body
  limit. One request is in flight at a time. An event over the server's 128KB per-event limit is
  dropped with a warning instead of being sent.
- A network error, `429` or `5xx` is retried once after a second. The server dedupes exposures and
  endings and upserts registrations, so a resent batch is safe. Any other failure drops the batch
  and is written to `console.error` (whatever `silent` is, like a failed log submission).
- The server answers with one result per event; each `rejected` one is logged with its type, key,
  `call_id` or fingerprint, and errors. The rest of the batch is unaffected.
- At most 10,000 events (and 32 MiB of serialized events, not counting the one batch being sent) are held; past either limit, new ones are dropped with a warning.
- Pending events keep the process alive until they are sent, so a script that simply ends still
  sends them. `process.exit()` does not wait: call `await coolhand.flush()` first (it waits for
  experiment events only; captured logs are sent as each call completes). `flush()`
  resolves once the queue is empty, including events queued while it runs.
- While Coolhand is unreachable, each batch can take two request timeouts (`requestTimeoutMs`,
  30 seconds by default) before it is dropped, and batches go one at a time, so a large backlog
  can hold a process open for minutes. Lower `requestTimeoutMs`, or race `flush()` against your own
  deadline, if that matters.

A batch dropped after a failed request goes to `console.error` whatever `silent` is; rejected,
oversized and wrong-type events and the full-queue notice go to `console.warn` unless `silent`
(the default). The event fields are in the API
reference (`Report Experiment Events`) and in the `ExperimentRegisteredEvent`,
`ExperimentExposureEvent` and `ExperimentEndedEvent` types.

### Should it still run?

```ts
const status = await coolhand.experimentStatus('TicketTriage#call/haiku_is_enough');
if (status?.status !== 'running') { /* use the champion */ }
```

`experimentStatus(key)` reads `GET /api/v2/experiments/by_key/{key}` and returns `{ key, status,
started_at, evaluate_at, ended_at, revisions }`, where each revision (one per fingerprint) has its own
`status`. It works with either key; with the ingest key the server answers only for experiments
Squishling reported. It resolves to `null` for an unknown key, any error or a timeout, and never
rejects. It gives up after 5 seconds (or `requestTimeoutMs`, if lower). Each answer is cached per
key for 60 seconds (the server's `Cache-Control: max-age`); a 404, timeout or other failure for 5
seconds. Concurrent calls for one key share a request. `registerExperiment` and `updateExperiment`
drop the cached answer for the key they wrote. A key with an empty, `.` or `..` part (`a/`, `a//b`,
`a/../b`) can't be put in the by_key path, so `experimentStatus` always resolves to `null` for it
without asking; keep Squishling experiment keys free of those.

## Experiment tags on captured logs

Declare the arm a call ran under with `withContext`; every log captured inside is sent with
`declared.experiment = { key, arm, fingerprint }`, even with no workload or template declared.

```ts
await withContext(
  { experiment: { key: 'TicketTriage#call/haiku_is_enough', arm: 'challenger', fingerprint: '3f9a1c2b4d5e' } },
  () => anthropic.messages.create({ /* ... */ })
);
```

See [declared-workloads.md](./declared-workloads.md#experiment-tags) for the rules.
