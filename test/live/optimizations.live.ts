/**
 * End-to-end proof of `listOptimizations`/`getOptimization` against a REAL Coolhand server. Nothing
 * here is mocked. Opt-in like the other live suites (`pnpm run test:live`).
 *
 *   COOLHAND_LIVE_BASE_URL=http://127.0.0.1:3111 \
 *   COOLHAND_LIVE_API_KEY=<your private key> \
 *   pnpm run test:live test/live/optimizations.live.ts
 *
 * Unlike the other live suites this one does not import ./env, because it must run without a key: the authentication block only needs the
 * base URL and proves a missing or invalid key is a 401, and the authenticated block is skipped.
 * Every request is read-only.
 */
import { OptimizationService } from '../../src/services/OptimizationService';
import { Optimization, OptimizationDetail } from '../../src/types';

const baseUrl = process.env.COOLHAND_LIVE_BASE_URL;
const apiKey = process.env.COOLHAND_LIVE_API_KEY;

if (!baseUrl) {
  throw new Error('Live tests need COOLHAND_LIVE_BASE_URL in the environment. Set it and re-run `pnpm run test:live`.');
}

const STATUSES = ['draft', 'proposed', 'dismissed', 'completed', 'queued'];
const TYPES = ['improvement', 'suggestion', 'setup', 'error_fix', 'operational', 'wildcard_report'];
const COMPLETION_SOURCES = ['detected', 'fixed_by_client', 'merged_change_suggestion', 'manual'];
const NULLABLE_STRINGS = ['category', 'complexity', 'impact', 'client_name', 'template_id', 'template_name', 'workload_name'] as const;
const OPTIONAL_FIELDS = [
  'optimization_thesis', 'dismissal_explanation', 'reason_code', 'dismissed_by', 'reopen_explanation', 'reopened_at',
  'warnings', 'pr_number', 'pr_url', 'assignment', 'work_item_url', 'completion_note', 'completed_by',
  'completion_source', 'completed_at', 'dismissed_at', 'agent_instructions'
];

function newService(key: string): OptimizationService {
  return new OptimizationService({ apiKey: key, silent: true, baseUrl });
}

function expectOptimizationShape(row: Optimization | OptimizationDetail): void {
  expect(typeof row.id).toBe('string');
  expect(typeof row.title).toBe('string');
  expect(STATUSES).toContain(row.status);
  expect(TYPES).toContain(row.optimization_type);
  for (const field of NULLABLE_STRINGS) {
    expect(row[field] === null || typeof row[field] === 'string').toBe(true);
  }
  expect(Number.isNaN(Date.parse(row.created_at))).toBe(false);

  // Optional fields are omitted, never null.
  for (const field of OPTIONAL_FIELDS) {
    expect((row as unknown as Record<string, unknown>)[field]).not.toBeNull();
  }
  if (row.status === 'completed') {
    expect(row.dismissed_at).toBeUndefined();
  } else {
    expect(row.completion_source).toBeUndefined();
    expect(row.completed_at).toBeUndefined();
  }
  if (row.status !== 'dismissed') {
    expect(row.dismissed_at).toBeUndefined();
  }
  if (row.completion_source !== undefined) {
    expect(COMPLETION_SOURCES).toContain(row.completion_source);
  }
  for (const field of ['completed_at', 'dismissed_at'] as const) {
    const value = row[field];
    if (value !== undefined) {
      expect(Number.isNaN(Date.parse(value))).toBe(false);
    }
  }
}

describe('OptimizationService authentication against a live server', () => {
  // The SDK refuses to be constructed without a key, so a keyless request is made with plain fetch.
  it('rejects a request with no key with 401 on both endpoints', async () => {
    for (const path of ['/api/v2/optimizations', '/api/v2/optimizations/anything']) {
      const response = await fetch(`${baseUrl}${path}`, { headers: { Accept: 'application/json' } });
      expect(response.status).toBe(401);
    }
  });

  it('rejects an invalid key with 401 on both endpoints', async () => {
    const service = newService('ch_priv_definitely_not_a_real_key');

    await expect(service.listOptimizations()).rejects.toMatchObject({ name: 'HttpError', status: 401 });
    await expect(service.getOptimization('anything')).rejects.toMatchObject({ name: 'HttpError', status: 401 });
  });
});

// Needs a private key, which is deliberately never written down: skipped when none is in the environment.
const describeAuthenticated = apiKey ? describe : describe.skip;

describeAuthenticated('OptimizationService against a live server (private key)', () => {
  // Built lazily: `describe.skip` still runs this body, and the SDK rejects an empty key.
  const service = (): OptimizationService => newService(apiKey ?? '');

  it('lists optimizations and reads pagination off the response headers', async () => {
    const { optimizations, pagination } = await service().listOptimizations({ per: 5 });

    for (const row of optimizations) {
      expectOptimizationShape(row);
    }
    expect(pagination.current_page).toBe(1);
    expect(pagination.per_page).toBe(5);
    expect(pagination.total_count).toBeGreaterThanOrEqual(optimizations.length);
  });

  it('filters by status, and a completed row only ever carries a known completion_source', async () => {
    const { optimizations } = await service().listOptimizations({ status: 'completed', per: 25 });

    for (const row of optimizations) {
      expectOptimizationShape(row);
      expect(row.status).toBe('completed');
    }
  });

  it('gets one optimization by id, with agent_instructions only on get and only while proposed', async () => {
    const { optimizations } = await service().listOptimizations({ per: 25 });
    expect(optimizations.length).toBeGreaterThan(0);
    const proposed = optimizations.find((row) => row.status === 'proposed');
    const other = optimizations.find((row) => row.status !== 'proposed');

    for (const row of optimizations) {
      expect(row).not.toHaveProperty('agent_instructions');
    }
    if (proposed) {
      const detail = await service().getOptimization(proposed.id);
      expectOptimizationShape(detail);
      expect(detail.id).toBe(proposed.id);
      expect(typeof detail.agent_instructions).toBe('string');
    }
    if (other) {
      const detail = await service().getOptimization(other.id);
      expectOptimizationShape(detail);
      expect(detail).not.toHaveProperty('agent_instructions');
    }
  });

  it('404s for an unknown id', async () => {
    await expect(service().getOptimization('zzzzzzzzzz')).rejects.toMatchObject({ status: 404 });
  });

  it('404s for an optimizationId filter that is not this client\'s', async () => {
    await expect(service().listOptimizations({ optimizationId: 'zzzzzzzzzz' })).rejects.toMatchObject({ status: 404 });
  });

  it('422s for an invalid sortBy', async () => {
    await expect(service().listOptimizations({ sortBy: 'nope' as never })).rejects.toMatchObject({ status: 422 });
  });
});
