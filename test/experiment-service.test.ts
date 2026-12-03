import { ExperimentService, ExperimentServiceConfig } from '../src/services/ExperimentService';
import { ExperimentDetail, ExperimentStatusInfo, UpdateExperimentParams } from '../src/types';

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
        declared: { experiment: { key: 'TicketTriage#call/haiku_is_enough', arm: 'champion' } } }
    ],
    result: { window: {}, metrics: {} },
    revisions: [
      { fingerprint: '3f9a1c2b4d5e', status: 'running', traffic_percent: 20, registered_at: '2026-12-01T09:14:02Z', ended_at: null }
    ],
    ...overrides
  };
}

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
