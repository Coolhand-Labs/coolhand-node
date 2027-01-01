import { CoolhandOptions, CoolhandCallData, CoolhandLogResponse, CoolhandStats, LLMRequestLogFeedback, LLMRequestLogFeedbackResponse, CoolhandMatchedPattern, SearchFeedbackParams, SearchFeedbackResponse, LLMRequestLogFeedbackDetail, GetLogContentOptions, GetLogContentSliceOptions, GetLogContentSearchOptions, LlmRequestLogContent, LlmRequestLogContentFull, LlmRequestLogContentSearchResult, SearchLogsParams, SearchLogsResponse, FailureSummaryParams, FailureSummaryResponse, SearchTemplatesParams, SearchTemplatesResponse, GetTemplateOptions, LlmRequestTemplateDetail, ListStepTemplatesParams, ListStepTemplatesResponse, GetStepTemplateOptions, StepTemplate, SearchWorkloadsParams, SearchWorkloadsResponse, WorkloadSummary, RealizedSavings, CoolhandClientFilePayload, CoolhandClientFileResponse, ClientFileStatus, DownloadedClientFile, ListClientFilesParams, ListClientFilesResponse, SearchReferencedFilesParams, SearchReferencedFilesResponse, ListReferencedFileSessionsParams, ListReferencedFileSessionsResponse, LinkFeedbackOptions, OptimizationFeedbackLink, BulkLinkFeedbackResult, UpsertWorkloadParams, UpsertWorkloadResponse, UpsertTemplateParams, UpsertTemplateResponse, SearchHelpArticlesParams, SearchHelpArticlesResponse, HelpArticle, HelpCategory, ListExperimentsParams, ListExperimentsResponse, ExperimentDetail, ExperimentStatusInfo, RegisterExperimentParams, UpdateExperimentParams, ListOptimizationsParams, ListOptimizationsResponse, OptimizationDetail, ApprenticeComparisonParams, ApprenticeComparisonResponse, SearchModelsParams, ModelCatalogEntry, ModelDetail } from './types.js';
import { PatternMatchingService } from './services/PatternMatchingService.js';
import { RequestMonitoringService } from './services/RequestMonitoringService.js';
import { LoggingService } from './services/LoggingService.js';
import { FeedbackService } from './services/FeedbackService.js';
import { TemplateService } from './services/TemplateService.js';
import { StepTemplateService } from './services/StepTemplateService.js';
import { WorkloadService } from './services/WorkloadService.js';
import { SavingsService } from './services/SavingsService.js';
import { ClientFileService } from './services/ClientFileService.js';
import { OptimizationService } from './services/OptimizationService.js';
import { OptimizationFeedbackLinkService } from './services/OptimizationFeedbackLinkService.js';
import { LlmReferenceService } from './services/LlmReferenceService.js';
import { HelpCenterDocsService } from './services/HelpCenterDocsService.js';
import { ModelCatalogService } from './services/ModelCatalogService.js';
import { ExperimentService } from './services/ExperimentService.js';
import { ExperimentEventService } from './services/ExperimentEventService.js';
import { ApprenticeComparisonService } from './services/ApprenticeComparisonService.js';
import { DEFAULT_EXCLUDE_API_PATTERNS } from './default-exclude-api-patterns.js';
import { warnOnGlobLikePatterns } from './utils/exclude-patterns.js';
import { formatErrorMessage } from './utils/format-error.js';

export class Coolhand {
  private patternMatchingService: PatternMatchingService;
  private requestMonitoringService: RequestMonitoringService;
  private loggingService: LoggingService;
  private feedbackService: FeedbackService;
  private templateService: TemplateService;
  private stepTemplateService: StepTemplateService;
  private workloadService: WorkloadService;
  private savingsService: SavingsService;
  private clientFileService: ClientFileService;
  private llmReferenceService: LlmReferenceService;
  private helpCenterDocsService: HelpCenterDocsService;
  private optimizationService: OptimizationService;
  private modelCatalogService: ModelCatalogService;
  private optimizationFeedbackLinkService: OptimizationFeedbackLinkService;
  private experimentService: ExperimentService;
  private experimentEventService: ExperimentEventService;
  private apprenticeComparisonService: ApprenticeComparisonService;
  private silent: boolean;

