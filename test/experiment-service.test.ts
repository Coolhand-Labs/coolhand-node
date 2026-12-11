import { ExperimentService, ExperimentServiceConfig } from '../src/services/ExperimentService';
import { ExperimentArmLive, ExperimentDetail, ExperimentResult, ExperimentStatusInfo, UpdateExperimentParams } from '../src/types';

const originalFetch = (global as any).fetch;

function response(body: unknown, { status = 200, headers = {} }: { status?: number; headers?: Record<string, string> } = {}): any {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return { ok: status >= 200 && status < 300, status, text: jest.fn().mockResolvedValue(text), headers: new Headers(headers) };
}

function mockFetch(...responses: any[]): jest.Mock {
  const fn = jest.fn();
  responses.forEach((r) => fn.mockResolvedValueOnce(r));
  (global as any).fetch = fn;
  return fn;
}

function newService(overrides: Partial<ExperimentServiceConfig> = {}): ExperimentService {
  return new ExperimentService({ apiKey: 'private-key-123', silent: true, ...overrides });
}

function buildLive(overrides: Partial<ExperimentArmLive> = {}): ExperimentArmLive {
  return {
    as_of: '2026-12-09T14:02:31Z',
    exposures: 120,
    first_exposure_at: '2026-12-01T09:20:00Z',
    latest_exposure_at: '2026-12-09T13:59:12Z',
    calls: 118,
    failures: 3,
    cost: { n: 112, total: 0.4704, mean: 0.0042, coverage: 0.9739 },
    latency_ms: { n: 115, total: 212750, mean: 1850, coverage: 1 },
    ...overrides
  };
}

function buildDetail(overrides: Partial<ExperimentDetail> = {}): ExperimentDetail {
  return {
    id: 'xwjm0lgsdmy4',
    key: 'TicketTriage#call/haiku_is_enough',
    name: 'haiku_is_enough',
    hypothesis: null,
    kind: 'model',
    origin: 'squishling',
    status: 'running',
    primary_metric: 'correctness_pass_rate',
    workload_id: null,
    started_at: '2026-12-01T00:00:00Z',
    evaluate_at: '2026-12-21T00:00:00Z',
    ended_at: null,
    evaluated_at: null,
    verdict: null,
    recommended_arm_key: null,
    arms: [
      { key: 'champion', name: 'champion', role: 'champion', arm_type: 'metadata_tag', template_id: null,
        declared: { experiment: { key: 'TicketTriage#call/haiku_is_enough', arm: 'champion' } }, live: buildLive() }
    ],
    result: {},
    revisions: [
      { fingerprint: '3f9a1c2b4d5e', status: 'running', traffic_percent: 20, registered_at: '2026-12-01T09:14:02Z', ended_at: null }
    ],
    ...overrides
  };
}

function rate(n: number, conversions: number, value: number, rest: Partial<Record<'z' | 'delta' | 'p_winner', number>> = {}) {
  return { n, conversions, value, z: null, delta: null, p_winner: null, confidence: null, note: null, ...rest };
}

function average(n: number, mean: number, stddev: number, rest: Partial<Record<'z' | 'delta' | 'p_winner', number>> = {}) {
  return { n, mean, stddev, value: mean, z: null, delta: null, p_winner: null, confidence: null, note: null, ...rest };
}

