import {
  ExperimentEndedEvent,
  ExperimentEvent,
  ExperimentEventResult,
  ExperimentExposureEvent,
  ExperimentRegisteredEvent
} from '../types';
import { BaseService, BaseServiceConfig, HttpError } from './BaseService.js';

export interface ExperimentEventServiceConfig extends BaseServiceConfig {}

/** The endpoint's per-request limit. */
export const MAX_EVENTS_PER_BATCH = 500;
/** The endpoint rejects registrations and endings past this many in one request. */
export const MAX_REGISTRATIONS_AND_ENDINGS_PER_BATCH = 50;
/** Events held while the server is slow or unreachable; past this, new ones are dropped. */
export const MAX_QUEUED_EVENTS = 10_000;
/**
 * Bytes of serialized events held while the server is slow or unreachable. The event count alone
 * would allow 10,000 events of up to 128KB (about 1.3GB), so the queue is bounded by size too. This
 * is a budget on serialized (UTF-8) size, not a heap bound: non-Latin-1 text takes up to twice that
 * as a JS string, and the batch being sent (up to 10MB) has already left the queue and isn't counted.
 */
export const MAX_QUEUED_BYTES = 32 * 1024 * 1024;
// The server refuses an ingest-key body over 10MB with a 413; stay a little under it.
const MAX_BATCH_BYTES = 10 * 1024 * 1024 - 1024;
const BATCH_ENVELOPE_BYTES = '{"events":[]}'.length;
// The server rejects an event over 128KB as JSON. It measures its own re-encoding, which escapes
// `<`, `>` and `&`, so an event just under this can still come back rejected.
const MAX_EVENT_BYTES = 128 * 1024;
const DEFAULT_RETRY_DELAY_MS = 1_000;
const utf8 = new TextEncoder();

interface QueuedEvent {
  json: string;
  bytes: number;
  /** A registration or ending, which count toward the per-request cap of 50. */
  capped: boolean;
  /** Names the event in a rejection warning, since the server only reports its index in the request. */
  label: string;
}

function labelFor(type: ExperimentEvent['type'], event: Record<string, unknown>): string {
  const id = type === 'experiment.exposure' ? `call_id ${String(event.call_id)}` : `fingerprint ${String(event.fingerprint)}`;
  return `${type} for "${String(event.experiment_key)}" (${id})`;
}

function isRetryable(error: unknown): boolean {
  return !(error instanceof HttpError) || error.status === 429 || error.status >= 500;
}

/**
 * The experiment service: Squishling's registrations, exposures and endings, batched into
 * `POST /api/v2/experiment_events` with the key the SDK is configured with (the ingest key is
 * enough). Reach it as `coolhand.experiments`.
 *
 * Each method serializes the event and queues it on the caller's turn, then returns; events queued
 * in one turn of the event loop go out together, up to 500 per request (of which at most 50
 * registrations and endings; the rest wait for the next request). A network error, `429` or
 * `5xx` is retried once after a second (the server dedupes, so a resent batch is safe); any other
 * failure, a full queue and every rejected event are logged, never thrown. Pending events keep the
 * process alive until they are sent; call {@link flush} before an explicit `process.exit()`. While
 * Coolhand is unreachable that can take two request timeouts per batch of 500.
 */
export class ExperimentEventService extends BaseService {
  private queue: QueuedEvent[] = [];
  private draining: Promise<void> | null = null;
  private drainScheduled = false;
  private queuedBytes = 0;
  private warnedFull = false;
  private readonly retryDelayMs: number;

  /** @param options.retryDelayMs Delay before the one retry (default 1000); for tests. */
  constructor(config: ExperimentEventServiceConfig, options: { retryDelayMs?: number } = {}) {
    super(config, '/api/v2/experiment_events');
    this.retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  }

  /** Queue an `experiment.registered` event. Never throws. */
  public register(event: ExperimentRegisteredEvent): void {
    this.enqueue('experiment.registered', event);
  }

  /** Queue an `experiment.exposure` event. Never throws. */
  public expose(event: ExperimentExposureEvent): void {
    this.enqueue('experiment.exposure', event);
  }

  /** Queue an `experiment.ended` event. Never throws. */
  public ended(event: ExperimentEndedEvent): void {
    this.enqueue('experiment.ended', event);
  }

  /**
   * Send every queued event now and wait until the queue is empty, including events queued while it
   * runs. Never rejects.
   */
  public async flush(): Promise<void> {
    while (this.queue.length > 0 || this.draining) {
      await this.drain();
    }
  }

