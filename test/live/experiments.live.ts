/**
 * End-to-end proof of the experiments API against a REAL Coolhand server. Nothing here is mocked.
 *
 * The ingest-key block (the experiment service, the status read and experiment tags on logs) needs
 * COOLHAND_LIVE_INGEST_KEY; the private-key block needs COOLHAND_LIVE_API_KEY. Each block runs only
 * when its key is set, and the file fails if neither is, so it can't quietly prove nothing. Keys are
 * read from the environment and never written down. Every experiment it reports uses a fresh key.
 *
 * Run it with `pnpm run test:live` (see `templates.live.ts` for why it is not part of `pnpm test`).
 */
import { randomBytes } from 'crypto';
import { ExperimentEventService } from '../../src/services/ExperimentEventService';
import { ExperimentService } from '../../src/services/ExperimentService';
import { LoggingService } from '../../src/services/LoggingService';
import { withContext } from '../../src/utils/declared-context';
import { CoolhandCallData, ExperimentDetail, ExperimentExposureEvent, ExperimentRegisteredEvent } from '../../src/types';

const baseUrl = process.env.COOLHAND_LIVE_BASE_URL;
const ingestKey = process.env.COOLHAND_LIVE_INGEST_KEY;
const privateKey = process.env.COOLHAND_LIVE_API_KEY;

if (!baseUrl || (!ingestKey && !privateKey)) {
  throw new Error(
    'experiments.live.ts needs COOLHAND_LIVE_BASE_URL and COOLHAND_LIVE_INGEST_KEY (public) and/or ' +
      'COOLHAND_LIVE_API_KEY (private) in the environment.'
  );
}
const LIVE_BASE_URL: string = baseUrl;

const describeIngest = ingestKey ? describe : describe.skip;
const describePrivate = privateKey ? describe : describe.skip;

function config(apiKey: string): { apiKey: string; silent: boolean; baseUrl: string } {
  return { apiKey, silent: false, baseUrl: LIVE_BASE_URL };
}

function freshKey(): string {
  return `NodeLive#call/run_${Date.now()}_${randomBytes(3).toString('hex')}`;
}

function registration(key: string, fingerprint: string): ExperimentRegisteredEvent {
  return {
    type: 'experiment.registered',
    experiment_key: key,
    name: 'node live',
    fingerprint,
    hypothesis: { text: 'The challenger is as good for less', lowers: ['cost'], holds: ['correctness'] },
    window: { starts_at: null, ends_at: new Date(Date.now() + 7 * 86_400_000).toISOString() },
    unit: { kind: 'call' },
    traffic_percent: 20,
    challenger: { changed: ['model'], settings: { model: 'claude-haiku-4-5' } },
    squishling_version: '0.0.0-live',
    sent_at: new Date().toISOString()
  };
}

function exposure(key: string, fingerprint: string, overrides: Partial<ExperimentExposureEvent> = {}): ExperimentExposureEvent {
  return {
    type: 'experiment.exposure',
    experiment_key: key,
    fingerprint,
    arm: 'challenger',
    unit_bucket: 1742,
    traffic_percent: 20,
    call_id: `call-${randomBytes(6).toString('hex')}`,
    occurred_at: new Date().toISOString(),
    facts: { squished: true, latency_ms: 812 },
    ...overrides
  };
}

function captureWarnings(): { warnings: () => string[] } {
  // setup.ts makes console.warn a shared jest.fn, so spying on it returns that mock with its old calls.
  const spy = jest.spyOn(console, 'warn').mockImplementation();
  spy.mockClear();
  return { warnings: () => spy.mock.calls.map((call) => String(call[0])) };
}

afterEach(() => {
  jest.restoreAllMocks();
});

