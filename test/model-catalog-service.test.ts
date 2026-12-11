import { ModelCatalogService, ModelCatalogServiceConfig } from '../src/services/ModelCatalogService';
import { Coolhand } from '../src/coolhand';
import { ModelCatalogEntry } from '../src/types';

const originalFetch = (global as any).fetch;
const originalEnvKey = process.env.COOLHAND_API_KEY;

function buildEntry(overrides: Partial<ModelCatalogEntry> = {}): ModelCatalogEntry {
  return {
    slug: 'openai-gpt-4o',
    source_api: 'openai',
    provider: 'openai',
    model: 'gpt-4o',
    display_name: 'GPT-4o',
    context_window: 128000,
    per_input_cost_per_token: 0.0000025,
    per_output_cost_per_token: 0.00001,
    ...overrides
  };
}

function mockFetch(bodyObj: unknown, { ok = true, status = 200 }: { ok?: boolean; status?: number } = {}): jest.Mock {
  const fn = jest.fn().mockResolvedValue({
    ok,
    status,
    text: jest.fn().mockResolvedValue(typeof bodyObj === 'string' ? bodyObj : JSON.stringify(bodyObj)),
    headers: new Headers()
  });
  (global as any).fetch = fn;
  return fn;
}

const lastUrl = (fn: jest.Mock): URL => new URL(fn.mock.calls[fn.mock.calls.length - 1][0]);
const lastHeaders = (fn: jest.Mock): Record<string, string> => fn.mock.calls[fn.mock.calls.length - 1][1].headers;

function newService(overrides: ModelCatalogServiceConfig = {}): ModelCatalogService {
  return new ModelCatalogService(overrides);
}

function restoreEnv(): void {
  (global as any).fetch = originalFetch;
  if (originalEnvKey === undefined) {
    delete process.env.COOLHAND_API_KEY;
  } else {
    process.env.COOLHAND_API_KEY = originalEnvKey;
  }
}

