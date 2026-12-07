import { OptimizationService, OptimizationServiceConfig } from '../src/services/OptimizationService';
import { Optimization, OptimizationDetail } from '../src/types';

const originalFetch = (global as any).fetch;

function mockGetFetch(
  bodyObj: any,
  { ok = true, status = 200, headers = {} }: { ok?: boolean; status?: number; headers?: Record<string, string> } = {}
): any {
  const text = typeof bodyObj === 'string' ? bodyObj : JSON.stringify(bodyObj);
  return jest.fn().mockResolvedValue({ ok, status, text: jest.fn().mockResolvedValue(text), headers: new Headers(headers) });
}

function captureRequest(body: unknown = []): { url: () => URL; init: () => any } {
  let capturedUrl: string | undefined;
  let capturedInit: any;
  (global as any).fetch = jest.fn().mockImplementation(async (url: string, init: any) => {
    capturedUrl = url;
    capturedInit = init;
    return { ok: true, status: 200, text: jest.fn().mockResolvedValue(JSON.stringify(body)), headers: new Headers() };
  });
  return { url: () => new URL(capturedUrl as string), init: () => capturedInit };
}

// Only the always-present fields: the nullable ones are present as null, every optional one absent.
function buildOptimization(overrides: Partial<Optimization> = {}): Optimization {
  return {
    id: 'wz8e1k2b',
    title: 'Switch the classifier to a smaller model',
    status: 'proposed',
    optimization_type: 'improvement',
    category: 'cost_reduction',
    complexity: 'low_complexity',
    impact: 'high_impact',
    client_name: 'Acme',
    template_id: 'j35494sql6yd',
    template_name: 'Classifier',
    workload_name: 'Agent Engineering',
    created_at: '2026-11-02T10:15:00Z',
    ...overrides
  };
}

function newService(overrides: Partial<OptimizationServiceConfig> = {}): OptimizationService {
  return new OptimizationService({ apiKey: 'private-key-123', silent: true, ...overrides });
}