describeIngest('experiments against a live server, with the ingest key', () => {
  const key = ingestKey as string;

  it('registers an experiment through the experiment service and reads its status back by key', async () => {
    const experimentKey = freshKey();
    const fingerprint = randomBytes(6).toString('hex');
    const { warnings } = captureWarnings();
    const events = new ExperimentEventService(config(key));

    events.register(registration(experimentKey, fingerprint));
    events.expose(exposure(experimentKey, fingerprint));
    events.expose(exposure(experimentKey, fingerprint, { arm: 'champion', unit_bucket: 9000 }));
    await events.flush();

    expect(warnings()).toEqual([]);

    const status = await new ExperimentService(config(key)).experimentStatus(experimentKey);
    expect(status).not.toBeNull();
    expect(Object.keys(status ?? {}).sort()).toEqual(['ended_at', 'evaluate_at', 'key', 'revisions', 'started_at', 'status']);
    expect(status).toMatchObject({ key: experimentKey, status: 'running', ended_at: null });
    expect(typeof status?.started_at).toBe('string');
    expect(typeof status?.evaluate_at).toBe('string');
    expect(status?.revisions).toEqual([
      { fingerprint, status: 'running', traffic_percent: 20, registered_at: expect.any(String), ended_at: null }
    ]);
  });

  it('is safe to resend: a repeated exposure comes back as a duplicate, not a rejection', async () => {
    const experimentKey = freshKey();
    const fingerprint = randomBytes(6).toString('hex');
    const { warnings } = captureWarnings();
    const events = new ExperimentEventService(config(key));
    const once = exposure(experimentKey, fingerprint);

    events.register(registration(experimentKey, fingerprint));
    events.expose(once);
    await events.flush();
    events.expose(once);
    events.register(registration(experimentKey, fingerprint));
    await events.flush();

    expect(warnings()).toEqual([]);
  });

  it('records an ending against the fingerprint', async () => {
    const experimentKey = freshKey();
    const fingerprint = randomBytes(6).toString('hex');
    const events = new ExperimentEventService(config(key));
    const endedAt = new Date().toISOString();

    events.register(registration(experimentKey, fingerprint));
    events.ended({ type: 'experiment.ended', experiment_key: experimentKey, fingerprint, ended_at: endedAt, noticed_at: endedAt });
    await events.flush();

    const status = await new ExperimentService(config(key)).experimentStatus(experimentKey);
    expect(status?.revisions).toHaveLength(1);
    expect(status?.revisions[0].ended_at).not.toBeNull();
  });

  it('logs a rejected event by index without failing the rest of the batch or throwing', async () => {
    const experimentKey = freshKey();
    const fingerprint = randomBytes(6).toString('hex');
    const { warnings } = captureWarnings();
    const events = new ExperimentEventService(config(key));

    events.register(registration(experimentKey, fingerprint));
    events.expose(exposure(experimentKey, fingerprint, { unit_bucket: 20_000 }));
    await events.flush();

    expect(warnings()).toHaveLength(1);
    expect(warnings()[0]).toMatch(/^\[coolhand-node\] ⚠️ experiment\.exposure for ".*" \(call_id call-[0-9a-f]+\) was rejected: .*unit_bucket/);
    await expect(new ExperimentService(config(key)).experimentStatus(experimentKey)).resolves.toMatchObject({ key: experimentKey });
  });

  it('resolves experimentStatus to null for an unknown key', async () => {
    await expect(new ExperimentService(config(key)).experimentStatus(freshKey())).resolves.toBeNull();
  });

  it('refuses the private-key reads to the ingest key with a 401', async () => {
    await expect(new ExperimentService(config(key)).listExperiments()).rejects.toMatchObject({ name: 'HttpError', status: 401 });
  });

  it('sends an experiment tag on a captured log, with no workload or template declared', async () => {
    const logging = new LoggingService({ ...config(key), silent: true });
    const callData: CoolhandCallData = {
      id: 1,
      timestamp: new Date().toISOString(),
      method: 'POST',
      url: 'https://api.openai.com/v1/chat/completions',
      headers: {},
      request_body: { model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'node live experiment tag' }] },
      response_body: { choices: [{ message: { content: 'ok' } }] },
      response_headers: {},
      status_code: 200,
      protocol: 'https'
    };

    const result = await withContext(
      { experiment: { key: freshKey(), arm: 'challenger', fingerprint: randomBytes(6).toString('hex') } },
      () => logging.logRequestToAPI(callData)
    );

    expect(result).not.toBeNull();
    expect(result?.warnings ?? []).toEqual([]);
  });
});

describe('experiments against a live server, authentication', () => {
  it('drops a batch the server refuses with 401, logging an error instead of throwing', async () => {
    const error = jest.spyOn(console, 'error').mockImplementation();
    error.mockClear();
    const events = new ExperimentEventService(config('ch_pub_definitely_not_a_real_key'));

    events.expose(exposure(freshKey(), 'abc123'));
    await expect(events.flush()).resolves.toBeUndefined();

    expect(error).toHaveBeenCalledTimes(1);
    expect(String(error.mock.calls[0][1])).toContain('(401)');
  });

  it('refuses the private-key reads to an invalid key with a 401', async () => {
    const service = new ExperimentService(config('ch_definitely_not_a_real_key'));
    await expect(service.listExperiments()).rejects.toMatchObject({ name: 'HttpError', status: 401 });
    await expect(service.getExperiment('anything')).rejects.toMatchObject({ name: 'HttpError', status: 401 });
  });

  it('resolves experimentStatus to null for an invalid key', async () => {
    await expect(new ExperimentService(config('ch_pub_definitely_not_a_real_key')).experimentStatus('anything')).resolves.toBeNull();
  });
});

