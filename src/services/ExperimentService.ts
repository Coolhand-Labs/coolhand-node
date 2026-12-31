import {
  ExperimentDetail,
  ExperimentRevision,
  ExperimentStatus,
  ExperimentStatusInfo,
  ExperimentSummary,
  ListExperimentsParams,
  ListExperimentsResponse,
  RegisterExperimentParams,
  UpdateExperimentParams
} from '../types';
import { BaseService, BaseServiceConfig, HttpError } from './BaseService.js';

export interface ExperimentServiceConfig extends BaseServiceConfig {}

interface StatusCacheEntry {
  expiresAt: number;
  status?: Promise<ExperimentStatusInfo | null>;
}

// The server answers the status read with `Cache-Control: max-age=60, private`.
const STATUS_CACHE_TTL_MS = 60_000;
// A 404, timeout or server error is kept only briefly: long enough to spare the API a request per
// caller, short enough that a blip, or an experiment this process has just registered, isn't
// reported unknown for a minute.
const FAILED_STATUS_CACHE_TTL_MS = 5_000;
// Callers wait on the status read before an assignment, so a hung API must cost them seconds, not
// the SDK-wide 30s request timeout; on a timeout they fall back to the champion.
const STATUS_TIMEOUT_MS = 5_000;
const STATUSES: readonly unknown[] = ['running', 'concluded', 'cancelled'] satisfies ExperimentStatus[];