describe('OptimizationService', () => {
  afterEach(() => {
    (global as any).fetch = originalFetch;
  });

  it('targets the optimizations collection on the production endpoint', () => {
    expect(newService().getApiEndpoint()).toBe('https://coolhandlabs.com/api/v2/optimizations');
  });

  describe('listOptimizations', () => {
    it('sends no query params when called with no arguments', async () => {
      const seen = captureRequest();

      await newService().listOptimizations();

      expect(seen.url().toString()).toBe('https://coolhandlabs.com/api/v2/optimizations');
    });

    it('maps camelCase params onto the snake_case query params the endpoint expects', async () => {
      const seen = captureRequest();

      await newService().listOptimizations({
        status: 'dismissed',
        optimizationType: 'error_fix',
        category: 'model_deprecation',
        templateId: 'tpl1',
        workloadId: 'wl1',
        optimizationId: 'opt1',
        search: 'classifier',
        daysBack: 30,
        sortBy: 'created_at_desc',
        page: 2,
        per: 50
      });

      const params = seen.url().searchParams;
      expect(params.get('status')).toBe('dismissed');
      expect(params.get('optimization_type')).toBe('error_fix');
      expect(params.get('category')).toBe('model_deprecation');
      expect(params.get('template_id')).toBe('tpl1');
      expect(params.get('workload_id')).toBe('wl1');
      expect(params.get('optimization_id')).toBe('opt1');
      expect(params.get('search')).toBe('classifier');
      expect(params.get('days_back')).toBe('30');
      expect(params.get('sort_by')).toBe('created_at_desc');
      expect(params.get('page')).toBe('2');
      expect(params.get('per')).toBe('50');
      expect(params.get('per_page')).toBeNull();
    });

    it('never sends a client_id param — the client is derived from the API key', async () => {
      const seen = captureRequest();

      await newService().listOptimizations({ clientId: 'someone-else' } as any);

      expect(seen.url().searchParams.get('client_id')).toBeNull();
    });

    it('sends the private API key and asks for JSON', async () => {
      const seen = captureRequest();

      await newService().listOptimizations();

      expect(seen.init().method).toBe('GET');
      expect(seen.init().headers['X-API-Key']).toBe('private-key-123');
      expect(seen.init().headers.Accept).toBe('application/json');
    });

    it('returns { optimizations, pagination }, reading pagination off the headers', async () => {
      const optimizations = [buildOptimization(), buildOptimization({ id: 'b2' })];
      (global as any).fetch = mockGetFetch(optimizations, {
        headers: { 'X-Page': '3', 'X-Per-Page': '2', 'X-Total-Count': '7', 'X-Total-Pages': '4' }
      });

      const result = await newService().listOptimizations({ page: 3, per: 2 });

      expect(result.optimizations).toEqual(optimizations);
      expect(result.pagination).toEqual({
        current_page: 3,
        per_page: 2,
        total_count: 7,
        total_pages: 4,
        has_next_page: true,
        has_prev_page: true
      });
    });

    it('returns an empty page for no matches', async () => {
      (global as any).fetch = mockGetFetch([], {
        headers: { 'X-Page': '1', 'X-Per-Page': '25', 'X-Total-Count': '0', 'X-Total-Pages': '0' }
      });

      const result = await newService().listOptimizations({ search: 'zz' });

      expect(result.optimizations).toEqual([]);
      expect(result.pagination.total_count).toBe(0);
      expect(result.pagination.has_next_page).toBe(false);
    });

    it('keeps the always-present nullable fields as null and the optional fields absent', async () => {
      const bare = buildOptimization({
        category: null,
        complexity: null,
        impact: null,
        client_name: null,
        template_id: null,
        template_name: null,
        workload_name: null
      });
      (global as any).fetch = mockGetFetch([bare]);

      const { optimizations } = await newService().listOptimizations();

      const [row] = optimizations;
      for (const field of ['category', 'complexity', 'impact', 'client_name', 'template_id', 'template_name', 'workload_name'] as const) {
        expect(row[field]).toBeNull();
      }
      for (const field of [
        'optimization_thesis', 'dismissal_explanation', 'reason_code', 'dismissed_by', 'reopen_explanation',
        'reopened_at', 'warnings', 'pr_number', 'pr_url', 'assignment', 'work_item_url', 'completion_note',
        'completed_by', 'completion_source', 'completed_at', 'dismissed_at'
      ]) {
        expect(row).not.toHaveProperty(field);
        expect((row as unknown as Record<string, unknown>)[field]).toBeUndefined();
      }
    });

    it('passes completion_source and completed_at through on a completed optimization', async () => {
      const completed = buildOptimization({
        status: 'completed',
        completion_source: 'merged_change_suggestion',
        completed_at: '2026-11-20T08:30:00Z',
        completed_by: { name: 'Dana', type: 'user' },
        completion_note: 'Shipped in #412',
        work_item_url: 'https://github.com/acme/app/pull/412',
        pr_number: 412,
        pr_url: 'https://github.com/acme/app/pull/412'
      });
      (global as any).fetch = mockGetFetch([completed]);

      const { optimizations } = await newService().listOptimizations({ status: 'completed' });

      expect(optimizations[0]).toEqual(completed);
      expect(optimizations[0].completion_source).toBe('merged_change_suggestion');
      expect(optimizations[0].completed_at).toBe('2026-11-20T08:30:00Z');
      expect(optimizations[0]).not.toHaveProperty('dismissed_at');
    });

    it('passes dismissed_at through on a dismissed optimization', async () => {
      const dismissed = buildOptimization({
        status: 'dismissed',
        dismissed_at: '2026-11-15T12:00:00Z',
        dismissed_by: { name: 'Coolhand', type: 'coolhand' },
        reason_code: 'not_relevant',
        dismissal_explanation: 'We do not use this model',
        reopen_explanation: 'Now we do',
        reopened_at: '2026-11-16T09:00:00Z'
      });
      (global as any).fetch = mockGetFetch([dismissed]);

      const { optimizations } = await newService().listOptimizations({ status: 'dismissed' });

      expect(optimizations[0]).toEqual(dismissed);
      expect(optimizations[0].dismissed_at).toBe('2026-11-15T12:00:00Z');
      expect(optimizations[0]).not.toHaveProperty('completion_source');
      expect(optimizations[0]).not.toHaveProperty('completed_at');
    });

    it('passes warnings and assignment through untouched', async () => {
      const proposed = buildOptimization({
        optimization_thesis: 'A smaller model is enough for this task',
        warnings: [
          {
            kind: 'cross_workload_link',
            message: '1 feedback item(s) from Support linked to an optimization in Agent Engineering.',
            reason: 'Same prompt',
            feedback_ids: ['fb1'],
            feedback_workload_ids: ['wl2'],
            created_at: '2026-11-03T10:00:00Z'
          },
          {
            kind: 'pr_closed_unmerged',
            message: 'https://github.com/acme/app/pull/9 was closed without merging.',
            pr_url: 'https://github.com/acme/app/pull/9',
            created_at: '2026-11-04T10:00:00Z'
          }
        ],
        assignment: {
          assigned_to: { name: 'Dana', type: 'user' },
          assigned_at: '2026-11-01T10:00:00Z',
          days_ago: 8,
          stale: true,
          work_item_url: 'https://example.com/ticket/1'
        }
      });
      (global as any).fetch = mockGetFetch([proposed]);

      const { optimizations } = await newService().listOptimizations();

      expect(optimizations[0]).toEqual(proposed);
      expect(optimizations[0].warnings?.[1]).not.toHaveProperty('feedback_ids');
      expect(optimizations[0]).not.toHaveProperty('agent_instructions');
    });

    it('throws an HttpError carrying 401 for a missing or public key', async () => {
      (global as any).fetch = mockGetFetch({ error: 'API key is required' }, { ok: false, status: 401 });

      await expect(newService().listOptimizations()).rejects.toMatchObject({ name: 'HttpError', status: 401 });
    });

    it('throws an HttpError carrying 404 for an id filter that is not this client\'s', async () => {
      (global as any).fetch = mockGetFetch({ errors: { template_id: ['not found'] } }, { ok: false, status: 404 });

      await expect(newService().listOptimizations({ templateId: 'other' })).rejects.toMatchObject({ status: 404 });
    });

    it('throws an HttpError carrying 422 and the errors body for an invalid filter', async () => {
      (global as any).fetch = mockGetFetch({ errors: { sort_by: ['is not included in the list'] } }, { ok: false, status: 422 });

      await expect(newService().listOptimizations({ sortBy: 'bogus' as never })).rejects.toMatchObject({
        status: 422,
        message: expect.stringContaining('"sort_by"')
      });
    });

    it('surfaces the statement timeout as a distinguishable 504', async () => {
      (global as any).fetch = mockGetFetch({ errors: { system: ['Query timed out'] } }, { ok: false, status: 504 });

      await expect(newService().listOptimizations()).rejects.toMatchObject({ status: 504 });
    });

    it('throws on a non-JSON body rather than returning a half-parsed object', async () => {
      (global as any).fetch = mockGetFetch('<html>502 Bad Gateway</html>');

      await expect(newService().listOptimizations()).rejects.toThrow('Optimization response was not valid JSON');
    });
  });

  describe('getOptimization', () => {
    function buildDetail(overrides: Partial<OptimizationDetail> = {}): OptimizationDetail {
      return { ...buildOptimization(), ...overrides };
    }

    it('GETs the optimization by hashid with the private key and no query params', async () => {
      const seen = captureRequest(buildDetail());

      await newService().getOptimization('wz8e1k2b');

      expect(seen.url().toString()).toBe('https://coolhandlabs.com/api/v2/optimizations/wz8e1k2b');
      expect(seen.init().method).toBe('GET');
      expect(seen.init().headers['X-API-Key']).toBe('private-key-123');
    });

    it('percent-encodes the id as one path segment', async () => {
      const seen = captureRequest(buildDetail());

      await newService().getOptimization('a/b?c');

      expect(seen.url().pathname).toBe('/api/v2/optimizations/a%2Fb%3Fc');
      expect(seen.url().search).toBe('');
    });

    it('returns agent_instructions while the optimization is proposed', async () => {
      const proposed = buildDetail({ agent_instructions: '# Brief\n\nSwitch the model.' });
      (global as any).fetch = mockGetFetch(proposed);

      const result = await newService().getOptimization('wz8e1k2b');

      expect(result).toEqual(proposed);
      expect(result.agent_instructions).toBe('# Brief\n\nSwitch the model.');
    });

    it('has no agent_instructions once the optimization is no longer proposed', async () => {
      const completed = buildDetail({
        status: 'completed',
        completion_source: 'detected',
        completed_at: '2026-11-20T08:30:00Z'
      });
      (global as any).fetch = mockGetFetch(completed);

      const result = await newService().getOptimization('wz8e1k2b');

      expect(result.completion_source).toBe('detected');
      expect(result.completed_at).toBe('2026-11-20T08:30:00Z');
      expect(result).not.toHaveProperty('agent_instructions');
      expect(result).not.toHaveProperty('dismissed_at');
    });

    it.each(['', '   ', '.', '..'])('rejects id %j before any request', async (id) => {
      const fetchMock = jest.fn();
      (global as any).fetch = fetchMock;

      await expect(newService().getOptimization(id)).rejects.toThrow('getOptimization: id must be a non-empty string');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('throws an HttpError carrying 401 for a missing or public key', async () => {
      (global as any).fetch = mockGetFetch({ error: 'API key is required' }, { ok: false, status: 401 });

      await expect(newService().getOptimization('wz8e1k2b')).rejects.toMatchObject({ name: 'HttpError', status: 401 });
    });

    it('throws an HttpError carrying 404 for an unknown or foreign id', async () => {
      (global as any).fetch = mockGetFetch({ errors: { base: ['Not found'] } }, { ok: false, status: 404 });

      await expect(newService().getOptimization('nope')).rejects.toMatchObject({ name: 'HttpError', status: 404 });
    });

    it('throws on a non-JSON body', async () => {
      (global as any).fetch = mockGetFetch('<html>502 Bad Gateway</html>');

      await expect(newService().getOptimization('wz8e1k2b')).rejects.toThrow('Optimization response was not valid JSON');
    });
  });
});