  constructor(options: CoolhandOptions) {
    // Configuration options
    this.silent = options.silent !== false;
    const apiKey = options.apiKey;

    if (!apiKey) {
      console.error('❌ API key is required for logging. Pass it in options.apiKey');
      throw new Error('API key is required');
    }

    // TODO: remove after v1.x.x — backward-compat shim for deprecated `environment` option
    if (options.environment !== undefined) {
      console.warn(
        '[coolhand-node] DEPRECATION WARNING: The `environment` option was removed in v0.4.0. ' +
        "Use `baseUrl: 'http://localhost:3000'` instead of `environment: 'local'`. " +
        'Remove `environment: \'production\'` — the default endpoint is unchanged.'
      );
      if (options.environment === 'local' && options.baseUrl === undefined) {
        options = { ...options, baseUrl: 'http://localhost:3000' };
      }
    }

    // Initialize services
    this.patternMatchingService = new PatternMatchingService({ customPatternsFile: options.patternsFile, silent: this.silent });

    const serviceConfig = {
      apiKey,
      silent: this.silent,
      debug: options.debug,
      dryRun: options.dryRun,
      baseUrl: options.baseUrl,
      requestTimeoutMs: options.requestTimeoutMs
    };

    this.loggingService = new LoggingService(serviceConfig);
    this.feedbackService = new FeedbackService(serviceConfig);
    this.templateService = new TemplateService(serviceConfig);
    this.stepTemplateService = new StepTemplateService(serviceConfig);
    this.workloadService = new WorkloadService(serviceConfig);
    this.savingsService = new SavingsService(serviceConfig);
    this.clientFileService = new ClientFileService(serviceConfig);
    this.llmReferenceService = new LlmReferenceService(serviceConfig);
    this.helpCenterDocsService = new HelpCenterDocsService(serviceConfig);
    this.optimizationService = new OptimizationService(serviceConfig);
    this.modelCatalogService = new ModelCatalogService(serviceConfig);
    this.optimizationFeedbackLinkService = new OptimizationFeedbackLinkService(serviceConfig);
    this.experimentService = new ExperimentService(serviceConfig);
    this.experimentEventService = new ExperimentEventService(serviceConfig);
    this.apprenticeComparisonService = new ApprenticeComparisonService(serviceConfig);
    this.requestMonitoringService = new RequestMonitoringService(this.patternMatchingService, this.silent);
    warnOnGlobLikePatterns(options.excludeApiPatterns);
    this.requestMonitoringService.excludeApiPatterns = [...(options.excludeApiPatterns ?? DEFAULT_EXCLUDE_API_PATTERNS)];
    this.requestMonitoringService.setSelfApiEndpoint(this.loggingService.getApiEndpoint());

    // Set up the callback for when requests are completed
    this.requestMonitoringService.onRequestComplete = (callData: CoolhandCallData, matchedPattern?: CoolhandMatchedPattern) => {
      this.loggingService.logRequestToAPI(callData, matchedPattern, 'manual').catch((error: unknown) => {
        if (!this.silent) {
          console.error('❌ Failed to log request to API:', formatErrorMessage(error));
        }
      });
    };

    if (options.debug && !options.dryRun) {
      console.warn(
        '[coolhand-node] DEPRECATION WARNING: `debug: true` no longer suppresses API calls. ' +
        'Use `dryRun: true` to prevent data submission. ' +
        '`debug` now only enables verbose logging.'
      );
    }

    if (!this.silent) {
      console.log('🔍 Setting up Coolhand...');
      if (options.dryRun) {
        console.log('🚫 DRY RUN MODE: API calls will be skipped — no data will be submitted');
      }
      if (options.debug) {
        console.log('🔬 DEBUG MODE: Verbose logging enabled');
      }
      console.log(`🎯 API Endpoint: ${this.loggingService.getApiEndpoint()}`);
    }

    this.requestMonitoringService.setupMonitoring();

    if (!this.silent) {
      console.log('✅ Coolhand ready - will log to API');
    }
  }

  // Public API methods

  /**
   * Finish loading a custom `patternsFile`. Only needed in native ESM on Node < 20.16 / < 22.3,
   * where the constructor cannot read the file synchronously and starts on the built-in patterns
   * (it logs a warning saying so). Everywhere else the file is already loaded and this resolves
   * immediately. Never rejects — a missing or invalid file keeps the built-in patterns.
   */
  public loadPatterns(): Promise<void> {
    return this.patternMatchingService.loadPatterns();
  }

  /**
   * Manually submit a single captured LLM request/response to Coolhand.
   *
   * Use this for logs that did not flow through automatic monitoring — for example the
   * coolhand-cli `capture-sessions` tool submitting locally-saved Claude Code / Codex
   * session turns.
   *
   * @param rawRequest The captured request/response payload. Credentials in it are redacted
   *   before anything is sent or logged, exactly as for automatically captured calls: sensitive
   *   headers (`Authorization`, `x-api-key`, ...), URL query-string secrets and userinfo, and
   *   credentials in the request/response bodies. Your object is not modified.
   * @param options Optional settings. `collector` identifies the submission source and
   *   overrides the default SDK collector string. `metadata` is a free-form object; the one
   *   convention the backend uses is `project_path` (e.g. `{ project_path: '/Users/me/my-project' }`
   *   — see the Understanding an LLM Request Log guide's Metadata section).
   * @returns Promise resolving to the created log response, or null if submission failed
   *   or if the request was sent via the HTTPS fallback (Node.js < 18, where the response
   *   body is not parsed).
   */
  public async logRequest(
    rawRequest: CoolhandCallData,
    options?: { collector?: string; metadata?: Record<string, unknown> }
  ): Promise<CoolhandLogResponse | null> {
    let sanitized: CoolhandCallData;
    try {
      sanitized = this.sanitizeCallData(rawRequest);
    } catch (error) {
      // Fail closed: never send (or log) data that could not be redacted.
      if (!this.silent) {
        console.error('❌ Failed to log request to API: could not redact the submitted data:', error instanceof Error ? error.message : String(error));
      }
      return null;
    }
    return this.loggingService.logRequestToAPI(sanitized, undefined, 'manual', options?.collector, options?.metadata);
  }

