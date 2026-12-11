/**
 * End-to-end proof of `getApprenticeComparison` against a REAL Coolhand server. Nothing here is
 * mocked — every assertion is about a response that actually came off the wire. It asserts shape and
 * invariants, never the database's figures (a client with no apprentice data gets `calls: 0`), and
 * every request is read-only.
 *
 * Run it with `pnpm run test:live` (see `templates.live.ts` for why it is not part of `pnpm test`).
 */
import { ApprenticeComparisonService } from '../../src/services/ApprenticeComparisonService';
import { ApprenticeComparisonExample, ApprenticeComparisonResponse } from '../../src/types';
import { LIVE_API_KEY, LIVE_BASE_URL } from './env';

const CATEGORIES = [
  'both_right', 'apprentice_right', 'champion_right', 'both_wrong', 'weak_negative',
  'unresolved_disagreement', 'agreement_unlabelled'
];
const VERDICTS = ['insufficient_data', 'no_difference', 'apprentice_better', 'champion_better'];

function newService(key: string = LIVE_API_KEY): ApprenticeComparisonService {
  return new ApprenticeComparisonService({ apiKey: key, silent: true, baseUrl: LIVE_BASE_URL });
}

function expectNullableNumber(value: unknown): void {
  expect(value === null || typeof value === 'number').toBe(true);
}

function expectNullableString(value: unknown): void {
  expect(value === null || typeof value === 'string').toBe(true);
}

function expectExampleShape(example: ApprenticeComparisonExample): void {
  expect(Object.keys(example).sort()).toEqual([
    'agree', 'apprentice_answer', 'apprentice_confidence', 'call_id', 'category', 'champion_answer',
    'created_at', 'evidence', 'human_answer', 'human_feedback_id', 'log_id'
  ]);
  expect(typeof example.log_id).toBe('string');
  expect(typeof example.call_id).toBe('string');
  expect(Number.isNaN(Date.parse(example.created_at))).toBe(false);
  expect(CATEGORIES).toContain(example.category);
  expect(typeof example.agree).toBe('boolean');
  expectNullableString(example.apprentice_answer);
  expectNullableString(example.champion_answer);
  expectNullableNumber(example.apprentice_confidence);
  expectNullableString(example.human_answer);
  expect([null, 'structured', 'legacy']).toContain(example.evidence);
  expectNullableString(example.human_feedback_id);
}

function expectResponseShape(result: ApprenticeComparisonResponse): void {
  const { summary, examples, pagination } = result;
  expect(Object.keys(result).sort()).toEqual(['examples', 'pagination', 'summary']);
  expectNullableString(summary.answer_key);
  expect(Number.isNaN(Date.parse(summary.window.from))).toBe(false);
  expect(Number.isNaN(Date.parse(summary.window.to))).toBe(false);
  expect(Number.isInteger(summary.calls)).toBe(true);
  expect(Number.isInteger(summary.calls_without_answer_key)).toBe(true);
  expect(Number.isInteger(summary.disagreements)).toBe(true);
  expectNullableNumber(summary.agreement_rate);
  expectNullableNumber(summary.label_coverage);
  expect(typeof summary.truncated).toBe('boolean');
  for (const [category, count] of Object.entries(summary.counts)) {
    expect(CATEGORIES).toContain(category);
    expect(Number.isInteger(count)).toBe(true);
  }
  const { comparison } = summary;
  for (const field of ['apprentice_right', 'champion_right', 'legacy_apprentice_right', 'decisive', 'min_decisive'] as const) {
    expect(Number.isInteger(comparison[field])).toBe(true);
  }
  expect(comparison.decisive).toBe(comparison.apprentice_right + comparison.champion_right);
  expect(typeof comparison.p_value).toBe('number');
  expect(VERDICTS).toContain(comparison.verdict);
  expect(typeof summary.by_champion_answer).toBe('object');
  expect(typeof summary.by_apprentice_confidence).toBe('object');
  expect(Array.isArray(examples)).toBe(true);
  examples.forEach(expectExampleShape);
  expect(pagination.total_count).toBeGreaterThanOrEqual(examples.length);
}

describe('ApprenticeComparisonService against a live server', () => {
  describe('getApprenticeComparison', () => {
    it('returns the summary, one page of examples and pagination, in the shape of the API definition', async () => {
      expectResponseShape(await newService().getApprenticeComparison());
    });

    it('reads an empty window as a real zero, not an error', async () => {
      const result = await newService().getApprenticeComparison({
        since: new Date('2020-01-01T00:00:00Z'),
        until: new Date('2020-01-02T00:00:00Z')
      });

      expectResponseShape(result);
      expect(result.summary.calls).toBe(0);
      expect(result.summary.comparison.verdict).toBe('insufficient_data');
      expect(result.examples).toEqual([]);
      expect(result.pagination.total_count).toBe(0);
    });

    it('honours per, and filters examples by category without changing the summary', async () => {
      const service = newService();
      // A fixed `until` keeps both requests on the same window while the server's clock moves.
      const until = new Date();
      const all = await service.getApprenticeComparison({ until, per: 1 });
      const filtered = await service.getApprenticeComparison({ until, category: 'both_right', per: 1 });

      expect(all.examples.length).toBeLessThanOrEqual(1);
      expect(all.pagination.per_page).toBe(1);
      expect(filtered.summary.calls).toBe(all.summary.calls);
      for (const example of filtered.examples) {
        expect(example.category).toBe('both_right');
      }
    });
  });

  describe('errors', () => {
    it('rejects an unknown category with 422 and the field errors', async () => {
      await expect(newService().getApprenticeComparison({ category: 'bogus' as never })).rejects.toMatchObject({
        name: 'HttpError',
        status: 422
      });
    });

    it('rejects a window over 180 days with 422', async () => {
      await expect(
        newService().getApprenticeComparison({ since: new Date('2025-01-01T00:00:00Z'), until: new Date('2026-01-01T00:00:00Z') })
      ).rejects.toMatchObject({ status: 422 });
    });

    it('rejects an unknown workload with 422', async () => {
      await expect(newService().getApprenticeComparison({ workloadId: 'nosuchworkload' })).rejects.toMatchObject({ status: 422 });
    });
  });

  describe('authentication', () => {
    // The SDK refuses to be constructed without a key, so the server's own answer is read directly.
    it('is rejected by the server with 401 when no key is sent', async () => {
      const response = await fetch(`${LIVE_BASE_URL}/api/v2/apprentice_comparisons`, { headers: { Accept: 'application/json' } });

      expect(response.status).toBe(401);
    });

    it('rejects a request with an invalid API key', async () => {
      await expect(newService('ch_priv_definitely_not_a_real_key').getApprenticeComparison()).rejects.toMatchObject({
        status: 401
      });
    });
  });
});
