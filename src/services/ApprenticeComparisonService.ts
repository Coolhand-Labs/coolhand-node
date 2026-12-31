import { ApprenticeComparisonExample, ApprenticeComparisonParams, ApprenticeComparisonResponse, ApprenticeComparisonSummary } from '../types';
import { BaseService, BaseServiceConfig } from './BaseService.js';

export interface ApprenticeComparisonServiceConfig extends BaseServiceConfig {}

interface ApprenticeComparisonBody {
  summary: ApprenticeComparisonSummary;
  examples: ApprenticeComparisonExample[];
}

// Checks only that `summary` is an object; its fields are not validated individually.
function isSummary(value: unknown): value is ApprenticeComparisonSummary {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Access to `GET /api/v2/apprentice_comparisons` — how a Squishling apprentice (an LLM shadowing a
 * Ruby implementation, the champion, which still answers every call) compares with the champion,
 * judged by what people did with the champion's answers. Read-only.
 *
 * Requires the client's **private** API key — the public key is refused with a `401`. Throws on
 * failure, like the other read services.
 */
export class ApprenticeComparisonService extends BaseService {
  constructor(config: ApprenticeComparisonServiceConfig) {
    super(config, '/api/v2/apprentice_comparisons');
  }

  /**
   * Compare the apprentice with its champion over a window (default: the last 30 days, at most 180).
   *
   * @returns `{ summary, examples, pagination }`. `summary` covers the calls in the window (the newest ones only when `summary.truncated`), and
   *   `summary.comparison.verdict` is the server's sign test (`insufficient_data` below
   *   `min_decisive` decisive calls). `examples` is one page of calls, filtered by `category`;
   *   `pagination` is read from the `X-Page`/`X-Per-Page`/`X-Total-Count`/`X-Total-Pages` headers.
   *   A window with no apprentice calls is a normal `200` with `summary.calls` of `0` and no examples.
   * @throws Error if `since`/`until` is an invalid `Date`, on network failure, a non-JSON body, or a body whose
   *   `summary` is not an object or `examples` is not an array. A
   *   non-2xx response throws an {@link HttpError} whose `status` holds the HTTP status code: `401`
   *   for a missing or public key, `422` (`{ errors: { field: [messages] } }`) for an unknown
   *   `category` or `workloadId` or a bad window, `504` when the comparison timed out (shorten the
   *   window or pass `workloadId`).
   */
  public async getApprenticeComparison(params: ApprenticeComparisonParams = {}): Promise<ApprenticeComparisonResponse> {
    const url = new URL(this.apiEndpoint);
    this.setQueryParams(url, {
      workload_id: params.workloadId,
      since: this.toTimestampParam(params.since, 'since'),
      until: this.toTimestampParam(params.until, 'until'),
      category: params.category,
      answer_key: params.answerKey,
      page: params.page,
      per: params.per
    });
    const { body, headers } = await this.getJsonWithHeaders<Partial<ApprenticeComparisonBody>>(url.toString(), 'Apprentice comparison');
    // The body is typed from the wire contract, not checked by it: a reply with `examples` missing or
    // not an array would otherwise throw a bare TypeError from `items.length` in the pagination fallback.
    const { summary, examples } = body;
    if (!Array.isArray(examples)) {
      throw new Error(`Apprentice comparison response was malformed: \`examples\` was not an array: ${this.excerpt(JSON.stringify(body))}`);
    }
    if (!isSummary(summary)) {
      throw new Error(`Apprentice comparison response was malformed: \`summary\` was not an object: ${this.excerpt(JSON.stringify(body))}`);
    }
    return { ...body, summary, examples, pagination: this.paginationFromHeaders(headers, examples, params) };
  }
}
