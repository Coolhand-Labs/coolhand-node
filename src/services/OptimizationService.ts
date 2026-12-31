import {
  ListOptimizationsParams,
  ListOptimizationsResponse,
  Optimization,
  OptimizationDetail
} from '../types';
import { BaseService, BaseServiceConfig } from './BaseService.js';

export interface OptimizationServiceConfig extends BaseServiceConfig {}

/**
 * Read access to `GET /api/v2/optimizations` and `GET /api/v2/optimizations/{id}` — Coolhand's
 * recommendations for cheaper, faster or better prompts and workflows. There are no write
 * endpoints here; linking feedback as evidence is `OptimizationFeedbackLinkService`.
 *
 * Both require the client's **private** API key; the public key is rejected with a `401`. Both
 * throw on failure, like the other read services, rather than resolving to `null`.
 */
export class OptimizationService extends BaseService {
  constructor(config: OptimizationServiceConfig) {
    super(config, '/api/v2/optimizations');
  }

  /**
   * List the client's optimizations, highest impact first unless `sortBy` says otherwise.
   *
   * @param params Named filters plus `page`/`per`. There is no `clientId` — the client is derived
   *   from the API key.
   * @returns `{ optimizations, pagination }`. The endpoint renders a bare array and always sends
   *   the `X-Page`/`X-Per-Page`/`X-Total-Count`/`X-Total-Pages` headers `pagination` is read from.
   *   Fields that do not apply to an optimization (e.g. `dismissed_at` on a proposed one) are
   *   absent from it, not `null`.
   * @throws Error on network failure or a non-JSON body. A non-2xx response throws an
   *   {@link HttpError} whose `status` holds the HTTP status code: `401` for a missing/invalid/public
   *   key, `404` when `optimizationId`/`templateId`/`workloadId` is not this client's (the same as
   *   not existing), `422` for an invalid `sortBy`, `status`, `optimizationType`, `category` or
   *   `daysBack`, and `504` when a query exceeds the statement timeout (retryable — narrow the filters).
   */
  public async listOptimizations(params: ListOptimizationsParams = {}): Promise<ListOptimizationsResponse> {
    const url = new URL(this.apiEndpoint);

    this.setQueryParams(url, {
      status: params.status,
      optimization_type: params.optimizationType,
      category: params.category,
      template_id: params.templateId,
      workload_id: params.workloadId,
      optimization_id: params.optimizationId,
      search: params.search,
      days_back: params.daysBack,
      sort_by: params.sortBy,
      page: params.page,
      per: params.per
    });

    const { body, headers } = await this.getJsonArrayWithHeaders<Optimization>(url.toString(), 'Optimization');
    return { optimizations: body, pagination: this.paginationFromHeaders(headers, body, params) };
  }

  /**
   * Get one optimization by hashid, in the list shape plus `agent_instructions` (a markdown brief)
   * while it is `proposed`.
   *
   * @param id The optimization hashid, i.e. the `id` field from {@link listOptimizations}.
   * @throws Error if `id` is blank/whitespace-only or a bare dot-segment (`.`/`..`) — either would
   *   otherwise resolve away to the list route, returning a bare array typed as one optimization.
   *   Error on network failure or a non-JSON body. A non-2xx response throws an {@link HttpError}
   *   whose `status` holds the HTTP status code: `401` for a missing/invalid/public key, and `404`
   *   for an unknown id or one belonging to another client (existence is not disclosed).
   */
  public async getOptimization(id: string): Promise<OptimizationDetail> {
    const url = this.buildResourceUrl(id, 'getOptimization: id must be a non-empty string');
    return this.getJson<OptimizationDetail>(url.toString(), 'Optimization');
  }
}