  /**
   * Applies the same redaction the automatic interceptors use to manually submitted call data:
   * credential headers, URL query-string secrets and userinfo, and credentials in request/response
   * bodies. Returns a copy — the caller's object is never mutated — and leaves every other field as is.
   */
  private sanitizeCallData(callData: CoolhandCallData): CoolhandCallData {
    const patterns = this.patternMatchingService;
    const sanitized: CoolhandCallData = { ...callData };
    // As the interceptors do, also apply the matched provider pattern's own header redactions (which
    // a custom `patternsFile` can extend beyond the default credential-header rules).
    // An untyped caller may pass a `URL` object, which serializes to its full href (query secrets and all).
    const url = callData.url === undefined || callData.url === null ? undefined : String(callData.url);
    const pattern = url === undefined ? undefined : patterns.matchesAPIPatternFromURL(url)?.pattern;
    if (url !== undefined) {
      sanitized.url = patterns.sanitizeURL(url);
    }
    // A header value that is not an object (e.g. a raw header string from an untyped caller) can't be
    // redacted by name, so it is dropped rather than sent as is.
    if (callData.headers !== undefined && callData.headers !== null) {
      sanitized.headers = typeof callData.headers === 'object'
        ? patterns.sanitizeHeaders(Coolhand.plainHeaders(callData.headers), pattern)
        : {};
    }
    if (callData.response_headers !== undefined && callData.response_headers !== null) {
      sanitized.response_headers = typeof callData.response_headers === 'object'
        ? patterns.sanitizeHeaders(Coolhand.plainHeaders(callData.response_headers), pattern)
        : null;
    }
    if (callData.request_body !== undefined) {
      sanitized.request_body = this.sanitizeBodyValue(callData.request_body);
    }
    if (callData.response_body !== undefined) {
      sanitized.response_body = this.sanitizeBodyValue(callData.response_body);
    }
    return sanitized;
  }

  // A bare number or boolean carries no named credential field, so it is sent as given rather than
  // being turned into a string by the JSON round trip.
  private sanitizeBodyValue(body: unknown): unknown {
    if (typeof body === 'number' || typeof body === 'boolean') { return body; }
    return this.patternMatchingService.sanitizeBody(Coolhand.toPlainJson(body));
  }

  // A fetch `Headers` (or `Map`) holds its entries internally, where `Object.entries` can't see them.
  private static plainHeaders(headers: object): object {
    // Duck-typed so a `Headers` from another realm or library (undici, node-fetch) is unpacked too.
    const entries = (headers as { entries?: unknown }).entries;
    return !Array.isArray(headers) && typeof entries === 'function'
      ? Object.fromEntries(entries.call(headers) as Iterable<[string, unknown]>)
      : headers;
  }

  /**
   * Reduces an object body to the plain JSON value that would be sent on the wire (honouring
   * `toJSON`, so a `Date` stays an ISO string rather than becoming `{}`). Throws on a circular
   * reference or a `BigInt` — as the send itself would — so the caller fails closed, and a shared or
   * circular object graph can't make the depth-limited redaction walk expand exponentially.
   */
  private static toPlainJson(body: unknown): Record<string, unknown> | string | null {
    if (body === null || typeof body === 'string') { return body; }
    if (typeof body !== 'object') { return JSON.stringify(body) ?? null; }
    const json = JSON.stringify(body);
    return json === undefined ? null : JSON.parse(json);
  }

  /**
   * Create feedback for an LLM request log
   * @param feedback The feedback data
   * @returns Promise resolving to the created feedback response or null if failed. Never
   *   rejects, including for malformed input from untyped (JS) callers, such as a non-object
   *   `feedback`.
   */
  public async createFeedback(feedback: LLMRequestLogFeedback): Promise<LLMRequestLogFeedbackResponse | null> {
    return this.feedbackService.createFeedback(feedback, 'manual');
  }

  /**
   * Upload a file (slide deck, report, or document) to Coolhand.
   *
   * Requires the **private** API key — construct this `Coolhand` instance with `apiKey` set to
   * your private key, not the public key used for `createFeedback`/`logRequest`, which 401s here.
   *
   * Uploads always land with `status: draft` — `status` is not settable via this method.
   * Requires Node.js 18+ (uses global `fetch`/`FormData`; there is no fallback for pre-18 Node).
   *
   * @param payload The file to upload plus optional `file_type`, `description`, and `metadata`.
   * @returns Promise resolving to the created client file response, or null if the upload failed.
   */
  public async uploadClientFile(payload: CoolhandClientFilePayload): Promise<CoolhandClientFileResponse | null> {
    return this.clientFileService.createClientFile(payload);
  }

  /**
   * List the client's files of every status, newest first, optionally filtered by `status` and
   * `fileType`.
   *
   * Requires a **per-user API key** (`ch_priv_...`) belonging to a client admin — construct this
   * `Coolhand` instance with that key as `apiKey`. The client-level private key, the public key
   * and OAuth tokens are refused, as are non-admin members' keys. See `docs/client-file-upload.md`.
   *
   * @returns `{ files, pagination }`; `pagination` is read from the response headers.
   * @throws Error on network failure or a non-JSON body. A non-2xx response throws an
   *   {@link HttpError} whose `status` holds the HTTP status code (`422` unknown filter, `403`
   *   not a client admin's key, `401` missing/invalid key).
   */
  public async listClientFiles(params?: ListClientFilesParams): Promise<ListClientFilesResponse> {
    return this.clientFileService.listClientFiles(params);
  }

  /**
   * Download a client file's raw bytes, whatever its status.
   *
   * Requires a client admin's **per-user API key**, same as {@link listClientFiles}.
   *
   * @param id The file's hashid (the `id` from {@link listClientFiles}).
   * @returns `{ content, contentType, filename }` — `content` is a `Buffer`, never JSON-decoded.
   * @throws Error if `id` is blank or a bare dot-segment, or on network failure. A non-2xx
   *   response throws an {@link HttpError} whose `status` holds the HTTP status code (e.g. `404`
   *   for an unknown id).
   */
  public async downloadClientFile(id: string): Promise<DownloadedClientFile> {
    return this.clientFileService.downloadClientFile(id);
  }