  private enqueue(type: ExperimentEvent['type'], event: unknown): void {
    try {
      const actual = typeof event === 'object' && event !== null ? (event as { type?: unknown }).type : undefined;
      if (actual !== type) {
        this.warn(`dropped an experiment event: expected type "${type}", got ${JSON.stringify(actual) ?? 'none'}`);
        return;
      }
      if (this.queue.length >= MAX_QUEUED_EVENTS) {
        this.warnFull(`${MAX_QUEUED_EVENTS} events`);
        return;
      }
      // Serialized now, so a later mutation by the caller can't change what is sent and one
      // unserializable event can't sink the whole batch it would have joined.
      // A `toJSON` can return undefined, which would splice `undefined` into the batch body.
      const json: string | undefined = JSON.stringify(event);
      if (typeof json !== 'string') {
        this.warn(`dropped a ${type} event: it did not serialize to JSON`);
        return;
      }
      const bytes = utf8.encode(json).length;
      if (bytes > MAX_EVENT_BYTES) {
        this.warn(`dropped a ${type} event: it is larger than the 128KB per-event limit`);
        return;
      }
      if (this.queuedBytes + bytes > MAX_QUEUED_BYTES) {
        this.warnFull(`${MAX_QUEUED_BYTES} bytes`);
        return;
      }
      // Built before the byte count moves: a label that throws (a key whose `toString` throws) must
      // not leave `queuedBytes` counting an event that never reached the queue.
      const label = labelFor(type, event as Record<string, unknown>);
      this.queuedBytes += bytes;
      this.queue.push({ json, bytes, capped: type !== 'experiment.exposure', label });
      this.scheduleDrain();
    } catch (error) {
      this.warn(`dropped a ${type} event: ${this.describeError(error)}`);
    }
  }

  private warnFull(limit: string): void {
    if (this.warnedFull) { return; }
    this.warnedFull = true;
    this.warn(`experiment event queue is full (${limit}); dropping new events until it drains`);
  }

  private scheduleDrain(): void {
    if (this.drainScheduled || this.draining) { return; }
    const run = (): void => {
      this.drainScheduled = false;
      void this.drain();
    };
    // setImmediate runs after the current turn's I/O, so it gathers more events per batch than a
    // timer; runtimes without it (browsers, Edge) fall back to one.
    if (typeof setImmediate === 'function') { setImmediate(run); } else { setTimeout(run, 0); }
    this.drainScheduled = true;
  }

  // One batch in flight at a time; the loop picks up whatever was queued while it was sending.
  private drain(): Promise<void> {
    // With nothing queued the async body below would finish (clearing `draining`) before `??=`
    // stores its promise, leaving a settled promise that blocks every later drain.
    if (!this.draining && this.queue.length === 0) { return Promise.resolve(); }
    this.draining ??= (async () => {
      try {
        while (this.queue.length > 0) {
          await this.send(this.takeBatch());
        }
      } catch (error) {
        // send() handles its own failures; this keeps anything else from becoming an unhandled
        // rejection out of the scheduled drain, or a rejection out of flush().
        this.warn(`experiment event delivery stopped: ${this.describeError(error)}`);
      } finally {
        this.draining = null;
      }
    })();
    return this.draining;
  }

  // In queue order, skipping (and keeping for the next request) registrations and endings past the cap.
  private takeBatch(): QueuedEvent[] {
    const batch: QueuedEvent[] = [];
    const held: QueuedEvent[] = [];
    let bytes = BATCH_ENVELOPE_BYTES;
    let capped = 0;
    let i = 0;
    for (; i < this.queue.length && batch.length < MAX_EVENTS_PER_BATCH; i += 1) {
      const event = this.queue[i];
      if (event.capped && capped >= MAX_REGISTRATIONS_AND_ENDINGS_PER_BATCH) {
        held.push(event);
        continue;
      }
      const next = event.bytes + (batch.length > 0 ? 1 : 0);
      if (batch.length > 0 && bytes + next > MAX_BATCH_BYTES) { break; }
      bytes += next;
      if (event.capped) { capped += 1; }
      batch.push(event);
    }
    this.queue = held.concat(this.queue.slice(i));
    this.queuedBytes -= batch.reduce((total, event) => total + event.bytes, 0);
    if (this.queue.length === 0) { this.warnedFull = false; }
    return batch;
  }

  private async send(batch: QueuedEvent[]): Promise<void> {
    if (this.dryRun) {
      this.log(`🚫 DRY RUN: Skipping ${batch.length} experiment event(s)`);
      return;
    }
    const body = `{"events":[${batch.map((event) => event.json).join(',')}]}`;
    let text: string;
    try {
      try {
        text = await this.post(body);
      } catch (error) {
        if (!isRetryable(error)) { throw error; }
        await new Promise((resolve) => setTimeout(resolve, this.retryDelayMs));
        text = await this.post(body);
      }
    } catch (error) {
      // Like a failed log submission (`sendRequest`), reported whatever `silent` is.
      console.error(`❌ Dropped ${batch.length} experiment event(s):`, this.describeError(error));
      return;
    }
    try {
      this.reportRejected(text, batch);
    } catch (error) {
      this.warn(`sent ${batch.length} experiment event(s) but could not read the results: ${this.describeError(error)}`);
    }
  }

  private async post(body: string): Promise<string> {
    const { text } = await this.sendJsonText(this.apiEndpoint, 'POST', body, 'Experiment events');
    return text;
  }

  private reportRejected(text: string, batch: QueuedEvent[]): void {
    const { results } = this.parseJsonObject<{ results?: ExperimentEventResult[] }>(text, 'Experiment events');
    for (const result of Array.isArray(results) ? results : []) {
      if (result?.status === 'rejected') {
        const label = batch[result.index]?.label ?? `experiment event ${result.index}`;
        this.warn(`${this.mask(label)} was rejected: ${this.mask(JSON.stringify(result.errors))}`);
      }
    }
  }
}
