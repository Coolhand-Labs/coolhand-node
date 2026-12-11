/**
 * End-to-end proof of the model catalog reads against a REAL Coolhand server. Nothing is mocked.
 * The endpoints are public, so this needs no API key, but anonymous callers get 1 request per minute
 * per IP and this suite makes about eight. Set COOLHAND_LIVE_API_KEY to a private key (the only kind
 * that lifts the limit) to run the happy-path tests with it; without one they run anonymously and
 * will hit the 429 unless the server is not rate limiting. The 401 test always uses a bogus key, and needs a fresh per-minute budget to see the 401 rather than a 429.
 *
 * Run it with `COOLHAND_LIVE_BASE_URL=http://127.0.0.1:3111 pnpm exec jest --config jest.live.config.cjs --runInBand --testPathPatterns test/live/model-catalog`.
 */
import { HttpError } from '../../src/services/BaseService';
import { ModelCatalogService } from '../../src/services/ModelCatalogService';
import { ModelCatalogEntry } from '../../src/types';

const baseUrl = process.env.COOLHAND_LIVE_BASE_URL;
if (!baseUrl) {
  throw new Error('Live tests need COOLHAND_LIVE_BASE_URL in the environment. Set it and re-run `pnpm run test:live`.');
}

// The env fallback would otherwise make a "no key" client send COOLHAND_API_KEY.
delete process.env.COOLHAND_API_KEY;
const service = new ModelCatalogService({ baseUrl, apiKey: process.env.COOLHAND_LIVE_API_KEY ?? '' });

function expectEntryShape(entry: ModelCatalogEntry): void {
  expect(typeof entry.slug).toBe('string');
  expect(typeof entry.source_api).toBe('string');
}

describe('ModelCatalogService against a live server (anonymous unless COOLHAND_LIVE_API_KEY is set)', () => {
  it('lists models as a bare array', async () => {
    const models = await service.searchModels();

    expect(models.length).toBeGreaterThan(0);
    models.forEach(expectEntryShape);
  });

  it('filters by provider through q[provider_eq]', async () => {
    const [first] = await service.searchModels();
    const provider = first.provider;
    if (typeof provider !== 'string') {
      throw new Error('expected the first model to have a provider');
    }

    const models = await service.searchModels({ provider });

    expect(models.length).toBeGreaterThan(0);
    for (const model of models) {
      expect(model.provider).toBe(provider);
    }
  });

  it('accepts raw predicates and sort, and the boolean params', async () => {
    const models = await service.searchModels({
      sort: 'per_input_cost asc',
      predicates: { context_window_gteq: 1 },
      includeDeprecated: false,
      availableForBakeoff: false
    });

    expect(Array.isArray(models)).toBe(true);
  });

  it('accepts comma-joined capability filters', async () => {
    const models = await service.searchModels({ capability: ['vision', 'function_calling'] });

    expect(Array.isArray(models)).toBe(true);
  });

  it('fetches the model a list row names, using its slug', async () => {
    const [first] = await service.searchModels();

    const detail = await service.getModel(first.slug);

    expect(detail.slug).toBe(first.slug);
    expect(detail.source_api).toBe(first.source_api);
  });

  it('throws an HttpError carrying 404 for an unknown slug', async () => {
    await expect(service.getModel('definitely-not-a-real-model')).rejects.toMatchObject({
      name: 'HttpError',
      status: 404
    });
  });

  it('throws an HttpError carrying 400 for a bad filter', async () => {
    const error = await service.searchModels({ predicates: { not_a_real_field_eq: 'x' } }).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(HttpError);
    expect((error as HttpError).status).toBe(400);
  });

  it('gives a 401 for an invalid key instead of falling back to anonymous', async () => {
    const badKey = new ModelCatalogService({ baseUrl, apiKey: 'not-a-real-key' });

    const error = await badKey.searchModels().catch((err: unknown) => err);

    expect(error).toBeInstanceOf(HttpError);
    expect((error as HttpError).status).toBe(401);
  });
});