  /**
   * Change a client file's status to `draft`, `published` or `archived`. Any status may be set
   * from any other; re-setting the current status succeeds as a no-op.
   *
   * Requires a client admin's **per-user API key**, same as {@link listClientFiles}.
   *
   * @returns The updated file, or `null` in `dryRun` mode, where no request is sent.
   * @throws Error if `id` is blank or a bare dot-segment, on network failure or a non-JSON body. A
   *   non-2xx response throws an {@link HttpError} whose `status` holds the HTTP status code
   *   (`422` unknown status, `404` unknown id, `403`/`401` as for {@link listClientFiles}).
   */
  public async updateClientFileStatus(id: string, status: ClientFileStatus): Promise<CoolhandClientFileResponse | null> {
    return this.clientFileService.updateClientFileStatus(id, status);
  }

  /**
   * Search feedback records using raw Ransack predicates (`q[...]` keys) plus `page`/`per`.
   *
   * Requires the **private** API key — construct this `Coolhand` instance with `apiKey` set to
   * your private key, not the public key used for `createFeedback`/`logRequest`, which 401s here.
   *
   * @param params Ransack predicates (e.g. `sentiment_eq`, `explanation_cont`), `s` (sort), and
   *   `page`/`per` (pagination).
   * @returns The matching feedback records (`:summary` view) plus pagination metadata.
   * @throws Error on network failure or a non-JSON body. A non-2xx response throws an error
   *   whose `status` property holds the HTTP status code.
   */
  public async searchFeedback(params?: SearchFeedbackParams): Promise<SearchFeedbackResponse> {
    return this.feedbackService.searchFeedback(params);
  }

  /**
   * Get a single feedback record by ID, including `original_output`/`revised_output`/
   * `feedback_partials`.
   *
   * Requires the **private** API key, same as {@link searchFeedback}.
   *
   * @param id The feedback record ID.
   * @returns The full feedback record (`:with_partials` view).
   * @throws Error if `id` is blank/whitespace-only or a bare dot-segment (`.`/`..`). Error on
   *   network failure or a non-JSON body. A non-2xx response throws an error whose `status`
   *   property holds the HTTP status code (e.g. 404 for an unknown ID).
   */
  public async getFeedback(id: string): Promise<LLMRequestLogFeedbackDetail> {
    return this.feedbackService.getFeedback(id);
  }

  /**
   * Fetch full input/output content for a single log by ID.
   *
   * Requires the **private** API key — construct this `Coolhand` instance with `apiKey` set to
   * your private key, not the public key used for `createFeedback`/`logRequest`, which 401s here.
   *
   * @param logId The log's hashid.
   * @param opts `section`/`maxChars` for large logs, or `searchQuery` for snippet search
   *   (mutually exclusive with `section`/`maxChars` — enforced by the overloads below), plus
   *   `includeThinking` and `includeTurnMetrics` (adds `turn_metrics`, the per-turn breakdown of a
   *   captured agent session; `null` for any other log).
   * @throws Error if `logId` is blank/whitespace-only or a bare dot-segment (`.`/`..`), or if
   *   `searchQuery` is blank/whitespace-only. Error on network failure or a non-JSON body. A
   *   non-2xx response throws an error whose `status` property holds the HTTP status code (e.g.
   *   404 for an unknown ID).
   */
  public async getLogContent(logId: string, opts?: GetLogContentSliceOptions): Promise<LlmRequestLogContentFull>;
  public async getLogContent(logId: string, opts: GetLogContentSearchOptions): Promise<LlmRequestLogContentSearchResult>;
  public async getLogContent(logId: string, opts: GetLogContentOptions): Promise<LlmRequestLogContent>;
  public async getLogContent(logId: string, opts?: GetLogContentOptions): Promise<LlmRequestLogContent> {
    return this.loggingService.getLogContent(logId, opts ?? {});
  }

  /**
   * Search logs by named filters (`templateId`, `workloadId`, `model`, etc.) — not raw Ransack
   * predicates, unlike {@link searchFeedback}.
   *
   * Requires the **private** API key, same as {@link getLogContent}.
   *
   * @returns `{ logs, pagination }` — the matching logs for the requested page, plus pagination
   *   totals. See `LoggingService#searchLogs`/`docs/log-search.md` for how `pagination` is sourced.
   * @throws Error on network failure or a non-JSON body. A non-2xx response throws an error
   *   whose `status` property holds the HTTP status code.
   */
  public async searchLogs(params?: SearchLogsParams): Promise<SearchLogsResponse> {
    return this.loggingService.searchLogs(params);
  }

  /**
   * Summarize this client's recent failed requests by error pattern and by template, with each
   * pattern's `category` saying whose problem it is. Pass a pattern's `error_pattern` as
   * {@link searchLogs}' `errorContains` to list its logs.
   *
   * Requires the **private** API key, same as {@link searchLogs}.
   *
   * @returns The summary object (not paginated). See `docs/log-search.md`.
   * @throws Error on network failure or a non-JSON body. A non-2xx response throws an error
   *   whose `status` property holds the HTTP status code — `422` for a non-positive `daysBack`,
   *   `504` when the summary took too long (retry with a smaller `daysBack`).
   */
  public async failureSummary(params?: FailureSummaryParams): Promise<FailureSummaryResponse> {
    return this.loggingService.failureSummary(params);
  }

