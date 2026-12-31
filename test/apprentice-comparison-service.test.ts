import { ApprenticeComparisonService, ApprenticeComparisonServiceConfig } from '../src/services/ApprenticeComparisonService';
import { ApprenticeComparisonExample, ApprenticeComparisonSummary } from '../src/types';
import { Coolhand } from '../src/coolhand';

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

function newService(overrides: Partial<ApprenticeComparisonServiceConfig> = {}): ApprenticeComparisonService {
  return new ApprenticeComparisonService({ apiKey: 'private-key-123', silent: true, ...overrides });
}

function buildSummary(overrides: Partial<ApprenticeComparisonSummary> = {}): ApprenticeComparisonSummary {
  return {
    answer_key: 'ledger_item_id',
    window: { from: '2026-11-09T00:00:00Z', to: '2026-12-09T00:00:00Z' },
    calls: 12,
    calls_without_answer_key: 1,
    agreement_rate: 0.75,
    disagreements: 3,
    label_coverage: 0.6667,
    truncated: false,
    counts: { both_right: 9, apprentice_right: 1, champion_right: 1, unresolved_disagreement: 1 },
    comparison: {
      apprentice_right: 1,
      champion_right: 1,
      legacy_apprentice_right: 0,
      decisive: 2,
      min_decisive: 10,
      p_value: 1,
      verdict: 'insufficient_data'
    },
    by_champion_answer: { answer: { calls: 11 }, none: { calls: 1 } },
    by_apprentice_confidence: { high: { calls: 12 } },
    ...overrides
  };
}

function buildExample(overrides: Partial<ApprenticeComparisonExample> = {}): ApprenticeComparisonExample {
  return {
    log_id: 'xwjm0lgsdmy4',
    call_id: 'receipt-match:1:uuid',
    created_at: '2026-12-01T10:00:00Z',
    category: 'apprentice_right',
    agree: false,
    apprentice_answer: 'lit_a',
    champion_answer: null,
    apprentice_confidence: 0.99,
    human_answer: 'lit_a',
    evidence: 'structured',
    human_feedback_id: 'k2mq8vnd5r1x',
    ...overrides
  };
}

const PAGE_HEADERS = { 'X-Page': '2', 'X-Per-Page': '5', 'X-Total-Count': '12', 'X-Total-Pages': '3' };