describePrivate('experiments against a live server, with the private key', () => {
  const key = privateKey as string;

  it('lists experiments with pagination from the headers', async () => {
    const { experiments, pagination } = await new ExperimentService(config(key)).listExperiments({ per: 2 });
    expect(experiments.length).toBeLessThanOrEqual(2);
    expect(pagination.per_page).toBe(2);
  });

  it('gets a listed experiment exactly as the server sends it, fields the SDK does not declare included', async () => {
    const service = new ExperimentService(config(key));
    const { experiments: [summary] } = await service.listExperiments({ per: 1 });
    if (!summary) { throw new Error('The live client has no experiments to read; this test does not create one.'); }

    const detail = await service.getExperiment(summary.id);
    const raw = await fetch(`${LIVE_BASE_URL}/api/v2/experiments/${summary.id}`, { headers: { 'X-API-Key': key } });

    expect(raw.status).toBe(200);
    // `live` is recomputed on every read (`as_of`, and its counts as logs arrive), so two reads differ.
    const withoutLive = (experiment: ExperimentDetail) => ({
      ...experiment,
      arms: experiment.arms.map(({ live: _live, ...arm }) => arm)
    });
    expect(withoutLive(detail)).toEqual(withoutLive(await raw.json()));
    expect(detail).toMatchObject({ id: summary.id, key: summary.key, arms: summary.arms });
    expect(typeof detail.result).toBe('object');
    expect(Array.isArray(detail.revisions)).toBe(true);
  });

  it('searches the list with q, and leaves live off the listed arms', async () => {
    const service = new ExperimentService(config(key));
    const { experiments: [summary] } = await service.listExperiments({ per: 1 });
    if (!summary) { throw new Error('The live client has no experiments to read; this test does not create one.'); }

    const { experiments } = await service.listExperiments({ q: summary.key.toUpperCase() });
    expect(experiments.map((experiment) => experiment.id)).toContain(summary.id);
    for (const arm of experiments.flatMap((experiment) => experiment.arms)) {
      expect(arm).not.toHaveProperty('live');
    }

    const { experiments: none } = await service.listExperiments({ q: `no-such-experiment-${randomBytes(6).toString('hex')}` });
    expect(none).toEqual([]);
  });

  it('returns each arm\'s live traffic on the detail view, by id and by key', async () => {
    const service = new ExperimentService(config(key));
    const { experiments: [summary] } = await service.listExperiments({ per: 1 });
    if (!summary) { throw new Error('The live client has no experiments to read; this test does not create one.'); }

    for (const detail of [await service.getExperiment(summary.id), await service.getExperimentByKey(summary.key)]) {
      expect(detail.arms.length).toBeGreaterThan(0);
      for (const { live } of detail.arms) {
        expect(typeof live.as_of).toBe('string');
        expect(live.exposures === null || typeof live.exposures === 'number').toBe(true);
        expect(typeof live.calls).toBe('number');
        expect(typeof live.failures).toBe('number');
        for (const stat of [live.cost, live.latency_ms]) {
          expect(typeof stat.n).toBe('number');
          for (const value of [stat.total, stat.mean, stat.coverage]) {
            expect(value === null || typeof value === 'number').toBe(true);
          }
        }
      }
    }
  });

  it('filters logs by experiment_key and experiment_arm', async () => {
    const logging = new LoggingService({ ...config(key), silent: true });
    const unknownKey = freshKey();

    await expect(logging.searchLogs({ experimentKey: unknownKey })).resolves.toMatchObject({ logs: [] });
    await expect(logging.searchLogs({ experimentKey: unknownKey, experimentArm: 'challenger' })).resolves.toMatchObject({ logs: [] });
    await expect(logging.searchLogs({ experimentArm: `no-such-arm-${randomBytes(6).toString('hex')}` })).resolves.toMatchObject({ logs: [] });
  });

  it('throws an HttpError carrying 404 for an unknown experiment id', async () => {
    await expect(new ExperimentService(config(key)).getExperiment('nosuchexperiment')).rejects.toMatchObject({ status: 404 });
  });

  it('rejects an unknown status filter with 422', async () => {
    await expect(new ExperimentService(config(key)).listExperiments({ status: 'paused' as never })).rejects.toMatchObject({ status: 422 });
  });

  it('registers, reads by id and key, and cancels an experiment', async () => {
    const service = new ExperimentService(config(key));
    const experimentKey = freshKey();
    const registered = await service.registerExperiment({
      key: experimentKey,
      name: `node live ${experimentKey}`,
      evaluate_at: new Date(Date.now() + 7 * 86_400_000),
      arms: [{ key: 'control', role: 'champion' }, { key: 'variant', role: 'challenger' }]
    });

    expect(registered).toMatchObject({ key: experimentKey, origin: 'api', status: 'running' });
    if (!registered) { throw new Error('registerExperiment returned null outside a dry run'); }
    const { id } = registered;
    let cancelled = false;
    try {
      await expect(service.getExperiment(id)).resolves.toMatchObject({ id, key: experimentKey });
      await expect(service.getExperimentByKey(experimentKey)).resolves.toMatchObject({ id });
      await expect(service.updateExperiment(id, { status: 'cancelled' })).resolves.toMatchObject({ status: 'cancelled' });
      cancelled = true;
      await expect(service.updateExperiment(id, { status: 'concluded' })).rejects.toMatchObject({ status: 422 });
    } finally {
      // The server caps running API-registered tests, so a failed run must not leave this one running.
      if (!cancelled) { await service.updateExperiment(id, { status: 'cancelled' }).catch(() => undefined); }
    }
  });
});