  /**
   * List LLM request templates, optionally filtered by `search`, `workloadId`, `status`,
   * `includeDeprecated` and `includeSystem`, with a `metrics` object per row via `includeMetrics`
   * (window: `daysBack`, or explicit `since`/`until`).
   *
   * Search is a parameter on the list endpoint, not a route of its own, so there is one method
   * rather than a separate list/search pair. Requires the **private** API key, same as
   * {@link searchLogs}.
   *
   * The `Unmatched`/`Ignored API Calls` system buckets are hidden unless `includeSystem: true`, so
   * a client with no templates of its own gets an empty array rather than those two rows.
   *
   * @returns `{ templates, pagination }` — newest first. `pagination` always comes from the
   *   endpoint's response headers. See `TemplateService#searchTemplates`/`docs/template-search.md`.
   * @throws Error on network failure or a non-JSON body. A non-2xx response throws an error whose
   *   `status` property holds the HTTP status code — including `504` when the `log_count`
   *   aggregate exceeds the backend's statement timeout, which is retryable rather than a bug.
   */
  public async searchTemplates(params?: SearchTemplatesParams): Promise<SearchTemplatesResponse> {
    return this.templateService.searchTemplates(params);
  }

  /**
   * Get a single template by hashid, including `user_prompt_pattern`/`system_prompt_pattern` —
   * the full regexes {@link searchTemplates} omits.
   *
   * Requires the **private** API key, same as {@link searchTemplates}. Deprecated and system
   * templates are reachable here by id with no opt-in flag.
   *
   * Includes `metrics` by default (`includeMetrics: false` omits it), over a rolling `daysBack` window or an
   * explicit `since`/`until` one.
   *
   * @param id The template hashid, i.e. the `id` field from {@link searchTemplates}.
   * @param opts `includeMetrics` (default true) and the metrics window: `daysBack`, or `since`/`until` (explicit wins).
   * @throws Error if `id` is blank/whitespace-only or a bare dot-segment (`.`/`..`). Error on
   *   network failure or a non-JSON body. A non-2xx response throws an error whose `status`
   *   property holds the HTTP status code (`404` for an unknown id or one belonging to another
   *   client; `422` for a malformed/inverted metrics window; `504` on the `log_count` timeout).
   */
  public async getTemplate(id: string, opts?: GetTemplateOptions): Promise<LlmRequestTemplateDetail> {
    return this.templateService.getTemplate(id, opts);
  }

  /**
   * List step templates — the skills and other recurring steps Coolhand detects in captured agent
   * sessions — optionally filtered by `search` and `stepType`, with a `metrics` object per row via
   * `includeMetrics` (which caps `per` at 25 server-side). Requires the **private** API key, same
   * as {@link searchTemplates}.
   *
   * @returns `{ stepTemplates, pagination }` — newest first. `pagination` always comes from the
   *   endpoint's response headers. See `StepTemplateService#listStepTemplates`/`docs/step-templates.md`.
   * @throws Error on network failure or a non-JSON body. A non-2xx response throws an error whose
   *   `status` property holds the HTTP status code — `422` for an unknown `stepType`, `504` on a
   *   statement timeout (retryable).
   */
  public async listStepTemplates(params?: ListStepTemplatesParams): Promise<ListStepTemplatesResponse> {
    return this.stepTemplateService.listStepTemplates(params);
  }

  /**
   * Get one step template by its integer `id` (from {@link listStepTemplates}). Includes `metrics`
   * by default; `includeMetrics: false` skips them. Requires the **private** API key.
   *
   * @throws Error if `id` is not a positive integer. Error on network failure or a non-JSON body. A
   *   non-2xx response throws an error whose `status` property holds the HTTP status code (`404`
   *   for an unknown id, a draft or failed step template, or one belonging to another client).
   */
  public async getStepTemplate(id: number, opts?: GetStepTemplateOptions): Promise<StepTemplate> {
    return this.stepTemplateService.getStepTemplate(id, opts);
  }

  /**
   * List workloads — the groups of templates that make up one task or agent — optionally with a
   * cost/performance `metrics` rollup per workload (`includeMetrics`), computed by the same SQL as
   * the dashboard. Requires the **private** API key, same as {@link searchTemplates}.
   *
   * Each `id` is the workload hashid, the stable key and what `workloadId` on {@link searchTemplates}
   * and {@link searchLogs} expects. Archived and system workloads are hidden unless
   * `includeArchived`/`includeSystem` is set.
   *
   * @returns `{ workloads, pagination }`, ordered by name. See `WorkloadService#searchWorkloads`/
   *   `docs/workload-search.md`.
   * @throws Error on network failure or a non-JSON body. A non-2xx response throws an error whose
   *   `status` property holds the HTTP status code — including `422` for a bad metrics window and
   *   `504` when an aggregate exceeds the statement timeout.
   */
  public async searchWorkloads(params?: SearchWorkloadsParams): Promise<SearchWorkloadsResponse> {
    return this.workloadService.searchWorkloads(params);
  }

  /**
   * Get one workload by its hashid (the `id` from {@link searchWorkloads}) or its slug, which changes
   * on rename, so store the hashid. Archived and system
   * workloads are returned too. Requires the **private** API key. The result has no `metrics` or
   * `templates`; use {@link searchWorkloads} for those.
   *
   * @throws Error if `id` is blank or a bare dot-segment. Error on network failure or a non-JSON
   *   body. A non-2xx response throws an error whose `status` property holds the HTTP status code
   *   (`404` for an unknown id or one belonging to another client; `504` on a statement timeout).
   *   See `WorkloadService#getWorkload`/`docs/workload-search.md`.
   */
  public async getWorkload(id: string): Promise<WorkloadSummary> {
    return this.workloadService.getWorkload(id);
  }

