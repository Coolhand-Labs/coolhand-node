import {
  LLMRequestLogFeedback,
  LLMRequestLogFeedbackPayload,
  LLMRequestLogFeedbackResponse,
  SearchFeedbackParams,
  SearchFeedbackResponse,
  LLMRequestLogFeedbackDetail
} from '../types';
import { CollectionMethod } from '../utils/collector.js';
import { BaseService, BaseServiceConfig } from './BaseService.js';

export interface FeedbackServiceConfig extends BaseServiceConfig {}

export class FeedbackService extends BaseService {
  constructor(config: FeedbackServiceConfig) {
    super(config, '/api/v2/llm_request_log_feedbacks');
  }

  private normalizeSentiment(feedback: LLMRequestLogFeedback): LLMRequestLogFeedback {
    if (feedback.sentiment !== undefined || feedback.like === undefined) { return feedback; }
    const { like, ...rest } = feedback;
    return { ...rest, sentiment: like ? 'like' : 'dislike' };
  }

  // A blank or non-string collector (an untyped caller) counts as absent, so the SDK default still applies.
  private hasCallerCollector(feedback: LLMRequestLogFeedback): boolean {
    return typeof feedback.collector === 'string' && feedback.collector.trim() !== '';
  }

  /**
   * Create a feedback record. A non-blank `collector` on `feedback` is sent unchanged (and
   * `collectionMethod` is then unused, since it only picks the suffix of the SDK-derived string);
   * otherwise the SDK-derived collector is applied.
   *
   * Never rejects: a failed request, or input an untyped (JS) caller got wrong (a non-object
   * `feedback`, a non-string `explanation`), resolves to `null`. Request failures are logged by
   * `sendRequest` regardless of `silent`; input/payload-building failures are logged unless `silent`.
   */
  public async createFeedback(feedback: LLMRequestLogFeedback, collectionMethod?: CollectionMethod): Promise<LLMRequestLogFeedbackResponse | null> {
    try {
      // Runtime guard for untyped callers: the destructuring and property reads below would throw on null.
      if (typeof feedback !== 'object' || feedback === null || Array.isArray(feedback)) {
        throw new TypeError('feedback must be an object');
      }

      const normalized = this.normalizeSentiment(feedback);
      const feedbackWithCollector = this.hasCallerCollector(normalized)
        ? normalized
        : this.addCollectorToData(normalized, collectionMethod);

      const payload: LLMRequestLogFeedbackPayload = {
        llm_request_log_feedback: feedbackWithCollector
      };

      this.logFeedbackInfo(normalized);

      const result = await this.sendRequest<LLMRequestLogFeedbackResponse>(
        payload,
        `✅ Successfully created feedback with ID: ${feedback.llm_request_log_id || 'N/A'}`
      );

      this.logSeparator();
      return result;
    } catch (error) {
      if (!this.silent) {
        try {
          console.error(`❌ Failed to create feedback:`, this.describeError(error));
        } catch {
          // describeError's String(error) throws for e.g. a null-prototype object; the never-rejects contract wins.
          console.error(`❌ Failed to create feedback`);
        }
      }
      return null;
    }
  }

  /**
   * Search feedback records. Requires the client's **private** API key — the public key used
   * by `createFeedback` will 401 here.
   *
   * @param params Raw Ransack predicates (e.g. `sentiment_eq`, `explanation_cont`) plus `s`
   *   (sort) and `page`/`per` (pagination). Wrapped as `q[<key>]` query params on the wire.
   * @returns The `:summary` view of matching feedback records plus pagination metadata.
   * @throws Error on network failure or a non-JSON body. A non-2xx response throws an error
   *   whose `status` property holds the HTTP status code.
   */
  public async searchFeedback(params: SearchFeedbackParams = {}): Promise<SearchFeedbackResponse> {
    const { page, per, ...predicates } = params;
    const url = new URL(this.apiEndpoint);
    for (const [key, value] of Object.entries(predicates)) {
      if (value !== undefined) {
        url.searchParams.set(`q[${key}]`, String(value));
      }
    }
    if (page !== undefined) {
      url.searchParams.set('page', String(page));
    }
    if (per !== undefined) {
      url.searchParams.set('per', String(per));
    }
    return this.getJson<SearchFeedbackResponse>(url.toString(), 'Feedback');
  }

  /**
   * Get a single feedback record by ID. Requires the client's **private** API key, same as
   * {@link searchFeedback}.
   *
   * @param id The feedback record ID.
   * @returns The `:with_partials` view: the full record, including `original_output`/
   *   `revised_output`/`feedback_partials`.
   * @throws Error if `id` is blank/whitespace-only or a bare dot-segment (`.`/`..`) — either would
   *   otherwise silently resolve away to the `index` route or beyond, returning
   *   `{ feedback: [...], pagination: {...} }` typed as a single record. Error on network failure
   *   or a non-JSON body. A non-2xx response throws an error whose `status` property holds the
   *   HTTP status code (e.g. 404 for an unknown ID).
   */
  public async getFeedback(id: string): Promise<LLMRequestLogFeedbackDetail> {
    const url = this.buildResourceUrl(id, 'getFeedback: id must be a non-empty string');
    return this.getJson<LLMRequestLogFeedbackDetail>(url.toString(), 'Feedback');
  }

  private logFeedbackInfo(feedback: LLMRequestLogFeedback): void {
    if (!this.silent) {
      console.log(`\n📝 CREATING FEEDBACK for LLM Request Log ID: ${feedback.llm_request_log_id}`);
      console.log(`🎭 Sentiment: ${feedback.sentiment ?? 'N/A'}`);
      // typeof-checked: an untyped caller can pass a non-string, which has no substring/length.
      const { explanation } = feedback;
      if (typeof explanation === 'string' && explanation) {
        console.log(`💭 Explanation: ${explanation.substring(0, 100)}${explanation.length > 100 ? '...' : ''}`);
      }
      if (this.dryRun) {
        console.log(`🚫 DRY RUN: API call will be skipped`);
      } else {
        console.log(`📤 Sending to: ${this.apiEndpoint}`);
      }
    }
  }
}