// What the server's Evaluator returns for a two-arm test (the API definition's show example).
const EVALUATED: ExperimentResult = {
  window: { from: '2026-12-04T14:02:30Z', to: '2026-12-09T14:02:31Z' },
  metrics: {
    correctness_pass_rate: {
      champion: rate(400, 352, 0.88, { p_winner: 0.7879 }),
      challenger: rate(380, 327, 0.860526, { z: -0.81, delta: -0.019474, p_winner: 0.2121 })
    },
    feedback: {
      champion: rate(120, 96, 0.8, { p_winner: 0.6935 }),
      challenger: rate(110, 85, 0.772727, { z: -0.505, delta: -0.027273, p_winner: 0.3065 })
    },
    failures: {
      champion: rate(400, 6, 0.015, { p_winner: 0.419 }),
      challenger: rate(380, 5, 0.013158, { z: -0.218, delta: -0.001842, p_winner: 0.581 })
    },
    correctness_score: {
      champion: average(400, 4.4, 0.7, { p_winner: 0.9676 }),
      challenger: { ...average(380, 4.3, 0.8, { z: -1.854, delta: -0.1, p_winner: 0.0324 }), confidence: 0.9 }
    },
    cost: {
      champion: average(394, 0.0042, 0.0011, { p_winner: 0 }),
      challenger: { ...average(375, 0.0009, 0.0003, { z: -57.35, delta: -0.0033, p_winner: 1 }), confidence: 0.99 }
    },
    latency: {
      champion: average(394, 1850, 420, { p_winner: 0 }),
      challenger: { ...average(375, 910, 260, { z: -37.511, delta: -940, p_winner: 1 }), confidence: 0.99 }
    }
  }
};

const STATUS: ExperimentStatusInfo = {
  key: 'TicketTriage#call/haiku_is_enough',
  status: 'running',
  started_at: '2026-12-01T00:00:00Z',
  evaluate_at: '2026-12-21T00:00:00Z',
  ended_at: null,
  revisions: [
    { fingerprint: '3f9a1c2b4d5e', status: 'running', traffic_percent: 20, registered_at: '2026-12-01T09:14:02Z', ended_at: null }
  ]
};