  /**
   * Get the savings this client has realized by switching templates or models: what the requests
   * served by the current templates cost, versus what the same requests would have cost on the
   * deprecated versions they replaced (deprecations in the last three months). It is the figure the
   * dashboard shows. Takes no parameters: the client is derived from the **private** API key.
   *
   * `workloads[].id` is the workload hashid, so rows join to {@link searchWorkloads} on `id`. The
   * savings are NOT windowed by `daysBack`, unlike a workload's `metrics`, so a workload's `savings`
   * can exceed its windowed cost.
   *
   * @returns `{ total, cost_at_previous_versions, percent, workloads }`; zeros and an empty
   *   `workloads` for a client with nothing to compare. See `SavingsService#getRealizedSavings`/
   *   `docs/savings.md`.
   * @throws Error on network failure or a non-JSON body. A non-2xx response throws an error whose
   *   `status` property holds the HTTP status code: `401` for a missing/invalid/public key, and
   *   `503` when the comparison could not be computed — retryable, and not the same as zero savings.
   */
  public async getRealizedSavings(): Promise<RealizedSavings> {
    return this.savingsService.getRealizedSavings();
  }

  /**
   * Create or update a workload by its stable `key` (private API key). Only the fields you pass
   * are sent; the key is immutable and a new `name` renames. Pair with `withContext` to declare
   * calls against it. Resolves to `null` on a dry run.
   *
   * @returns `{ workload, created }` (`created` is true for 201, false for 200).
   * @throws Error on a blank key / empty or dot path segment (before any request) or a network
   *   failure. A non-2xx response throws an error whose `status` holds the HTTP status code (`422`
   *   for a taken name). See `WorkloadService#upsert`/`docs/declared-workloads.md`.
   */
  public async upsertWorkload(params: UpsertWorkloadParams): Promise<UpsertWorkloadResponse | null> {
    return this.workloadService.upsert(params);
  }

  /**
   * Create or update a template by its stable `key` (private API key). `workload` is `{ id }` or
   * `{ key }`, required when creating. Resolves to `null` on a dry run.
   *
   * @returns `{ template, created }` (`created` is true for 201, false for 200).
   * @throws Error as {@link upsertWorkload}; `422` also covers a missing workload when creating, a
   *   different workload for an existing template, and a key held by a deprecated template. See
   *   `TemplateService#upsert`/`docs/declared-workloads.md`.
   */
  public async upsertTemplate(params: UpsertTemplateParams): Promise<UpsertTemplateResponse | null> {
    return this.templateService.upsert(params);
  }

  /**
   * List the client's referenced files, aggregated to one row per distinct `file_path`, ranked by
   * `reference_count` descending. Bounded to the last 90 days server-side — a file referenced only
   * outside that window will not appear.
   *
   * Requires the **private** API key, same as {@link searchTemplates}.
   *
   * @param params Ransack-backed filters (`filePathContains`, `createdAtGteq`, `createdAtLteq`)
   *   plus `page`/`per`. There is no `clientId` — the client is derived from the API key.
   * @returns `{ files, pagination }` — `pagination` always comes from the endpoint's response
   *   headers. See `LlmReferenceService#searchReferencedFiles`/`docs/llm-reference-search.md`.
   * @throws Error on network failure or a non-JSON body. A non-2xx response throws an error whose
   *   `status` property holds the HTTP status code — including `504` when the aggregate exceeds
   *   the backend's statement timeout, which is retryable rather than a bug.
   */
  public async searchReferencedFiles(params?: SearchReferencedFilesParams): Promise<SearchReferencedFilesResponse> {
    return this.llmReferenceService.searchReferencedFiles(params);
  }

  /**
   * The per-file drill-down {@link searchReferencedFiles} intentionally omits: raw, un-aggregated
   * rows for one exact `file_path`, newest first, bounded to the same 90-day window. There is no
   * `GET /api/v2/llm_references/:file_path` show route — file paths aren't URL-safe path segments —
   * so this hits the `sessions` collection route with a `file_path` query param instead.
   *
   * Requires the **private** API key, same as {@link searchReferencedFiles}.
   *
   * @param params `filePath` (required, exact match — not a substring search) plus `page`/`per`.
   * @returns `{ sessions, pagination }`. `llm_request_log_id` on each row is a hashid — pass it to
   *   {@link getLogContent} to inspect that session. An unmatched `filePath` returns an empty page,
   *   not a 404.
   * @throws Error on network failure or a non-JSON body. A non-2xx response throws an error whose
   *   `status` property holds the HTTP status code (`422` when `filePath` is missing/blank; `504`
   *   when the pagination count for this `filePath` exceeds the backend's statement timeout — a
   *   `filePath` referenced by very many sessions makes that count expensive too, retryable the
   *   same as {@link searchReferencedFiles}'s `504`).
   */
  public async listReferencedFileSessions(
    params: ListReferencedFileSessionsParams
  ): Promise<ListReferencedFileSessionsResponse> {
    return this.llmReferenceService.listReferencedFileSessions(params);
  }

  /**
   * List the client's optimizations — Coolhand's recommendations for cheaper, faster or better
   * prompts and workflows — highest impact first by default. Read-only. Requires the **private**
   * API key, same as {@link searchTemplates}.
   *
   * Fields that do not apply to an optimization (e.g. `completed_at` on a proposed one, or
   * `dismissed_at` on a completed one) are absent from it, not `null`.
   *
   * @returns `{ optimizations, pagination }`. `pagination` always comes from the endpoint's
   *   response headers. See `OptimizationService#listOptimizations`/`docs/optimizations.md`.
   * @throws Error on network failure or a non-JSON body. A non-2xx response throws an error whose
   *   `status` property holds the HTTP status code (`404` for an id filter that is not this
   *   client's, `422` for an invalid filter value, `504` on a statement timeout — retryable).
   */
  public async listOptimizations(params?: ListOptimizationsParams): Promise<ListOptimizationsResponse> {
    return this.optimizationService.listOptimizations(params);
  }