function isExperimentStatus(value: unknown): value is ExperimentStatus {
  return STATUSES.includes(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nullableString(value: unknown): value is string | null {
  return value === null || typeof value === 'string';
}

function toRevision(raw: unknown): ExperimentRevision | null {
  if (!isRecord(raw) || typeof raw.fingerprint !== 'string' || !isExperimentStatus(raw.status)) { return null; }
  return Object.freeze({
    fingerprint: raw.fingerprint,
    status: raw.status,
    traffic_percent: typeof raw.traffic_percent === 'number' ? raw.traffic_percent : null,
    registered_at: nullableString(raw.registered_at) ? raw.registered_at : null,
    ended_at: nullableString(raw.ended_at) ? raw.ended_at : null
  });
}

// Projects either the ingest-key status body or the private-key detail body onto the status
// fields, so a caller sees the same shape whichever key the SDK holds. `null` if it isn't one.
function toStatusInfo(raw: unknown): ExperimentStatusInfo | null {
  if (!isRecord(raw) || typeof raw.key !== 'string' || !isExperimentStatus(raw.status)) { return null; }
  if (typeof raw.started_at !== 'string' || typeof raw.evaluate_at !== 'string') { return null; }
  const revisions: ExperimentRevision[] = [];
  for (const entry of Array.isArray(raw.revisions) ? raw.revisions : []) {
    const revision = toRevision(entry);
    if (!revision) { return null; }
    revisions.push(revision);
  }
  // Frozen: the cached promise hands this same object to every caller for up to a minute.
  return Object.freeze({
    key: raw.key,
    status: raw.status,
    started_at: raw.started_at,
    evaluate_at: raw.evaluate_at,
    ended_at: nullableString(raw.ended_at) ? raw.ended_at : null,
    revisions: Object.freeze(revisions)
  });
}

/**
 * Access to `/api/v2/experiments`: list, show (by hashid or by key), register and update — all with
 * the **private** API key, throwing on failure like the other read services — plus
 * {@link experimentStatus}, which works with the ingest key and never throws.
 */
export class ExperimentService extends BaseService {
  private statusCache = new Map<string, StatusCacheEntry>();

  constructor(config: ExperimentServiceConfig) {
    super(config, '/api/v2/experiments');
  }

  /**
   * List the client's experiments, newest first, detected and registered alike.
   *
   * @returns `{ experiments, pagination }`. `pagination` is read from the `X-Page`/`X-Per-Page`/
   *   `X-Total-Count`/`X-Total-Pages` headers.
   * @throws Error on network failure or a non-JSON body. {@link HttpError} with `status` on a
   *   non-2xx response: `401` for a missing/invalid/public key, `422` for an unknown `status`,
   *   `origin` or `kind`.
   */
  public async listExperiments(params: ListExperimentsParams = {}): Promise<ListExperimentsResponse> {
    const url = new URL(this.apiEndpoint);
    this.setQueryParams(url, {
      status: params.status,
      origin: params.origin,
      kind: params.kind,
      workload_id: params.workloadId,
      q: params.q,
      page: params.page,
      per: params.per
    });
    const { body, headers } = await this.getJsonArrayWithHeaders<ExperimentSummary>(url.toString(), 'Experiment');
    return { experiments: body, pagination: this.paginationFromHeaders(headers, body, params) };
  }

  /**
   * One experiment by hashid, with its last evaluation (`result`) and Squishling `revisions`.
   *
   * @throws Error if `id` is blank or a bare dot-segment, on network failure or a non-JSON body.
   *   {@link HttpError} with `status` on a non-2xx response: `404` for an unknown id or one
   *   belonging to another client, `401` for a missing/invalid/public key.
   */
  public async getExperiment(id: string): Promise<ExperimentDetail> {
    const url = this.buildResourceUrl(id, 'getExperiment: id must be a non-empty string');
    return this.getJson<ExperimentDetail>(url.toString(), 'Experiment');
  }

  /**
   * One experiment by the key it was registered with. Same body as {@link getExperiment}. With the
   * ingest key the server returns only the status fields; use {@link experimentStatus} for that.
   *
   * @throws Error if `key` is blank or has an empty/`.`/`..` segment (before any request), on
   *   network failure or a non-JSON body. {@link HttpError} with `status` on a non-2xx response:
   *   `404` for an unknown key, `401` for a missing/invalid key.
   */
  public async getExperimentByKey(key: string): Promise<ExperimentDetail> {
    return this.getJson<ExperimentDetail>(this.buildByKeyUrl(key, 'getExperimentByKey'), 'Experiment');
  }

  /**
   * Register an A/B test for Coolhand to score nightly. `Date` timestamps are sent as ISO 8601 UTC.
   *
   * @returns The registered experiment (detail view), or `null` on a dry run (nothing is sent).
   * @throws Error on network failure, a non-JSON body or an invalid `Date`. {@link HttpError} with
   *   `status` on a non-2xx response: `422` (`{ errors: { field: [messages] } }`) for an invalid
   *   or taken key, a bad arm set or too many running tests, `401` for a missing/invalid/public key.
   */
  public async registerExperiment(params: RegisterExperimentParams): Promise<ExperimentDetail | null> {
    const experiment: Record<string, unknown> = {
      ...params,
      evaluate_at: this.toTimestampParam(params.evaluate_at, 'evaluate_at'),
      started_at: this.toTimestampParam(params.started_at, 'started_at')
    };
    if (this.dryRun) {
      this.log(`🚫 DRY RUN: Skipping registerExperiment for key "${params.key}"`);
      return null;
    }
    const { record } = await this.sendJson<ExperimentDetail>(this.apiEndpoint, 'POST', { experiment }, 'Experiment');
    this.forgetStatus(record);
    return record;
  }

  /**
   * Change an experiment's name, hypothesis, `evaluate_at` or `primary_metric`, or end it by
   * setting `status` to `concluded` or `cancelled`. Only the fields given are sent.
   *
   * @returns The updated experiment (detail view), or `null` on a dry run (nothing is sent).
   * @throws Error if `id` is blank or a bare dot-segment or `params` sets no field (before any
   *   request), on network failure, a non-JSON body or an invalid `Date`. {@link HttpError} with
   *   `status` on a non-2xx response: `422` for reopening a
   *   concluded or cancelled test or an invalid field, `404` for an unknown id.
   */
  public async updateExperiment(id: string, params: UpdateExperimentParams): Promise<ExperimentDetail | null> {
    const url = this.buildResourceUrl(id, 'updateExperiment: id must be a non-empty string');
    // The server answers an empty `experiment` object with a 400, not a 422 naming a field.
    if (typeof params !== 'object' || params === null || !Object.values(params).some((value) => value !== undefined)) {
      throw new Error('updateExperiment: params must set at least one field');
    }
    const experiment: Record<string, unknown> = { ...params };
    if (params.evaluate_at !== undefined) {
      experiment.evaluate_at = this.toTimestampParam(params.evaluate_at, 'evaluate_at');
    }
    if (this.dryRun) {
      this.log(`🚫 DRY RUN: Skipping updateExperiment for experiment ${id}`);
      return null;
    }
    const { record } = await this.sendJson<ExperimentDetail>(url.toString(), 'PATCH', { experiment }, 'Experiment');
    this.forgetStatus(record);
    return record;
  }

  // A write from this process must not be answered from a status read cached before it.
  private forgetStatus(record: ExperimentDetail): void {
    if (typeof record.key === 'string') { this.statusCache.delete(record.key); }
  }

  /**
   * Whether an experiment, and each of its fingerprints, should still run. Works with the ingest
   * key (which only reads experiments Squishling reported) as well as the private key.
   *
   * Each answer is cached per key for 60 seconds (a 404 or failure for 5), and concurrent
   * calls for one key share a request, so a caller can ask before every assignment. The request
   * gives up after 5 seconds (or `requestTimeoutMs`, if lower).
   *
   * @returns The status, or `null` for an unknown key, any error or a timeout (callers fall back to
   *   the champion). Never rejects. Always `null`, without a request, for a key the by_key path
   *   can't carry (an empty, `.` or `..` part, or a leading/trailing `/`), even one the server accepts.
   */
  public experimentStatus(key: string): Promise<ExperimentStatusInfo | null> {
    const now = Date.now();
    const cached = this.statusCache.get(key);
    if (cached?.status && cached.expiresAt > now) { return cached.status; }

    for (const [cachedKey, entry] of this.statusCache) {
      if (entry.expiresAt <= now) { this.statusCache.delete(cachedKey); }
    }
    const entry: StatusCacheEntry = { expiresAt: now + STATUS_CACHE_TTL_MS };
    const status = this.fetchStatus(key, entry);
    entry.status = status;
    this.statusCache.set(key, entry);
    return status;
  }

  private async fetchStatus(key: string, entry: StatusCacheEntry): Promise<ExperimentStatusInfo | null> {
    const failed = (): null => {
      entry.expiresAt = Math.min(entry.expiresAt, Date.now() + FAILED_STATUS_CACHE_TTL_MS);
      return null;
    };
    try {
      const body = await this.getJson<unknown>(this.buildByKeyUrl(key, 'experimentStatus'), 'Experiment', {
        timeoutMs: Math.min(this.requestTimeoutMs, STATUS_TIMEOUT_MS)
      });
      const status = toStatusInfo(body);
      if (!status) {
        this.warn(`experimentStatus("${key}"): unexpected response shape`);
        return failed();
      }
      return status;
    } catch (error) {
      // A 404 is the normal answer for an experiment the server doesn't know (yet).
      if (error instanceof HttpError && error.status === 404) { return failed(); }
      this.warn(`experimentStatus("${key}") failed: ${this.describeError(error)}`);
      return failed();
    }
  }
}
