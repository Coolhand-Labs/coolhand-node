import { ModelCatalogEntry, ModelCatalogList, ModelDetail, SearchModelsParams } from '../types.js';
import { BaseService, PublicServiceConfig, resolvePublicServiceConfig } from './BaseService.js';

export type ModelCatalogServiceConfig = PublicServiceConfig;

function joinList(value: ModelCatalogList | undefined): string | undefined {
  const items = (Array.isArray(value) ? value : value === undefined ? [] : [value]).map((item) => item.trim()).filter(Boolean);
  return items.length > 0 ? items.join(',') : undefined;
}

/**
 * Read-only access to Coolhand's public model and pricing catalog: `GET /api/v2/inference_apis`
 * and `/:slug`.
 *
 * Like {@link HelpCenterDocsService}, this works with no API key, so it can be constructed on its
 * own (`new ModelCatalogService()`) rather than through `Coolhand`. Anonymous callers are limited to
 * 1 request per minute per IP (`429` beyond that). Only a **private** API key lifts the limit; a
 * public key does not. A key — `apiKey`, else `COOLHAND_API_KEY` when `apiKey` is omitted — is sent
 * as `X-API-Key`. A key the server does not recognise is a `401` (or a `429` when the anonymous
 * per-IP limit is already used up, since the limit is checked first), not a silent fallback to
 * anonymous. The whole catalog comes back in one call, so cache the result.
 */
export class ModelCatalogService extends BaseService {
  constructor(config: ModelCatalogServiceConfig = {}) {
    super(resolvePublicServiceConfig(config), '/api/v2/inference_apis', { allowAnonymous: true });
  }

  /**
   * Search the catalog. With no params it lists every model, deprecated ones included
   * (`includeDeprecated: false` hides them). Named params become Ransack `q[...]` predicates or plain query keys (see {@link SearchModelsParams}); `predicates`
   * passes any other Ransack predicate straight through as `q[<key>]`.
   *
   * @returns The bare array the endpoint renders. There is no pagination.
   * @throws Error on network failure, a non-JSON body, or a body that is not an array. A non-2xx
   *   response throws an {@link HttpError} whose `status` holds the HTTP status code (`400` for a
   *   bad filter, `401` invalid key, `429` anonymous rate limit of 1 request per minute exceeded).
   */
  public async searchModels(params: SearchModelsParams = {}): Promise<ModelCatalogEntry[]> {
    const url = new URL(this.apiEndpoint);
    this.setQueryParams(url, Object.fromEntries(Object.entries(params.predicates ?? {}).map(([key, value]) => [`q[${key}]`, value])));
    this.setQueryParams(url, {
      'q[source_api_eq]': params.sourceApi,
      'q[provider_eq]': params.provider,
      'q[model_cont]': params.model,
      'q[model_type_eq]': params.modelType,
      'q[s]': params.sort,
      capability: joinList(params.capability),
      input_modality: joinList(params.inputModality),
      output_modality: joinList(params.outputModality),
      available_for_bakeoff: params.availableForBakeoff,
      include_deprecated: params.includeDeprecated
    });

    const body = await this.getJson<unknown>(url.toString(), 'Model catalog');
    if (!Array.isArray(body)) {
      throw new Error('Model catalog response was not a JSON array');
    }
    return body as ModelCatalogEntry[];
  }

  /**
   * Fetch one model by slug: the full record, including pricing, batch/reasoning costs,
   * `pricing_tiers`, `edge_model`, `downstep_model` and `history`.
   *
   * @throws Error if `slug` is blank/whitespace-only or a bare dot-segment (`.`/`..`), on network
   *   failure or a non-JSON body. A non-2xx response throws an {@link HttpError} whose `status`
   *   holds the HTTP status code (`404` for an unknown slug).
   */
  public async getModel(slug: string): Promise<ModelDetail> {
    const url = this.buildResourceUrl(slug, 'getModel: slug must be a non-empty string');
    return this.getJson<ModelDetail>(url.toString(), 'Model catalog');
  }
}