describe('ExperimentService', () => {
  afterEach(() => {
    (global as any).fetch = originalFetch;
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('targets /api/v2/experiments', () => {
    expect(newService().getApiEndpoint()).toBe('https://coolhandlabs.com/api/v2/experiments');
  });

  describe('listExperiments', () => {
    it('sends the filters as snake_case query params with the private key', async () => {
      const fetchMock = mockFetch(response([]));

      await newService().listExperiments({ status: 'running', origin: 'api', kind: 'custom', workloadId: 'w1', page: 2, per: 10 });

      const [url, init] = fetchMock.mock.calls[0];
      const parsed = new URL(url);
      expect(parsed.pathname).toBe('/api/v2/experiments');
      expect(Object.fromEntries(parsed.searchParams)).toEqual({
        status: 'running', origin: 'api', kind: 'custom', workload_id: 'w1', page: '2', per: '10'
      });
      expect(init.method).toBe('GET');
      expect(init.headers['X-API-Key']).toBe('private-key-123');
    });

    it('sends q to search the key and name, alongside the other filters', async () => {
      const fetchMock = mockFetch(response([]));

      await newService().listExperiments({ q: 'haiku', status: 'running' });

      expect(Object.fromEntries(new URL(fetchMock.mock.calls[0][0]).searchParams)).toEqual({ q: 'haiku', status: 'running' });
    });

    it('encodes q', async () => {
      const fetchMock = mockFetch(response([]));
      await newService().listExperiments({ q: 'a b&c#d' });
      expect(new URL(fetchMock.mock.calls[0][0]).searchParams.get('q')).toBe('a b&c#d');
    });

    it('leaves the arms of a listed experiment without live', async () => {
      const { arms } = buildDetail();
      const summary = { ...buildDetail(), arms: arms.map(({ live: _live, ...arm }) => arm) };
      mockFetch(response([summary]));

      const { experiments } = await newService().listExperiments();

      expect(experiments).toEqual([summary]);
      // @ts-expect-error `live` is on the detail view only, so a listed arm does not declare it.
      expect(experiments[0].arms[0].live).toBeUndefined();
    });

    it('sends no query string without params', async () => {
      const fetchMock = mockFetch(response([]));
      await newService().listExperiments();
      expect(fetchMock.mock.calls[0][0]).toBe('https://coolhandlabs.com/api/v2/experiments');
    });

    it('returns the bare array as experiments and reads pagination from the headers', async () => {
      const experiment = buildDetail();
      mockFetch(response([experiment], {
        headers: { 'X-Page': '2', 'X-Per-Page': '1', 'X-Total-Count': '3', 'X-Total-Pages': '3' }
      }));

      const { experiments, pagination } = await newService().listExperiments({ page: 2, per: 1 });

      expect(experiments).toEqual([experiment]);
      expect(pagination).toEqual({
        current_page: 2, per_page: 1, total_count: 3, total_pages: 3, has_next_page: true, has_prev_page: true
      });
    });

    it('throws an HttpError carrying 422 for an unknown filter value', async () => {
      mockFetch(response({ errors: { status: ['is not one of running, concluded, cancelled'] } }, { status: 422 }));
      await expect(newService().listExperiments({ status: 'nope' as any })).rejects.toMatchObject({ name: 'HttpError', status: 422 });
    });
  });

  describe('getExperiment', () => {
    it('GETs the experiment by hashid and returns the detail body', async () => {
      const detail = buildDetail();
      const fetchMock = mockFetch(response(detail));

      await expect(newService().getExperiment('xwjm0lgsdmy4')).resolves.toEqual(detail);
      expect(fetchMock.mock.calls[0][0]).toBe('https://coolhandlabs.com/api/v2/experiments/xwjm0lgsdmy4');
    });

    it('returns the evaluation with each metric scored per arm', async () => {
      mockFetch(response(buildDetail({ result: EVALUATED, evaluated_at: '2026-12-09T14:02:31Z', verdict: 'equivalent' })));

      const { result } = await newService().getExperiment('xwjm0lgsdmy4');

      expect(result).toEqual(EVALUATED);
      expect(result.window).toEqual({ from: '2026-12-04T14:02:30Z', to: '2026-12-09T14:02:31Z' });
      expect(Object.keys(result.metrics ?? {}).sort()).toEqual(
        ['correctness_pass_rate', 'correctness_score', 'cost', 'failures', 'feedback', 'latency']
      );
      expect(result.metrics?.correctness_pass_rate.champion.conversions).toBe(352);
      expect(result.metrics?.cost.challenger).toMatchObject({ mean: 0.0009, stddev: 0.0003, confidence: 0.99, p_winner: 1 });
    });

    it('returns each arm\'s live traffic', async () => {
      const live = buildLive();
      mockFetch(response(buildDetail({
        arms: [{ ...buildDetail().arms[0], live }]
      })));

      const { arms } = await newService().getExperiment('xwjm0lgsdmy4');

      expect(arms[0].live).toEqual(live);
      expect(arms[0].live.cost).toEqual({ n: 112, total: 0.4704, mean: 0.0042, coverage: 0.9739 });
      expect(arms[0].live.latency_ms.mean).toBe(1850);
    });

    it('keeps the nullable live fields as null', async () => {
      const live = buildLive({
        exposures: null,
        first_exposure_at: null,
        latest_exposure_at: null,
        calls: 0,
        failures: 0,
        cost: { n: 0, total: null, mean: null, coverage: null },
        latency_ms: { n: 0, total: null, mean: null, coverage: null }
      });
      mockFetch(response(buildDetail({ arms: [{ ...buildDetail().arms[0], live }] })));

      const { arms } = await newService().getExperiment('xwjm0lgsdmy4');

      expect(arms[0].live).toEqual(live);
      expect(arms[0].live.exposures).toBeNull();
      expect(arms[0].live.cost.coverage).toBeNull();
    });

    it('keeps zero exposures distinct from null', async () => {
      mockFetch(response(buildDetail({ arms: [{ ...buildDetail().arms[0], live: buildLive({ exposures: 0 }) }] })));
      const { arms } = await newService().getExperiment('xwjm0lgsdmy4');
      expect(arms[0].live.exposures).toBe(0);
    });

    it('keeps fields the definition does not declare on live and on its cost and latency', async () => {
      const live = { ...buildLive(), p95_ms: 4100, cost: { ...buildLive().cost, currency: 'USD' } };
      const body = buildDetail({ arms: [{ ...buildDetail().arms[0], live }] });
      mockFetch(response(body));

      const { arms } = await newService().getExperiment('xwjm0lgsdmy4');

      expect(arms[0].live).toEqual(live);
      expect(arms[0].live.p95_ms).toBe(4100);
      expect(arms[0].live.cost.currency).toBe('USD');
    });

    it('returns an empty result for an experiment not evaluated yet', async () => {
      mockFetch(response(buildDetail({ result: {} })));

      const { result } = await newService().getExperiment('xwjm0lgsdmy4');

      expect(result).toEqual({});
      expect(result.metrics).toBeUndefined();
    });

    it('keeps fields the definition does not declare, at every level', async () => {
      const body = {
        ...buildDetail(),
        assessment: { opinion: 'keep_running' },
        result: {
          ...EVALUATED,
          checks: [{ name: 'sample_ratio', ok: true }],
          metrics: {
            ...EVALUATED.metrics,
            cost: { champion: { ...EVALUATED.metrics?.cost.champion, interval: [0.0041, 0.0043] } },
            agreement_rate: { challenger: { n: 12, value: 0.75 } }
          }
        }
      };
      mockFetch(response(body));

      const experiment = await newService().getExperiment('xwjm0lgsdmy4');

      expect(experiment).toEqual(body);
      expect(experiment.assessment).toEqual({ opinion: 'keep_running' });
      expect(experiment.result.checks).toEqual([{ name: 'sample_ratio', ok: true }]);
      expect(experiment.result.metrics?.cost.champion.interval).toEqual([0.0041, 0.0043]);
      expect(experiment.result.metrics?.agreement_rate?.challenger.value).toBe(0.75);
    });

    it('does not reject enum values it does not know', async () => {
      const body = { ...buildDetail(), kind: null, primary_metric: 'agreement_rate', verdict: 'promote' };
      mockFetch(response(body));

      await expect(newService().getExperiment('xwjm0lgsdmy4')).resolves.toEqual(body);
    });

    it.each(['', '  ', '.', '..'])('rejects %j before sending', async (id) => {
      const fetchMock = mockFetch();
      await expect(newService().getExperiment(id)).rejects.toThrow('getExperiment: id must be a non-empty string');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('throws an HttpError carrying 404 for another client\'s id', async () => {
      mockFetch(response({ errors: { experiment: ['not found'] } }, { status: 404 }));
      await expect(newService().getExperiment('other')).rejects.toMatchObject({ status: 404 });
    });
  });

  describe('getExperimentByKey', () => {
    it('encodes # and ? per character and keeps slashes', async () => {
      const fetchMock = mockFetch(response(buildDetail()));

      await newService().getExperimentByKey('TicketTriage#call/is_it?');

      expect(fetchMock.mock.calls[0][0]).toBe('https://coolhandlabs.com/api/v2/experiments/by_key/TicketTriage%23call/is_it%3F');
    });

    it.each(['', 'a//b', '/a', 'a/', 'a/../b'])('rejects %j before sending', async (key) => {
      const fetchMock = mockFetch();
      await expect(newService().getExperimentByKey(key)).rejects.toThrow(/^getExperimentByKey: key /);
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe('live traffic on every detail-shaped response', () => {
    it('is on what getExperimentByKey, registerExperiment and updateExperiment return', async () => {
      const detail = buildDetail({ arms: [{ ...buildDetail().arms[0], live: buildLive({ calls: 7 }) }] });
      mockFetch(response(detail), response(detail, { status: 201 }), response(detail));
      const service = newService();

      const byKey = await service.getExperimentByKey('TicketTriage#call/haiku_is_enough');
      const registered = await service.registerExperiment({
        key: 'k', name: 'n', evaluate_at: '2026-12-21T00:00:00Z', arms: [{ key: 'a', role: 'champion' }, { key: 'b', role: 'challenger' }]
      });
      const updated = await service.updateExperiment('xwjm0lgsdmy4', { name: 'n2' });

      expect(byKey.arms[0].live.calls).toBe(7);
      expect(registered?.arms[0].live.calls).toBe(7);
      expect(updated?.arms[0].live.calls).toBe(7);
    });
  });

  describe('registerExperiment', () => {
    const params = {
      key: 'checkout-copy',
      name: 'Checkout copy',
      evaluate_at: new Date('2026-12-21T00:00:00Z'),
      arms: [{ key: 'control', role: 'champion' as const }, { key: 'short', role: 'challenger' as const, template_id: 't1' }],
      primary_metric: 'feedback' as const
    };

    it('POSTs { experiment } with Dates as ISO 8601 and returns the created detail', async () => {
      const detail = buildDetail({ key: 'checkout-copy', origin: 'api' });
      const fetchMock = mockFetch(response(detail, { status: 201 }));

      await expect(newService().registerExperiment(params)).resolves.toEqual(detail);

      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe('https://coolhandlabs.com/api/v2/experiments');
      expect(init.method).toBe('POST');
      expect(init.headers['Content-Type']).toBe('application/json');
      expect(init.headers['X-API-Key']).toBe('private-key-123');
      expect(JSON.parse(init.body)).toEqual({
        experiment: {
          key: 'checkout-copy',
          name: 'Checkout copy',
          evaluate_at: '2026-12-21T00:00:00.000Z',
          arms: [{ key: 'control', role: 'champion' }, { key: 'short', role: 'challenger', template_id: 't1' }],
          primary_metric: 'feedback'
        }
      });
    });

    it('passes string timestamps through', async () => {
      const fetchMock = mockFetch(response(buildDetail(), { status: 201 }));
      await newService().registerExperiment({ ...params, evaluate_at: '2026-12-21', started_at: '2026-12-02T00:00:00+02:00' });
      const sent = JSON.parse(fetchMock.mock.calls[0][1].body).experiment;
      expect(sent.evaluate_at).toBe('2026-12-21');
      expect(sent.started_at).toBe('2026-12-02T00:00:00+02:00');
    });

    it('throws an HttpError carrying 422 and the field errors', async () => {
      mockFetch(response({ errors: { arms: ['need exactly one champion'] } }, { status: 422 }));
      const error = await newService().registerExperiment(params).catch((e: unknown) => e);
      expect(error).toMatchObject({ name: 'HttpError', status: 422 });
      expect((error as Error).message).toContain('need exactly one champion');
    });

    it('rejects an invalid Date before sending', async () => {
      const fetchMock = mockFetch();
      await expect(newService().registerExperiment({ ...params, evaluate_at: new Date('nope') })).rejects.toThrow('evaluate_at');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('resolves to null on a dry run without sending', async () => {
      const fetchMock = mockFetch();
      await expect(newService({ dryRun: true }).registerExperiment(params)).resolves.toBeNull();
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe('updateExperiment', () => {
    it('PATCHes only the given fields and returns the updated detail', async () => {
      const detail = buildDetail({ status: 'concluded' });
      const fetchMock = mockFetch(response(detail));

      await expect(newService().updateExperiment('xwjm0lgsdmy4', {
        status: 'concluded', evaluate_at: new Date('2026-12-22T00:00:00Z')
      })).resolves.toEqual(detail);

      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe('https://coolhandlabs.com/api/v2/experiments/xwjm0lgsdmy4');
      expect(init.method).toBe('PATCH');
      expect(JSON.parse(init.body)).toEqual({ experiment: { status: 'concluded', evaluate_at: '2026-12-22T00:00:00.000Z' } });
    });

    it('throws an HttpError carrying 422 when reopening is refused', async () => {
      mockFetch(response({ errors: { status: ["can't be reopened"] } }, { status: 422 }));
      await expect(newService().updateExperiment('x', { name: 'n' })).rejects.toMatchObject({ status: 422 });
    });

    it('rejects a blank id before sending, even on a dry run', async () => {
      await expect(newService({ dryRun: true }).updateExperiment(' ', {})).rejects.toThrow('updateExperiment: id');
    });

    it('rejects params that set no field before sending, even on a dry run', async () => {
      const fetchMock = mockFetch();
      await expect(newService({ dryRun: true }).updateExperiment('x', {})).rejects.toThrow('at least one field');
      await expect(newService().updateExperiment('x', { name: undefined })).rejects.toThrow('at least one field');
      await expect(newService().updateExperiment('x', undefined as unknown as UpdateExperimentParams))
        .rejects.toThrow('at least one field');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('resolves to null on a dry run without sending', async () => {
      const fetchMock = mockFetch();
      await expect(newService({ dryRun: true }).updateExperiment('x', { name: 'n' })).resolves.toBeNull();
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe('experimentStatus', () => {
    it('reads the ingest-key status body by key', async () => {
      const fetchMock = mockFetch(response(STATUS));

      await expect(newService({ apiKey: 'public-key' }).experimentStatus(STATUS.key)).resolves.toEqual(STATUS);

      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe('https://coolhandlabs.com/api/v2/experiments/by_key/TicketTriage%23call/haiku_is_enough');
      expect(init.headers['X-API-Key']).toBe('public-key');
    });

    it('freezes the shared cached answer so one caller cannot change it for the others', async () => {
      mockFetch(response(STATUS));
      const status = await newService().experimentStatus(STATUS.key);

      expect(Object.isFrozen(status)).toBe(true);
      expect(Object.isFrozen(status?.revisions)).toBe(true);
      expect(Object.isFrozen(status?.revisions[0])).toBe(true);
    });

    it('projects a private-key detail body onto the same status fields', async () => {
      mockFetch(response(buildDetail()));
      await expect(newService().experimentStatus(STATUS.key)).resolves.toEqual(STATUS);
    });

    it('resolves to null on a 404 without warning', async () => {
      mockFetch(response({ errors: { experiment: ['not found'] } }, { status: 404 }));
      const warn = jest.spyOn(console, 'warn').mockImplementation();
      warn.mockClear();

      await expect(newService({ silent: false }).experimentStatus('unknown')).resolves.toBeNull();
      expect(warn).not.toHaveBeenCalled();
    });

    it('resolves to null and warns on a server error, a network error or a bad body', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation();
      warn.mockClear();
      (global as any).fetch = jest.fn()
        .mockResolvedValueOnce(response('boom', { status: 500 }))
        .mockRejectedValueOnce(new Error('ECONNREFUSED'))
        .mockResolvedValueOnce(response({ key: 'c', status: 'paused' }));
      const service = newService({ silent: false });

      await expect(service.experimentStatus('a')).resolves.toBeNull();
      await expect(service.experimentStatus('b')).resolves.toBeNull();
      await expect(service.experimentStatus('c')).resolves.toBeNull();
      expect(warn).toHaveBeenCalledTimes(3);
    });

    it('gives up after 5 seconds, or requestTimeoutMs if lower', async () => {
      const timeout = jest.spyOn(AbortSignal, 'timeout');
      mockFetch(response(STATUS), response(STATUS));

      await newService().experimentStatus('a');
      await newService({ requestTimeoutMs: 1_000 }).experimentStatus('a');

      expect(timeout.mock.calls.map(([ms]) => ms)).toEqual([5_000, 1_000]);
    });

    it('resolves to null when the request times out', async () => {
      (global as any).fetch = jest.fn().mockRejectedValue(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
      await expect(newService().experimentStatus('slow')).resolves.toBeNull();
    });

    it('resolves to null for an unusable key without sending', async () => {
      const fetchMock = mockFetch();
      await expect(newService().experimentStatus('')).resolves.toBeNull();
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('never puts the API key in a warning', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation();
      warn.mockClear();
      (global as any).fetch = jest.fn().mockRejectedValue(new Error('bad header private-key-123'));

      await newService({ silent: false }).experimentStatus('a');

      expect(warn.mock.calls[0][0]).not.toContain('private-key-123');
    });

    it('keeps a failure for only 5 seconds', async () => {
      jest.useFakeTimers({ now: new Date('2026-12-02T00:00:00Z') });
      const fetchMock = jest.fn()
        .mockResolvedValueOnce(response('down', { status: 503 }))
        .mockResolvedValueOnce(response(STATUS));
      (global as any).fetch = fetchMock;
      const service = newService();

      await expect(service.experimentStatus(STATUS.key)).resolves.toBeNull();
      jest.setSystemTime(new Date('2026-12-02T00:00:04Z'));
      await expect(service.experimentStatus(STATUS.key)).resolves.toBeNull();
      expect(fetchMock).toHaveBeenCalledTimes(1);

      jest.setSystemTime(new Date('2026-12-02T00:00:05Z'));
      await expect(service.experimentStatus(STATUS.key)).resolves.toEqual(STATUS);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('caches an answer per key for 60 seconds and a 404 for 5, and shares a request in flight', async () => {
      jest.useFakeTimers({ now: new Date('2026-12-02T00:00:00Z') });
      const fetchMock = jest.fn()
        .mockResolvedValueOnce(response(STATUS))
        .mockResolvedValueOnce(response({ errors: {} }, { status: 404 }))
        .mockResolvedValueOnce(response({ ...STATUS, key: 'missing' }))
        .mockResolvedValueOnce(response({ ...STATUS, status: 'concluded' }));
      (global as any).fetch = fetchMock;
      const service = newService();

      const [first, concurrent] = await Promise.all([service.experimentStatus(STATUS.key), service.experimentStatus(STATUS.key)]);
      expect(first).toEqual(STATUS);
      expect(concurrent).toBe(first);
      await expect(service.experimentStatus('missing')).resolves.toBeNull();
      await expect(service.experimentStatus('missing')).resolves.toBeNull();
      expect(fetchMock).toHaveBeenCalledTimes(2);

      jest.setSystemTime(new Date('2026-12-02T00:00:05Z'));
      await expect(service.experimentStatus('missing')).resolves.toMatchObject({ key: 'missing' });
      expect(fetchMock).toHaveBeenCalledTimes(3);

      jest.setSystemTime(new Date('2026-12-02T00:00:59Z'));
      await expect(service.experimentStatus(STATUS.key)).resolves.toEqual(STATUS);
      expect(fetchMock).toHaveBeenCalledTimes(3);

      jest.setSystemTime(new Date('2026-12-02T00:01:00Z'));
      await expect(service.experimentStatus(STATUS.key)).resolves.toMatchObject({ status: 'concluded' });
      expect(fetchMock).toHaveBeenCalledTimes(4);
    });

    it('drops the cached answer for a key this service updates or registers', async () => {
      const fetchMock = mockFetch(
        response(STATUS),
        response(buildDetail({ status: 'concluded' })),
        response(buildDetail({ status: 'concluded' })),
        response(buildDetail(), { status: 201 }),
        response(STATUS)
      );
      const service = newService();

      await expect(service.experimentStatus(STATUS.key)).resolves.toMatchObject({ status: 'running' });
      await service.updateExperiment('xwjm0lgsdmy4', { status: 'concluded' });
      await expect(service.experimentStatus(STATUS.key)).resolves.toMatchObject({ status: 'concluded' });
      await service.registerExperiment({ key: STATUS.key, name: 'n', evaluate_at: '2026-12-21T00:00:00Z', arms: [] });
      await expect(service.experimentStatus(STATUS.key)).resolves.toMatchObject({ status: 'running' });
      expect(fetchMock).toHaveBeenCalledTimes(5);
    });
  });
});