  /**
   * Get one optimization by hashid (the `id` from {@link listOptimizations}). Same shape as a list
   * item, plus `agent_instructions` while it is `proposed`. Requires the **private** API key.
   *
   * @throws Error if `id` is blank/whitespace-only or a bare dot-segment (`.`/`..`). Error on
   *   network failure or a non-JSON body. A non-2xx response throws an error whose `status`
   *   property holds the HTTP status code (`404` for an unknown id or another client's).
   *   See `OptimizationService#getOptimization`/`docs/optimizations.md`.
   */
  public async getOptimization(id: string): Promise<OptimizationDetail> {
    return this.optimizationService.getOptimization(id);
  }

  /**
   * Link one feedback to an optimization as evidence. Requires the **private** API key.
   * Resolves to `null` in `dryRun` mode (no request is sent).
   * See `OptimizationFeedbackLinkService#linkFeedback`.
   */
  public async linkFeedback(
    optimizationId: string,
    feedbackId: string,
    options?: LinkFeedbackOptions
  ): Promise<OptimizationFeedbackLink | null> {
    return this.optimizationFeedbackLinkService.linkFeedback(optimizationId, feedbackId, options);
  }

  /**
   * Link many feedbacks to an optimization, batching 100 ids per request and merging the counts.
   * Requires the **private** API key. Resolves to `null` in `dryRun` mode (no request is sent).
   * See `OptimizationFeedbackLinkService#bulkLinkFeedback`.
   */
  public async bulkLinkFeedback(
    optimizationId: string,
    feedbackIds: string[],
    options?: LinkFeedbackOptions
  ): Promise<BulkLinkFeedbackResult | null> {
    return this.optimizationFeedbackLinkService.bulkLinkFeedback(optimizationId, feedbackIds, options);
  }

  /**
   * Remove a feedback link (by the link's hashid, not the feedback's). Requires the **private**
   * API key. See `OptimizationFeedbackLinkService#unlinkFeedback`.
   */
  public async unlinkFeedback(optimizationId: string, linkId: string): Promise<void> {
    return this.optimizationFeedbackLinkService.unlinkFeedback(optimizationId, linkId);
  }

  /**
   * Search the Coolhand help center (the `public_content` endpoints) by relevance, optionally
   * within one section, or list every published article. Read-only. Any key works here, and this
   * instance's key is sent. To read the help center with no key at all, use `HelpCenterDocsService`
   * directly. See `HelpCenterDocsService#searchHelpArticles`/`docs/help-center.md`.
   *
   * @returns `{ articles, pagination }`. `pagination` comes from the response headers.
   * @throws Error on network failure or a non-JSON body. A non-2xx response throws an
   *   {@link HttpError} whose `status` holds the HTTP status code (`401` invalid key, `429`
   *   rate limited).
   */
  public async searchHelpArticles(params?: SearchHelpArticlesParams): Promise<SearchHelpArticlesResponse> {
    return this.helpCenterDocsService.searchHelpArticles(params);
  }

  /**
   * Fetch one help center article by slug, with its full markdown `body` and `toc`.
   *
   * @throws Error if `slug` is blank or a bare dot-segment, or on network failure. A non-2xx
   *   response throws an {@link HttpError} whose `status` holds the HTTP status code (`404` for
   *   an unknown or unpublished slug). See `HelpCenterDocsService#getHelpArticle`.
   */
  public async getHelpArticle(slug: string): Promise<HelpArticle> {
    return this.helpCenterDocsService.getHelpArticle(slug);
  }

  /**
   * List the help center sections, with each one's URL prefix and tag vocabulary. A section's
   * `slug` is the `category` filter on {@link searchHelpArticles}.
   * See `HelpCenterDocsService#listHelpCategories`.
   */
  public async listHelpCategories(): Promise<HelpCategory[]> {
    return this.helpCenterDocsService.listHelpCategories();
  }

  /**
   * Search the public model and pricing catalog (`GET /api/v2/inference_apis`). Read-only. This instance's
   * key is sent, and lifts the 1-request-per-minute anonymous limit only if it is the private key.
   * To read it with no key at all, use `ModelCatalogService` directly. See `ModelCatalogService#searchModels`/`docs/model-catalog.md`.
   *
   * @returns The bare array the endpoint renders (no pagination).
   * @throws Error on network failure, a non-JSON body or a body that is not an array. A non-2xx
   *   response throws an {@link HttpError} whose `status` holds the HTTP status code (`400` bad
   *   filter, `401` invalid key, `429` rate limited).
   */
  public async searchModels(params?: SearchModelsParams): Promise<ModelCatalogEntry[]> {
    return this.modelCatalogService.searchModels(params);
  }

  /**
   * Fetch one catalog model by slug, with its full pricing record. See `ModelCatalogService#getModel`.
   *
   * @throws Error if `slug` is blank or a bare dot-segment, or on network failure. A non-2xx
   *   response throws an {@link HttpError} whose `status` holds the HTTP status code (`404` for an
   *   unknown slug).
   */
  public async getModel(slug: string): Promise<ModelDetail> {
    return this.modelCatalogService.getModel(slug);
  }