describe('ApprenticeComparisonService', () => {
  afterEach(() => {
    (global as any).fetch = originalFetch;
  });

  it('targets the apprentice_comparisons collection on the production endpoint', () => {
    expect(newService().getApiEndpoint()).toBe('https://coolhandlabs.com/api/v2/apprentice_comparisons');
  });

  describe('getApprenticeComparison', () => {
    it('GETs the endpoint with no query string by default, sending the private key and an Accept header', async () => {
      const fetchMock = mockFetch(response({ summary: buildSummary(), examples: [] }));

      await newService().getApprenticeComparison();

      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe('https://coolhandlabs.com/api/v2/apprentice_comparisons');
      expect(init.method).toBe('GET');
      expect(init.redirect).toBe('error');
      expect(init.headers['X-API-Key']).toBe('private-key-123');
      expect(init.headers.Accept).toBe('application/json');
    });

    it('maps every option to its wire name, sending the page size as `per`', async () => {
      const fetchMock = mockFetch(response({ summary: buildSummary(), examples: [] }));

      await newService().getApprenticeComparison({
        workloadId: 'abc123',
        since: '2026-11-01T00:00:00+02:00',
        until: new Date('2026-12-01T00:00:00Z'),
        category: 'unresolved_disagreement',
        answerKey: 'ledger_item_id',
        page: 2,
        per: 50
      });

      const url = new URL(fetchMock.mock.calls[0][0]);
      expect(Object.fromEntries(url.searchParams)).toEqual({
        workload_id: 'abc123',
        since: '2026-11-01T00:00:00+02:00',
        until: '2026-12-01T00:00:00.000Z',
        category: 'unresolved_disagreement',
        answer_key: 'ledger_item_id',
        page: '2',
        per: '50'
      });
      expect(url.searchParams.has('per_page')).toBe(false);
    });

    it('omits options that are not given', async () => {
      const fetchMock = mockFetch(response({ summary: buildSummary(), examples: [] }));

      await newService().getApprenticeComparison({ category: 'both_right' });

      expect(new URL(fetchMock.mock.calls[0][0]).search).toBe('?category=both_right');
    });

    it('returns the summary and examples untouched, with pagination read from the headers', async () => {
      const summary = buildSummary();
      const examples = [buildExample(), buildExample({ log_id: 'b', evidence: null, human_answer: null, human_feedback_id: null })];
      mockFetch(response({ summary, examples }, { headers: PAGE_HEADERS }));

      const result = await newService().getApprenticeComparison({ page: 2, per: 5 });

      expect(result.summary).toEqual(summary);
      expect(result.examples).toEqual(examples);
      expect(result.pagination).toEqual({
        current_page: 2,
        per_page: 5,
        total_count: 12,
        total_pages: 3,
        has_next_page: true,
        has_prev_page: true
      });
    });

    it('returns a window with no apprentice calls as a normal result', async () => {
      const summary = buildSummary({
        answer_key: null,
        calls: 0,
        calls_without_answer_key: 0,
        agreement_rate: null,
        disagreements: 0,
        label_coverage: null,
        counts: {}
      });
      mockFetch(response({ summary, examples: [] }, { headers: { ...PAGE_HEADERS, 'X-Total-Count': '0', 'X-Total-Pages': '0', 'X-Page': '1' } }));

      const result = await newService().getApprenticeComparison();

      expect(result.summary.calls).toBe(0);
      expect(result.examples).toEqual([]);
      expect(result.pagination.total_count).toBe(0);
      expect(result.pagination.has_next_page).toBe(false);
    });

    it('throws an HttpError carrying 401 for a missing or public key', async () => {
      mockFetch(response({ error: 'Invalid API key' }, { status: 401 }));

      await expect(newService().getApprenticeComparison()).rejects.toMatchObject({ name: 'HttpError', status: 401 });
    });

    it('throws an HttpError carrying 422 and the field errors for a bad filter', async () => {
      mockFetch(response({ errors: { category: ['is not included in the list'] } }, { status: 422 }));

      await expect(newService().getApprenticeComparison({ category: 'bogus' as never })).rejects.toMatchObject({
        name: 'HttpError',
        status: 422,
        message: expect.stringContaining('is not included in the list')
      });
    });

    it('throws an HttpError carrying 504 when the comparison timed out', async () => {
      mockFetch(response({ errors: { system: ['The comparison took too long; try a shorter window or a workload_id'] } }, { status: 504 }));

      await expect(newService().getApprenticeComparison()).rejects.toMatchObject({ name: 'HttpError', status: 504 });
    });

    it('rejects an invalid Date before any request', async () => {
      const fetchMock = mockFetch();

      await expect(newService().getApprenticeComparison({ since: new Date('nope') })).rejects.toThrow(
        'since must be a valid Date or an ISO8601 string'
      );
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('masks the API key if a proxy echoes it back in an error body', async () => {
      mockFetch(response('bad key private-key-123', { status: 401 }));

      const error = await newService().getApprenticeComparison().then(
        () => new Error('expected a rejection'),
        (e: unknown) => e as Error
      );

      expect(error.message).not.toContain('private-key-123');
      expect(error.message).toContain('[redacted]');
    });

    it('throws on a non-JSON body rather than returning a half-parsed object', async () => {
      mockFetch(response('<html>502 Bad Gateway</html>'));

      await expect(newService().getApprenticeComparison()).rejects.toThrow('Apprentice comparison response was not valid JSON');
    });

    describe('a malformed response body', () => {
      it.each([
        ['`examples` missing', { summary: buildSummary() }],
        ['`examples` an object', { summary: buildSummary(), examples: { 0: buildExample() } }],
        ['`examples` null', { summary: buildSummary(), examples: null }],
        ['`examples` a string', { summary: buildSummary(), examples: 'none' }]
      ])('throws a descriptive Error, not a TypeError, when %s', async (_label, body) => {
        mockFetch(response(body));
        const call = newService().getApprenticeComparison();
        await expect(call).rejects.toThrow('Apprentice comparison response was malformed: `examples` was not an array');
        await expect(call).rejects.not.toBeInstanceOf(TypeError);
      });

      it.each([
        ['`summary` missing', { examples: [] }],
        ['`summary` null', { summary: null, examples: [] }],
        ['`summary` an array', { summary: [], examples: [] }],
        ['`summary` a string', { summary: 'x', examples: [] }]
      ])('throws a descriptive Error when %s', async (_label, body) => {
        mockFetch(response(body));
        await expect(newService().getApprenticeComparison()).rejects.toThrow(
          'Apprentice comparison response was malformed: `summary` was not an object'
        );
      });

      it.each([
        ['an array', '[]'],
        ['null', 'null'],
        ['a number', '3']
      ])('throws a descriptive Error when the body itself is %s', async (_label, text) => {
        mockFetch(response(text));
        await expect(newService().getApprenticeComparison()).rejects.toThrow(/^Apprentice comparison response was (malformed|not a JSON object)/);
      });
    });

    it('is a read, so a dry run still issues the request', async () => {
      const fetchMock = mockFetch(response({ summary: buildSummary(), examples: [] }));

      await newService({ dryRun: true }).getApprenticeComparison();

      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });

  describe('Coolhand#getApprenticeComparison', () => {
    it('delegates to the service with the same options', async () => {
      const fetchMock = mockFetch(response({ summary: buildSummary(), examples: [buildExample()] }, { headers: PAGE_HEADERS }));
      const coolhand = new Coolhand({ apiKey: 'private-key-123', silent: true });

      const result = await coolhand.getApprenticeComparison({ workloadId: 'abc123', per: 5 });

      expect(new URL(fetchMock.mock.calls[0][0]).search).toBe('?workload_id=abc123&per=5');
      expect(result.examples).toHaveLength(1);
      expect(result.pagination.total_count).toBe(12);
    });
  });
});