describe('ModelCatalogService', () => {
  beforeEach(() => {
    delete process.env.COOLHAND_API_KEY;
  });

  afterEach(restoreEnv);

  it('constructs with no arguments and targets the inference_apis collection', () => {
    expect(newService().getApiEndpoint()).toBe('https://coolhandlabs.com/api/v2/inference_apis');
  });

  describe('auth header', () => {
    it('sends no X-API-Key header when no key is configured', async () => {
      const fetchMock = mockFetch([]);

      await newService().searchModels();

      expect(lastHeaders(fetchMock)).toEqual({ Accept: 'application/json' });
    });

    it('sends the configured key as X-API-Key, falling back to COOLHAND_API_KEY', async () => {
      const fetchMock = mockFetch([]);

      await newService({ apiKey: 'key-123' }).searchModels();
      expect(lastHeaders(fetchMock)['X-API-Key']).toBe('key-123');

      process.env.COOLHAND_API_KEY = 'env-key';
      await newService().searchModels();
      expect(lastHeaders(fetchMock)['X-API-Key']).toBe('env-key');

      await newService({ apiKey: '' }).searchModels();
      expect(lastHeaders(fetchMock)).not.toHaveProperty('X-API-Key');
    });

    it('surfaces the anonymous rate limit as a 429', async () => {
      mockFetch({ error: 'Rate limit exceeded.' }, { ok: false, status: 429 });

      await expect(newService().searchModels()).rejects.toMatchObject({ name: 'HttpError', status: 429 });
    });
  });

  describe('searchModels', () => {
    it('sends no query params when called with no arguments', async () => {
      const fetchMock = mockFetch([]);

      await newService().searchModels();

      expect(lastUrl(fetchMock).toString()).toBe('https://coolhandlabs.com/api/v2/inference_apis');
    });

    it('maps named filters to bracket-encoded q[...] predicates', async () => {
      const fetchMock = mockFetch([]);

      await newService().searchModels({
        sourceApi: 'openai',
        provider: 'openai',
        model: 'gpt',
        modelType: 'chat',
        sort: 'per_input_cost asc'
      });

      const url = lastUrl(fetchMock);
      expect(url.search).toContain('q%5Bsource_api_eq%5D=openai');
      expect(url.searchParams.get('q[provider_eq]')).toBe('openai');
      expect(url.searchParams.get('q[model_cont]')).toBe('gpt');
      expect(url.searchParams.get('q[model_type_eq]')).toBe('chat');
      expect(url.searchParams.get('q[s]')).toBe('per_input_cost asc');
    });

    it('comma-joins capability and modality lists, and passes strings through', async () => {
      const fetchMock = mockFetch([]);

      await newService().searchModels({
        capability: ['vision', 'function_calling'],
        inputModality: 'image',
        outputModality: [' text ', 'audio']
      });

      const params = lastUrl(fetchMock).searchParams;
      expect(params.get('capability')).toBe('vision,function_calling');
      expect(params.get('input_modality')).toBe('image');
      expect(params.get('output_modality')).toBe('text,audio');
    });

    it('omits empty or blank lists', async () => {
      const fetchMock = mockFetch([]);

      await newService().searchModels({ capability: [], inputModality: ' ', outputModality: ['', ' '] });

      expect(lastUrl(fetchMock).search).toBe('');
    });

    it('preserves false booleans and sends true ones', async () => {
      const fetchMock = mockFetch([]);

      await newService().searchModels({ availableForBakeoff: false, includeDeprecated: false });
      expect(lastUrl(fetchMock).searchParams.get('available_for_bakeoff')).toBe('false');
      expect(lastUrl(fetchMock).searchParams.get('include_deprecated')).toBe('false');

      await newService().searchModels({ availableForBakeoff: true, includeDeprecated: true });
      expect(lastUrl(fetchMock).searchParams.get('available_for_bakeoff')).toBe('true');
      expect(lastUrl(fetchMock).searchParams.get('include_deprecated')).toBe('true');
    });

    it('passes raw predicates through as q[key], with named fields winning on a clash', async () => {
      const fetchMock = mockFetch([]);

      await newService().searchModels({
        provider: 'anthropic',
        predicates: { per_input_cost_lt: 0.000001, context_window_gteq: 100000, weights_access_eq: 'open', provider_eq: 'openai' }
      });

      const params = lastUrl(fetchMock).searchParams;
      expect(params.get('q[per_input_cost_lt]')).toBe('0.000001');
      expect(params.get('q[context_window_gteq]')).toBe('100000');
      expect(params.get('q[weights_access_eq]')).toBe('open');
      expect(params.get('q[provider_eq]')).toBe('anthropic');
    });

    it('returns the bare array', async () => {
      const entries = [buildEntry(), buildEntry({ slug: 'other', new_server_field: 'kept' })];
      mockFetch(entries);

      await expect(newService().searchModels()).resolves.toEqual(entries);
    });

    it('throws when the body is a JSON object rather than an array', async () => {
      mockFetch({ error: 'nope' });

      await expect(newService().searchModels()).rejects.toThrow(/not a JSON array/);
    });

    it.each(['null', '"text"'])('throws when the body is a bare scalar (%s)', async (body) => {
      mockFetch(body);

      await expect(newService().searchModels()).rejects.toThrow(/not a JSON object/);
    });

    it('throws an HttpError carrying 400 for a bad filter', async () => {
      mockFetch({ error: 'Invalid filter' }, { ok: false, status: 400 });

      await expect(newService().searchModels({ predicates: { bogus_eq: 'x' } })).rejects.toMatchObject({
        name: 'HttpError',
        status: 400
      });
    });
  });

  describe('getModel', () => {
    it('GETs /:slug and returns the record', async () => {
      const detail = { ...buildEntry(), pricing_tiers: [], history: [] };
      const fetchMock = mockFetch(detail);

      await expect(newService().getModel('openai-gpt-4o')).resolves.toEqual(detail);

      expect(lastUrl(fetchMock).pathname).toBe('/api/v2/inference_apis/openai-gpt-4o');
    });

    it('fetches the model a search row names, using that row\'s slug', async () => {
      const row = buildEntry({ slug: 'anthropic-claude-sonnet' });
      const detail = buildEntry({ slug: 'anthropic-claude-sonnet', pricing_tiers: [] });
      const fetchMock = jest.fn()
        .mockResolvedValueOnce({ ok: true, status: 200, text: jest.fn().mockResolvedValue(JSON.stringify([row])), headers: new Headers() })
        .mockResolvedValueOnce({ ok: true, status: 200, text: jest.fn().mockResolvedValue(JSON.stringify(detail)), headers: new Headers() });
      (global as any).fetch = fetchMock;
      const service = newService();

      const [found] = await service.searchModels({ provider: 'anthropic' });
      const model = await service.getModel(found.slug);

      expect(lastUrl(fetchMock).pathname).toBe('/api/v2/inference_apis/anthropic-claude-sonnet');
      expect(model).toEqual(detail);
    });

    it('percent-encodes the slug as one path segment', async () => {
      const fetchMock = mockFetch({});

      await newService().getModel('a/b c');

      expect(lastUrl(fetchMock).pathname).toBe('/api/v2/inference_apis/a%2Fb%20c');
    });

    it.each(['', '   ', '.', '..'])('rejects %j before issuing a request', async (slug) => {
      const fetchMock = jest.fn();
      (global as any).fetch = fetchMock;

      await expect(newService().getModel(slug)).rejects.toThrow('slug must be a non-empty string');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('throws an HttpError carrying 404 for an unknown slug', async () => {
      mockFetch({ error: 'Not found' }, { ok: false, status: 404 });

      await expect(newService().getModel('nope')).rejects.toMatchObject({ name: 'HttpError', status: 404 });
    });
  });
});

describe('Coolhand model catalog methods', () => {
  afterEach(restoreEnv);

  it('delegate to the service and send the instance key, not COOLHAND_API_KEY', async () => {
    process.env.COOLHAND_API_KEY = 'env-key';
    const fetchMock = mockFetch([]);
    const coolhand = new Coolhand({ apiKey: 'instance-key', baseUrl: 'http://localhost:3000' });

    await coolhand.searchModels({ provider: 'openai' });
    expect(lastUrl(fetchMock).toString()).toBe('http://localhost:3000/api/v2/inference_apis?q%5Bprovider_eq%5D=openai');
    expect(lastHeaders(fetchMock)['X-API-Key']).toBe('instance-key');

    await coolhand.getModel('a-slug');
    expect(lastUrl(fetchMock).pathname).toBe('/api/v2/inference_apis/a-slug');
  });
});