  /**
   * List the client's experiments (A/B tests), newest first, optionally filtered by `status`,
   * `origin`, `kind` or `workloadId`. Requires the **private** API key.
   *
   * @returns `{ experiments, pagination }`. `pagination` comes from the response headers.
   * @throws Error on network failure. A non-2xx response throws an {@link HttpError} whose
   *   `status` holds the HTTP status code (`401` for a public key, `422` for an unknown filter
   *   value). See `ExperimentService#listExperiments`/`docs/experiments.md`.
   */
  public async listExperiments(params?: ListExperimentsParams): Promise<ListExperimentsResponse> {
    return this.experimentService.listExperiments(params);
  }

  /**
   * One experiment by hashid, with its last evaluation (`result`). Requires the **private** API key.
   *
   * @throws Error if `id` is blank, or on network failure. A non-2xx response throws an
   *   {@link HttpError} (`404` for an unknown id or another client's).
   */
  public async getExperiment(id: string): Promise<ExperimentDetail> {
    return this.experimentService.getExperiment(id);
  }

  /**
   * One experiment by the key it was registered with, with the **private** API key. With the
   * ingest key the server returns only the status fields; use {@link experimentStatus} for that.
   *
   * @throws Error if `key` is blank or has an empty/`.`/`..` segment, or on network failure. A
   *   non-2xx response throws an {@link HttpError} (`404` for an unknown key).
   */
  public async getExperimentByKey(key: string): Promise<ExperimentDetail> {
    return this.experimentService.getExperimentByKey(key);
  }

  /**
   * Register an A/B test for Coolhand to score: 2-10 `arms`, exactly one `champion`. Requires the
   * **private** API key. Resolves to `null` on a dry run.
   *
   * @throws Error on network failure. A non-2xx response throws an {@link HttpError} (`422` with
   *   `{ errors: { field: [messages] } }` for an invalid experiment). See
   *   `ExperimentService#registerExperiment`.
   */
  public async registerExperiment(params: RegisterExperimentParams): Promise<ExperimentDetail | null> {
    return this.experimentService.registerExperiment(params);
  }

  /**
   * Change an experiment, or end it with `status: 'concluded' | 'cancelled'`. Requires the
   * **private** API key. Resolves to `null` on a dry run.
   *
   * @throws Error if `id` is blank or `params` sets no field, or on network failure. A non-2xx
   *   response throws an {@link HttpError} (`422` for reopening an ended test, `404` for an unknown id).
   */
  public async updateExperiment(id: string, params: UpdateExperimentParams): Promise<ExperimentDetail | null> {
    return this.experimentService.updateExperiment(id, params);
  }

  /**
   * Whether an experiment, and each of its fingerprints, should still run. Works with the ingest
   * key. Cached per key for 60 seconds.
   *
   * @returns The status, or `null` for an unknown key, any error or a timeout. Never rejects.
   */
  public experimentStatus(key: string): Promise<ExperimentStatusInfo | null> {
    return this.experimentService.experimentStatus(key);
  }

  /**
   * Compare a Squishling apprentice (an LLM shadowing a Ruby implementation) with that Ruby
   * champion, using what people did with the champion's answers. Requires the **private** API key.
   *
   * @returns `{ summary, examples, pagination }`. `summary.comparison.verdict` is the server's sign
   *   test; `pagination` covers `examples` only.
   * @throws Error on network failure. A non-2xx response throws an {@link HttpError} whose `status`
   *   holds the HTTP status code (`401` for a public key, `422` for an unknown `category` or
   *   `workloadId` or a bad window, `504` on a timeout). See
   *   `ApprenticeComparisonService#getApprenticeComparison`/`docs/apprentice-comparison.md`.
   */
  public async getApprenticeComparison(params?: ApprenticeComparisonParams): Promise<ApprenticeComparisonResponse> {
    return this.apprenticeComparisonService.getApprenticeComparison(params);
  }

  /**
   * The experiment service: `register`, `expose` and `ended` queue Squishling's experiment events
   * and return at once; they are batched to Coolhand with this instance's key and never throw.
   * See `ExperimentEventService`/`docs/experiments.md`.
   */
  public get experiments(): ExperimentEventService {
    return this.experimentEventService;
  }

  /**
   * Send everything this instance has queued (today, only experiment events; captured logs are
   * sent as they complete) and wait for it. Never rejects. Call it before `process.exit()`.
   */
  public flush(): Promise<void> {
    return this.experimentEventService.flush();
  }

  /**
   * Get sanitized headers for debugging purposes
   * @param headers Headers to sanitize
   * @param pattern Optional API pattern for pattern-specific sanitization
   * @returns Sanitized headers
   */
  public sanitizeHeaders(headers: any, pattern?: any): Record<string, any> {
    return this.patternMatchingService.sanitizeHeaders(headers, pattern);
  }

  /**
   * Get monitoring statistics
   * @returns Statistics about requests and interceptions
   */
  public getStats(): CoolhandStats {
    const monitoringStats = this.requestMonitoringService.getStats();
    return {
      totalRequests: monitoringStats.totalRequests,
      interceptedCalls: monitoringStats.interceptedCalls,
      apiEndpoint: this.loggingService.getApiEndpoint()
    };
  }

  public get excludeApiPatterns(): string[] {
    return this.requestMonitoringService.excludeApiPatterns;
  }

  public set excludeApiPatterns(patterns: string[]) {
    warnOnGlobLikePatterns(patterns);
    this.requestMonitoringService.excludeApiPatterns = [...patterns];
  }
}