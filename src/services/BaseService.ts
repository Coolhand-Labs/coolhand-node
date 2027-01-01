import * as https from 'https';
import * as http from 'http';
import { Pagination } from '../types.js';
import { getCollectorString, CollectionMethod } from '../utils/collector.js';
import { keyProblem } from '../utils/entity-key.js';
import { formatErrorMessage } from '../utils/format-error.js';
import { MAX_DECOMPRESSED_BYTES } from '../utils/decompress.js';

// Treats a missing or non-integer header value (empty string, decimals, hex, negative, garbage
// text) as absent, falling back rather than propagating a nonsensical value into a response type
// callers assume is always a valid non-negative integer. Deliberately stricter than `Number(...)`
// — e.g. `Number('')` is `0`, which would otherwise silently look like a legitimate zero count.
function parseHeaderInt(value: string | null, fallback: number): number {
  if (value === null) {
    return fallback;
  }
  const trimmed = value.trim();
  return /^\d+$/.test(trimmed) ? Number(trimmed) : fallback;
}

// The most response body a Coolhand call will hold in memory. The API's JSON replies are far
// smaller and the largest file it serves (a client file) is 20MB, so this only stops a misbehaving
// or compromised `baseUrl` (or a proxy in front of it) from making one read buffer without limit.
const MAX_RESPONSE_BYTES = MAX_DECOMPRESSED_BYTES;
// How much of an error body is read (characters on the https fallback, bytes on fetch); `excerpt` uses only the first 2000 characters.
const ERROR_BODY_READ_LIMIT = 64 * 1024;

class ResponseTooLargeError extends Error {
  constructor() {
    super(`response body is larger than ${MAX_RESPONSE_BYTES} bytes`);
    this.name = 'ResponseTooLargeError';
  }
}

export interface BaseServiceConfig {
  apiKey: string;
  silent: boolean;
  debug?: boolean;
  dryRun?: boolean;
  baseUrl?: string;
  /**
   * Timeout in milliseconds for Coolhand API calls. Defaults to 30 000. File uploads keep their
   * own, longer ceiling and are not affected.
   */
  requestTimeoutMs?: number;
}

/**
 * Config for the services whose endpoints are public (`HelpCenterDocsService`, `ModelCatalogService`):
 * unlike {@link BaseServiceConfig}, the key and `silent` are optional.
 */
export interface PublicServiceConfig extends Omit<BaseServiceConfig, 'apiKey' | 'silent'> {
  /**
   * Optional: reads need no key. When omitted, falls back to `COOLHAND_API_KEY` (so with a custom
   * `baseUrl` that key goes to that host); with neither, no key header is sent. An explicit `''` means
   * "no key" and skips the environment fallback.
   */
  apiKey?: string;
  silent?: boolean;
}

/** Resolves a {@link PublicServiceConfig} to the config `BaseService` takes: key from the environment, quiet by default. */
export function resolvePublicServiceConfig(config: PublicServiceConfig): BaseServiceConfig {
  const envKey = typeof process !== 'undefined' ? process.env.COOLHAND_API_KEY : undefined;
  return { ...config, apiKey: config.apiKey ?? envKey ?? '', silent: config.silent ?? true };
}

// Every call's network wait is bounded: without a timeout, one hung endpoint would keep each
// fire-and-forget promise — and the prompt/response payload it closes over — alive forever.
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const MAX_REQUEST_TIMEOUT_MS = 2_147_483_647;
// A flat 30s would abort a large file upload over a slow link mid-transfer, so multipart uploads
// get a much longer ceiling — still bounded, so a hung endpoint can't hold the payload forever.
const UPLOAD_REQUEST_TIMEOUT_MS = 10 * 60_000;

// AbortSignal.timeout is Node 17.3+; on anything older, requests just go unbounded as before.
function timeoutSignal(ms: number): AbortSignal | undefined {
  return typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(ms)
    : undefined;
}

// Error messages quote the configured baseUrl, which may carry credentials — as `user:pass@`
// userinfo (with or without a scheme, or leading whitespace) or in a query string/fragment
// (`?apikey=...`). Never echo those back into logs/exceptions: mask everything up to the last `@`
// (a malformed password may itself contain `/`, `?` or `#`, which would otherwise end the
// authority early and leave part of it showing), then drop the query/fragment.
function redactForMessage(raw: unknown): string {
  const text = String(raw).replace(/^(\s*(?:[a-z][a-z0-9+.-]*:\/\/)?)\S*@/i, '$1***@');
  const cut = text.search(/[?#]/);
  return cut === -1 ? text : `${text.slice(0, cut)}…`;
}

function validateBaseUrl(raw: string): void {
  const shown = redactForMessage(raw);
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`Invalid baseUrl: "${shown}" is not a valid URL`);
  }
  if (!url.hostname) {
    throw new Error(`baseUrl must include a hostname. Got: "${shown}"`);
  }
  if (url.username || url.password) {
    throw new Error('baseUrl must not include credentials (user:password@). Use the apiKey option instead.');
  }
  // The endpoint path is appended to baseUrl as a plain string, so a query or fragment would
  // swallow it (`https://host?x=1` + `/v2/llm_request_logs` -> path lives inside the query string).
  if (url.search || url.hash || raw.includes('?') || raw.includes('#')) {
    throw new Error(`baseUrl must not include a query string or fragment. Got: "${shown}"`);
  }
  if (url.protocol === 'https:') { return; }
  if (url.protocol === 'http:') {
    const h = url.hostname;
    if (h === 'localhost' || h === '127.0.0.1' || h === '[::1]') { return; }
  }
  throw new Error(
    `baseUrl must use https:// (got: "${shown}"). For local dev, http://localhost is allowed.`
  );
}

// The key is sent as the `X-API-Key` header. A value that isn't a legal header value (typically a
// newline or control character from a bad `.env` parse) makes `fetch` throw an error that quotes
// the whole value, which would then land in logs and exceptions. Reject it up front with a message
// that never echoes the key. Returns the key with surrounding HTTP whitespace (tab, LF, CR, space)
// removed: `Headers` trims exactly that set before checking, but the https fallback does not, and
// error masking needs the exact string that `fetch` would quote. (Not `String#trim`, which also
// strips \v, \f and Unicode spaces that `Headers` rejects.)
function normalizeApiKey(raw: unknown, allowAnonymous: boolean): string {
  if (allowAnonymous && (raw === undefined || (typeof raw === 'string' && raw.trim() === ''))) {
    return '';
  }
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new Error('apiKey must be a non-empty string');
  }
  const key = raw.replace(/^[\t\n\r ]+|[\t\n\r ]+$/g, '');
  if (!/^[\t\x20-\x7e\x80-\xff]*$/.test(key)) {
    throw new Error(
      'apiKey contains characters that are not valid in an HTTP header (e.g. a newline or control ' +
      'character). Check how the key is loaded (.env parsing, stray whitespace).'
    );
  }
  return key;
}

function normalizeBaseUrl(raw: string): string {
  return raw.replace(/\/+$/, '');
}

/**
 * Thrown by {@link BaseService.fetchWithHeaders} on a non-2xx response. Carries the HTTP `status`
 * so callers (e.g. the CLI) can react to it — a 401 vs. a 404 — without parsing the message string.
 */
export class HttpError extends Error {
  constructor(
    message: string,
    public readonly status: number
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

export abstract class BaseService {
  /**
   * Defined non-enumerable in the constructor (hence `declare`: no field initializer is emitted), so
   * `console.log(service)`, `util.inspect`, `JSON.stringify`, `Object.keys` and spreads of a service
   * (and of a `Coolhand`, which holds services) never print the key. It is still reachable by code
   * that asks for hidden properties explicitly (`util.inspect(x, { showHidden: true })`,
   * `Object.getOwnPropertyNames`, `Reflect.ownKeys`, direct property access); this guards against
   * accidental logging, not a hostile caller in the same process.
   */
  protected declare apiKey: string;
  protected silent: boolean;
  protected debug: boolean;
  protected dryRun: boolean;
  protected apiEndpoint: string;
  protected requestTimeoutMs: number;

  /**
   * @param options.allowAnonymous Let an empty/blank `apiKey` through as "no key" instead of throwing,
   *   for services whose endpoints are public (`HelpCenterDocsService`, `ModelCatalogService`). A non-empty key is still
   *   validated, and no `X-API-Key` header is sent when there is none.
   */
  constructor(config: BaseServiceConfig, endpointPath: string, options: { allowAnonymous?: boolean } = {}) {
    Object.defineProperty(this, 'apiKey', {
      value: normalizeApiKey(config.apiKey, options.allowAnonymous ?? false),
      enumerable: false,
      writable: true,
      configurable: true
    });
    this.silent = config.silent;
    this.debug = config.debug || false;
    this.dryRun = config.dryRun || false;

    const timeout = config.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    // Integer and <= 2^31-1: AbortSignal.timeout rejects fractions (which would make every call
    // fail silently inside sendRequest's catch), and req.setTimeout overflows to 1ms above that.
    if (!Number.isInteger(timeout) || timeout <= 0 || timeout > MAX_REQUEST_TIMEOUT_MS) {
      throw new Error(`requestTimeoutMs must be a positive integer number of milliseconds (max ${MAX_REQUEST_TIMEOUT_MS}). Got: ${String(config.requestTimeoutMs)}`);
    }
    this.requestTimeoutMs = timeout;

    const rawBase = config.baseUrl ?? 'https://coolhandlabs.com';
    validateBaseUrl(rawBase);
    this.apiEndpoint = normalizeBaseUrl(rawBase) + endpointPath;
  }

  /** `text` with every occurrence of the configured API key masked. */
  protected mask(text: string): string {
    // No key (anonymous service): `''.split('')` would splice the marker between every character.
    if (!this.apiKey) {
      return text;
    }
    return text.split(this.apiKey).join('[redacted]');
  }

  /**
   * First 2000 characters of a response body for an error message, with the API key masked.
   * Masks before truncating so a key straddling the cut can't leave a readable fragment behind.
   */
  protected excerpt(text: string): string {
    return this.mask(text).slice(0, 2000);
  }

  /**
   * Loggable message for a caught `unknown`, with the configured API key masked. Backstop for
   * anything the constructor's {@link normalizeApiKey} can't see, e.g. a proxy echoing the key back.
   * Subclasses should log caught errors through this rather than `formatErrorMessage` directly.
   */
  protected describeError(err: unknown): string {
    return this.mask(formatErrorMessage(err));
  }

  /** Whether `err` or anything in its `cause` chain quotes the API key. */
  private leaksKey(err: unknown, depth = 0): boolean {
    if (!this.apiKey) {
      return false;
    }
    if (typeof err === 'string') {
      return err.includes(this.apiKey);
    }
    if (typeof err !== 'object' || err === null || depth > 5) {
      return false;
    }
    // Duck-typed (not `instanceof Error`): a cross-realm Error or a plain `{ message, cause }`
    // object would otherwise slip through and be kept as `cause` with the key inside.
    const message = 'message' in err ? err.message : undefined;
    const cause = 'cause' in err ? err.cause : undefined;
    return (typeof message === 'string' && message.includes(this.apiKey)) || this.leaksKey(cause, depth + 1);
  }

  protected createRequestOptions(payload: any): RequestInit {
    return {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-API-Key': this.apiKey
      },
      body: JSON.stringify(payload),
      redirect: 'error'
    };
  }

  protected addCollectorToData<T extends Record<string, any>>(
    data: T,
    collectionMethod?: CollectionMethod
  ): T & { collector: string } {
    return {
      ...data,
      collector: getCollectorString(collectionMethod)
    };
  }

  protected async sendRequest<T>(payload: any, successMessage: string): Promise<T | null> {
    if (this.dryRun) {
      if (!this.silent) {
        console.log(`🚫 DRY RUN: Skipping API call to ${this.apiEndpoint}`);
        try {
          console.log(`🚫 DRY RUN: Would send payload:`, JSON.stringify(payload, null, 2));
        } catch (error) {
          console.error(`❌ Failed to stringify payload for dry-run log:`, this.describeError(error));
        }
      }
      this.log(`🚫 DRY RUN: ${successMessage.replace('✅', '🚫')}`);
      return null;
    }

    try {
      if (this.debug && !this.silent) {
        console.log(`[coolhand-node] DEBUG: Sending to ${this.apiEndpoint}`);
        console.log(`[coolhand-node] DEBUG: Payload size: ${JSON.stringify(payload).length} bytes`);
      }

      const requestOptions = this.createRequestOptions(payload);

      if (typeof fetch !== 'undefined') {
        const response = await fetch(this.apiEndpoint, { signal: timeoutSignal(this.requestTimeoutMs), ...requestOptions });
        return await this.parseJsonResponse<T>(response, successMessage);
      } else {
        // Fallback to using https/http modules
        await this.sendWithHTTPS(payload);
        this.log(successMessage);
        return null; // HTTPS fallback doesn't return parsed response
      }
    } catch (error) {
      console.error(`❌ Request error:`, this.describeError(error));
      return null;
    }
  }

  /**
   * Shared success/failure handling for a `fetch` response, used by both {@link sendRequest} and
   * {@link sendMultipart}: JSON-parse and log on 2xx, log and resolve to `null` otherwise.
   */
  private async parseJsonResponse<T>(response: Response, successMessage: string): Promise<T | null> {
    if (response.ok) {
      const result = JSON.parse(await this.readCappedText(response)) as T;
      this.log(successMessage);
      return result;
    } else {
      const errorText = await this.readErrorText(response);
      console.error(`❌ Request failed: ${response.status} - ${this.excerpt(errorText)}`);
      return null;
    }
  }

  /**
   * POST a `FormData` body (multipart/form-data) — the upload counterpart to {@link sendRequest}.
   * Omits `Content-Type` so `fetch` sets the multipart boundary itself. There is no
   * `sendWithHTTPS`-style fallback for multipart, so this throws when global `fetch` is
   * unavailable rather than silently returning `null`, which would otherwise be indistinguishable
   * from a normal API failure. Non-2xx responses and network errors follow {@link sendRequest}'s
   * convention instead: logged and resolved to `null`.
   *
   * @throws Error if global `fetch` is unavailable (requires Node.js 18+).
   */
  protected async sendMultipart<T>(formData: FormData, successMessage: string): Promise<T | null> {
    if (this.dryRun) {
      if (!this.silent) {
        console.log(`🚫 DRY RUN: Skipping API call to ${this.apiEndpoint}`);
      }
      this.log(`🚫 DRY RUN: ${successMessage.replace('✅', '🚫')}`);
      return null;
    }

    if (this.debug && !this.silent) {
      console.log(`[coolhand-node] DEBUG: Sending multipart to ${this.apiEndpoint}`);
    }

    if (typeof fetch === 'undefined') {
      throw new Error(`Upload failed: global fetch is unavailable (requires Node.js 18+)`);
    }

    try {
      const response = await fetch(this.apiEndpoint, {
        method: 'POST',
        headers: { 'X-API-Key': this.apiKey },
        body: formData,
        redirect: 'error',
        signal: timeoutSignal(UPLOAD_REQUEST_TIMEOUT_MS)
      });

      return await this.parseJsonResponse<T>(response, successMessage);
    } catch (error) {
      console.error(`❌ Request error:`, this.describeError(error));
      return null;
    }
  }

  private async sendWithHTTPS(payload: any): Promise<void> {
    return new Promise((resolve, reject) => {
      const url = new URL(this.apiEndpoint);
      const postData = JSON.stringify(payload);

      const options = {
        hostname: url.hostname,
        port: url.port || (url.protocol === 'https:' ? 443 : 80),
        path: url.pathname,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(postData),
          'X-API-Key': this.apiKey
        }
      };

      const req = (url.protocol === 'https:' ? https : http).request(options, (res) => {
        const succeeded = res.statusCode !== undefined && res.statusCode >= 200 && res.statusCode < 300;
        // Only an error body is kept (for the message excerpt); a 2xx body is read and discarded.
        // The excerpt keeps 2000 characters, so only the start of an error body is held; the rest is dropped.
        let data = '';
        let received = 0;
        let settled = false;
        const finish = (): void => {
          if (settled) { return; }
          settled = true;
          if (succeeded) {
            resolve();
          } else {
            const body = this.excerpt(data);
            console.error(`❌ Request failed: ${res.statusCode} - ${body}`);
            reject(new Error(`HTTP ${res.statusCode}: ${body}`));
          }
        };
        // The request timeout is an idle timeout, so a body that keeps streaming never trips it:
        // stop downloading once enough is read (error body) or the cap is passed (discarded 2xx body).
        const limit = succeeded ? MAX_RESPONSE_BYTES : ERROR_BODY_READ_LIMIT;
        // An error body is decoded as it arrives (whole characters, not per-chunk Buffers split
        // mid-character); a 2xx body is only counted, so it is never turned into strings.
        if (!succeeded) { res.setEncoding('utf8'); }
        res.on('data', (chunk: string | Buffer) => {
          received += typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length;
          if (typeof chunk === 'string' && data.length < ERROR_BODY_READ_LIMIT) { data += chunk; }
          if (received >= limit) {
            res.destroy();
            finish();
          }
        });
        res.on('error', (err) => {
          if (settled) { return; }
          settled = true;
          reject(err);
        });
        res.on('end', finish);
      });

      req.setTimeout(this.requestTimeoutMs, () => {
        req.destroy(new Error(`Request timed out after ${this.requestTimeoutMs}ms`));
      });
      req.on('error', reject);
      req.write(postData);
      req.end();
    });
  }

  /**
   * Fetch `url` and return the raw response body text plus headers, throwing on failure. The
   * shared fetch/error/status-throwing primitive both {@link fetchOrThrow} (discards the headers)
   * and {@link getJsonWithHeaders} (JSON-parses the body, keeps the headers — e.g. for
   * `LoggingService#searchLogs` reading pagination totals off X-Total-Count/etc.) sit on top of.
   * Always sent with `redirect: 'error'` (overriding anything in `init`) so a 3xx from `url`
   * throws instead of being followed — `url` is derived from the validated `apiEndpoint`, and
   * following a redirect would carry the `X-API-Key` header to a host `validateBaseUrl` never
   * approved.
   *
   * @param errorPrefix Prefixes thrown error messages, e.g. `"MCP request failed"` or
   *   `"Feedback request failed"`, so each caller keeps its own established message wording.
   * @throws Error if global `fetch` is unavailable (Node.js < 18) or on a network failure.
   *   {@link HttpError} (with `.status`) on a non-2xx response.
   */
  protected async fetchWithHeaders(
    url: string,
    init: RequestInit,
    errorPrefix: string
  ): Promise<{ text: string; headers: Headers; status: number }> {
    const res = await this.fetchResponse(url, init, errorPrefix);
    if (!res.ok) {
      throw new HttpError(`${errorPrefix} (${res.status}): ${this.excerpt(await this.readErrorText(res))}`, res.status);
    }
    const text = await this.readCappedText(res).catch((err) => {
      // A body past the cap is a failure; any other read error keeps its established fallback of ''.
      if (err instanceof ResponseTooLargeError) { throw this.scrubbedError(errorPrefix, err); }
      return '';
    });
    return { text, headers: res.headers, status: res.status };
  }

  /**
   * Like {@link fetchWithHeaders}, but returns the body as raw bytes — for endpoints that serve a
   * file rather than JSON, where decoding to text would corrupt the content. Same redirect
   * handling, timeout and error behavior; an error response's body is still read as text for the
   * {@link HttpError} message.
   *
   * @throws Error if global `fetch` is unavailable (Node.js < 18) or on a network failure.
   *   {@link HttpError} (with `.status`) on a non-2xx response.
   */
  protected async fetchBytes(
    url: string,
    init: RequestInit,
    errorPrefix: string
  ): Promise<{ bytes: Buffer; headers: Headers }> {
    const res = await this.fetchResponse(url, init, errorPrefix);
    if (!res.ok) {
      throw new HttpError(`${errorPrefix} (${res.status}): ${this.excerpt(await this.readErrorText(res))}`, res.status);
    }
    try {
      return { bytes: await this.readCappedBytes(res), headers: res.headers };
    } catch (err) {
      // The request timeout also bounds the body read, so a slow download surfaces here.
      throw this.scrubbedError(errorPrefix, err);
    }
  }

  /**
   * Reads a response body into memory, throwing {@link ResponseTooLargeError} (and cancelling the
   * rest of the download) once it passes `MAX_RESPONSE_BYTES`. A `Content-Length` over the cap is
   * refused before reading anything. The request timeout still bounds the read.
   */
  private async readCappedBytes(res: Response): Promise<Buffer> {
    if (parseHeaderInt(res.headers?.get('content-length') ?? null, 0) > MAX_RESPONSE_BYTES) {
      await res.body?.cancel().catch(() => undefined);
      throw new ResponseTooLargeError();
    }
    if (!this.hasBodyStream(res)) {
      const bytes = Buffer.from(await res.arrayBuffer());
      if (bytes.length > MAX_RESPONSE_BYTES) { throw new ResponseTooLargeError(); }
      return bytes;
    }
    const reader = res.body.getReader();
    const chunks: Buffer[] = [];
    let received = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) { break; }
        received += value.length;
        if (received > MAX_RESPONSE_BYTES) { throw new ResponseTooLargeError(); }
        chunks.push(Buffer.from(value.buffer, value.byteOffset, value.length));
      }
    } catch (err) {
      // Stop the download on the cap or on a mid-body error (e.g. the request timeout), not just on EOF.
      await reader.cancel().catch(() => undefined);
      throw err;
    }
    return Buffer.concat(chunks);
  }

  /**
   * The start of an error response's body, for the message excerpt: reads at most
   * `ERROR_BODY_READ_LIMIT` bytes and cancels the rest of the download instead of buffering a body
   * (up to `MAX_RESPONSE_BYTES`) of which only 2000 characters are shown. Never throws; '' on failure.
   */
  private async readErrorText(res: Response): Promise<string> {
    try {
      if (!this.hasBodyStream(res)) { return (await res.text()).slice(0, ERROR_BODY_READ_LIMIT); }
      const reader = res.body.getReader();
      const chunks: Buffer[] = [];
      let received = 0;
      try {
        while (received < ERROR_BODY_READ_LIMIT) {
          const { done, value } = await reader.read();
          if (done) { break; }
          received += value.length;
          chunks.push(Buffer.from(value.buffer, value.byteOffset, value.length));
        }
      } finally {
        await reader.cancel().catch(() => undefined);
      }
      return new TextDecoder().decode(Buffer.concat(chunks));
    } catch {
      return '';
    }
  }

  /** {@link readCappedBytes} decoded as UTF-8 (a BOM is stripped, as `Response#text()` does). */
  private async readCappedText(res: Response): Promise<string> {
    if (!this.hasBodyStream(res)) {
      const text = await res.text();
      if (Buffer.byteLength(text) > MAX_RESPONSE_BYTES) { throw new ResponseTooLargeError(); }
      return text;
    }
    return new TextDecoder().decode(await this.readCappedBytes(res));
  }

  // A real `Response` with a body always has a stream; a body-less one (204) and the stand-ins some
  // runtimes and test doubles use don't, so those fall back to the whole-body readers.
  private hasBodyStream(res: Response): res is Response & { body: ReadableStream<Uint8Array> } {
    return typeof res.body?.getReader === 'function';
  }

  /**
   * `Error` for a failed request. Keeps the original as `cause` unless it (or a nested cause)
   * quotes the key, in which case the raw error is dropped.
   */
  private scrubbedError(errorPrefix: string, err: unknown): Error {
    const message = `${errorPrefix}: ${this.describeError(err)}`;
    return this.leaksKey(err) ? new Error(message) : new Error(message, { cause: err });
  }

  private async fetchResponse(url: string, init: RequestInit, errorPrefix: string): Promise<Response> {
    if (typeof fetch === 'undefined') {
      throw new Error(`${errorPrefix}: global fetch is unavailable (requires Node.js 18+)`);
    }

    try {
      return await fetch(url, { ...init, signal: init.signal ?? timeoutSignal(this.requestTimeoutMs), redirect: 'error' });
    } catch (err) {
      throw this.scrubbedError(errorPrefix, err);
    }
  }

  /**
   * Fetch `url` and return the raw response body text, throwing on failure. A thin wrapper around
   * {@link fetchWithHeaders} for callers that don't need response headers — currently just
   * `McpService.mcpCall` (as opposed to {@link sendRequest}'s POST/null-on-error convention).
   *
   * @param errorPrefix Prefixes thrown error messages, e.g. `"MCP request failed"`, so each
   *   caller keeps its own established message wording.
   * @throws Error if global `fetch` is unavailable (Node.js < 18) or on a network failure.
   *   {@link HttpError} (with `.status`) on a non-2xx response.
   */
  protected async fetchOrThrow(url: string, init: RequestInit, errorPrefix: string): Promise<string> {
    const { text } = await this.fetchWithHeaders(url, init, errorPrefix);
    return text;
  }

  /**
   * GET `url` and JSON-parse the response body, throwing on failure — the shared read-path used
   * by `FeedbackService`/`LoggingService`'s search/get methods (as opposed to {@link sendRequest}'s
   * POST/null-on-error convention).
   *
   * @param noun Capitalized noun identifying the caller, e.g. `"Feedback"` or `"Log"` — produces
   *   `"<noun> request failed (<status>): ..."` and `"<noun> response was not valid JSON: ..."`
   *   so each caller keeps its own established message wording.
   * @throws Error on network failure or a non-JSON body. {@link HttpError} (with `.status`) on a
   *   non-2xx response.
   */
  protected async getJson<T>(url: string, noun: string, options: { timeoutMs?: number } = {}): Promise<T> {
    const { body } = await this.getJsonWithHeaders<T>(url, noun, options);
    return body;
  }

  /**
   * Like {@link getJson}, but also returns the response headers — for endpoints (e.g.
   * searchLogs) that expose metadata like pagination totals via X-Total-Count/etc. headers
   * rather than the response body. Sends no `X-API-Key` header when the service has no key
   * (only `HelpCenterDocsService` and `ModelCatalogService`, whose reads are open, can be constructed without one).
   *
   * @param options.timeoutMs Overrides `requestTimeoutMs` for this one request.
   * @throws Error on network failure or a non-JSON body. {@link HttpError} (with `.status`) on a
   *   non-2xx response.
   */
  protected async getJsonWithHeaders<T>(
    url: string,
    noun: string,
    options: { timeoutMs?: number } = {}
  ): Promise<{ body: T; headers: Headers }> {
    const { text, headers } = await this.fetchWithHeaders(
      url,
      {
        method: 'GET',
        headers: { Accept: 'application/json', ...(this.apiKey ? { 'X-API-Key': this.apiKey } : {}) },
        ...(options.timeoutMs !== undefined && { signal: timeoutSignal(options.timeoutMs) })
      },
      `${noun} request failed`
    );

    return { body: this.parseJsonObject<T>(text, noun), headers };
  }

  /**
   * Like {@link getJsonWithHeaders}, for list endpoints that render a bare JSON array on the wire
   * (pagination rides in the headers). A reply that parses but is not an array — e.g. an error
   * envelope object — would otherwise be handed to callers typed as `T[]` and then trip over
   * `.length`/`.map` far from here.
   *
   * @throws Error on network failure, a non-JSON body, or a JSON body that is not an array
   *   (`"<noun> response was not a JSON array: <excerpt>"`; a `null` or scalar body is reported by
   *   {@link parseJsonObject} as `"... was not a JSON object: ..."`). {@link HttpError} (with `.status`) on a non-2xx
   *   response.
   */
  protected async getJsonArrayWithHeaders<T>(
    url: string,
    noun: string,
    options: { timeoutMs?: number } = {}
  ): Promise<{ body: T[]; headers: Headers }> {
    const { body, headers } = await this.getJsonWithHeaders<unknown>(url, noun, options);
    if (!Array.isArray(body)) {
      throw new Error(`${noun} response was not a JSON array: ${this.excerpt(JSON.stringify(body))}`);
    }
    return { body, headers };
  }

  /**
   * JSON-parse a response body that must be an object or array.
   *
   * @throws Error `"<noun> response was not valid JSON: ..."` or `"... was not a JSON object: ..."`.
   */
  protected parseJsonObject<T>(text: string, noun: string): T {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error(`${noun} response was not valid JSON: ${this.excerpt(text)}`);
    }
    // Callers dereference the result (`body.data`, `body.pagination`, ...); `null` or a bare
    // scalar would otherwise surface as an unrelated TypeError far from here.
    if (parsed === null || typeof parsed !== 'object') {
      throw new Error(`${noun} response was not a JSON object: ${this.excerpt(text)}`);
    }
    return parsed as T;
  }

  /**
   * Send `body` as JSON with the private key and parse the JSON object that comes back — the shared
   * write-path for the throwing (non-`sendRequest`) POST/PUT/PATCH methods.
   *
   * @param noun Capitalized noun for error messages, e.g. `"Workload"`.
   * @returns The parsed body and the HTTP status (e.g. to tell a 201 from a 200).
   * @throws Error on network failure or a non-JSON body. {@link HttpError} (with `.status`) on a
   *   non-2xx response.
   */
  protected async sendJson<T>(
    url: string,
    method: 'POST' | 'PUT' | 'PATCH',
    body: Record<string, unknown>,
    noun: string
  ): Promise<{ record: T; status: number }> {
    const { text, status } = await this.sendJsonText(url, method, JSON.stringify(body), noun);
    return { record: this.parseJsonObject<T>(text, noun), status };
  }

  /**
   * {@link sendJson} for a body that is already serialized, returning the response text unparsed.
   *
   * @throws Error on network failure. {@link HttpError} (with `.status`) on a non-2xx response.
   */
  protected async sendJsonText(
    url: string,
    method: 'POST' | 'PUT' | 'PATCH',
    body: string,
    noun: string
  ): Promise<{ text: string; status: number }> {
    const { text, status } = await this.fetchWithHeaders(
      url,
      {
        method,
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'X-API-Key': this.apiKey },
        body
      },
      `${noun} request failed`
    );
    return { text, status };
  }

  /**
   * `PUT ${apiEndpoint}/by_key/<key>` with a JSON body — the shared write-path for the workload and
   * template upserts (private key only). Returns the parsed record and whether the server created
   * it (201) rather than updated it (200), or `null` on a dry run (after validating `key`, so a dry
   * run still rejects what a live run would).
   *
   * @param noun Capitalized noun for error messages, e.g. `"Workload"`.
   * @throws Error on an invalid key (see {@link buildByKeyUrl}), network failure or a non-JSON
   *   body. {@link HttpError} (with `.status`) on a non-2xx response.
   */
  protected async putByKey<T>(
    key: unknown,
    body: Record<string, unknown>,
    noun: string
  ): Promise<{ record: T; created: boolean } | null> {
    const url = this.buildByKeyUrl(key, `${noun} upsert`);

    if (this.dryRun) {
      this.log(`🚫 DRY RUN: Skipping ${noun.toLowerCase()} upsert for key "${String(key)}"`);
      return null;
    }

    const { record, status } = await this.sendJson<T>(url, 'PUT', body, noun);
    return { record, created: status === 201 };
  }

  /**
   * `${apiEndpoint}/by_key/<key>` for the glob `by_key/*key` routes. Each `/`-separated segment is
   * percent-encoded on its own and rejoined with a literal `/` (`Parser#call/squish:L2` →
   * `Parser%23call/squish%3AL2`). Blank keys and empty/`.`/`..` segments are rejected up front,
   * since URL parsing would resolve them away and silently retarget the request.
   *
   * @param context Prefixes the thrown message, e.g. `"Workload upsert"`.
   * @throws Error if `key` is not a usable key.
   */
  protected buildByKeyUrl(key: unknown, context: string): string {
    if (typeof key !== 'string') {
      throw new Error(`${context}: key must be a non-empty string`);
    }
    // keyProblem covers blank keys and empty segments (leading/trailing/doubled "/"); "." and ".."
    // are valid declared keys but would be resolved away by URL parsing in the by_key path.
    const problem = keyProblem(key);
    if (problem) {
      throw new Error(`${context}: key ${problem} (got: "${key}")`);
    }
    const segments = key.split('/');
    if (segments.some((segment) => segment === '.' || segment === '..')) {
      throw new Error(`${context}: key must not contain "." or ".." path segments (got: "${key}")`);
    }
    return `${this.apiEndpoint}/by_key/${segments.map(encodeURIComponent).join('/')}`;
  }

  /**
   * Build `${this.apiEndpoint}/${id}` as a `URL` for a single-resource GET, guarding against
   * inputs that WHATWG `URL` parsing would resolve away rather than treat as a path segment:
   * blank/whitespace-only strings, and dot-segments (`.`/`..`) — `encodeURIComponent` doesn't
   * escape `.`, so `new URL(...)` still collapses them, silently retargeting the request to this
   * resource's own `index` route (or, for `..`, an unrelated path entirely) instead of 404ing.
   * Verifies the built URL's `pathname` still ends with the exact encoded `id` to catch both.
   *
   * @param errorMessage Thrown verbatim on a rejected `id`, e.g.
   *   `"getFeedback: id must be a non-empty string"`, so each caller keeps its own wording.
   * @throws Error if `id` is blank, not a string, or resolves away via dot-segments.
   */
  protected buildResourceUrl(id: string, errorMessage: string): URL {
    if (typeof id !== 'string' || id.trim() === '') {
      throw new Error(errorMessage);
    }
    const encodedId = encodeURIComponent(id);
    const url = new URL(`${this.apiEndpoint}/${encodedId}`);
    if (!url.pathname.endsWith(`/${encodedId}`)) {
      throw new Error(errorMessage);
    }
    return url;
  }

  /** Set every defined value of `params` on `url`'s query string; `undefined` is omitted, `false` is sent. */
  protected setQueryParams(url: URL, params: Record<string, string | number | boolean | undefined>): void {
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined) {
        url.searchParams.set(key, String(value));
      }
    }
  }

  /**
   * Serialise a `since`/`until` bound for the wire. A `Date` becomes ISO8601 UTC (`...Z`); a string
   * is passed through for the server to validate, so a `+hh:mm` offset is left to
   * `URLSearchParams` to encode as `%2B` rather than arriving as a space and a 422.
   *
   * @throws Error if `value` is an invalid `Date`.
   */
  protected toTimestampParam(value: Date | string | undefined, name: string): string | undefined {
    if (value instanceof Date) {
      if (Number.isNaN(value.getTime())) {
        throw new Error(`${name} must be a valid Date or an ISO8601 string`);
      }
      return value.toISOString();
    }
    return value;
  }

  /**
   * Build a {@link Pagination} from the `X-Page`/`X-Per-Page`/`X-Total-Count`/`X-Total-Pages`
   * response headers the paginated v2 list endpoints set, for endpoints that render a bare array
   * on the wire and carry pagination in headers rather than a body envelope — currently
   * `LoggingService#searchLogs`, `TemplateService#searchTemplates`, `StepTemplateService#listStepTemplates`,
   * `ClientFileService#listClientFiles`, `HelpCenterDocsService#searchHelpArticles`,
   * `ExperimentService#listExperiments`, `OptimizationService#listOptimizations` and
   * `ApprenticeComparisonService#getApprenticeComparison`.
   *
   * `/llm_request_templates` always sends these headers. `/llm_request_logs` sends `X-Total-Count`/
   * `X-Total-Pages` only when the caller opts in with `include_total`, so the header-less branches
   * below derive a defensible result from `items`/`params` instead of falsely reporting zero.
   *
   * @param items The page of results actually returned, used as evidence for the fallbacks below.
   * @param params The caller's requested `page`/`per`, used only as fallback values.
   */
  protected paginationFromHeaders(
    headers: Headers,
    items: readonly unknown[],
    params: { page?: number; per?: number }
  ): Pagination {
    // DEFAULT_PER_PAGE/MAX_PER_PAGE on the v2 list controllers (25/100 on both
    // /llm_request_logs and /llm_request_templates) — mirrored here only for the fallback below;
    // once X-Total-Count is present, the server's real values are used directly instead.
    const DEFAULT_PER_PAGE = 25;
    const MAX_PER_PAGE = 100;

    // Math.trunc (not Math.floor) on `per` to match how the server coerces it — `per_page` does
    // `(params[:per] || params[:per_page]).to_i`, and Ruby's String#to_i truncates toward zero
    // (e.g. "-5.5" -> -5, not -6). `page` gets no equivalent server-side coercion — will_paginate
    // raises on a non-positive/non-integer page rather than clamping it — so `requestedPage` below
    // is truncated/clamped purely to keep this SDK's own fallback `Pagination` object sane, not to
    // mirror server behavior. `params.page`/`params.per` are typed `number`, so a caller-supplied
    // `NaN` is type-legal; `Math.max(1, NaN)` is `NaN`, not `1`, so that's guarded explicitly
    // rather than relying on the clamp.
    const truncatedPage = Math.trunc(params.page ?? 1);
    const requestedPage = Number.isFinite(truncatedPage) ? Math.max(1, truncatedPage) : 1;
    const truncatedPer = Math.trunc(params.per ?? 0);
    const requestedPer = truncatedPer > 0 ? Math.min(truncatedPer, MAX_PER_PAGE) : DEFAULT_PER_PAGE;
    const hasTotalCount = headers.get('x-total-count') !== null;

    const currentPage = Math.max(1, parseHeaderInt(headers.get('x-page'), requestedPage));
    const perPage = parseHeaderInt(headers.get('x-per-page'), requestedPer);

    let totalCount: number;
    let totalPages: number;
    let hasNextPage: boolean;
    let hasPrevPage: boolean;

    if (hasTotalCount) {
      totalCount = parseHeaderInt(headers.get('x-total-count'), items.length);
      // Fall back to a value derived from totalCount (not e.g. currentPage) if X-Total-Pages is
      // itself missing/malformed — a fallback unrelated to the real count could under-report the
      // page count and truncate a caller's pagination loop, exactly what totalCount's own
      // fallback (items.length above) exists to avoid on the sibling header.
      totalPages = parseHeaderInt(
        headers.get('x-total-pages'),
        perPage > 0 ? Math.ceil(totalCount / perPage) : (totalCount > 0 ? 1 : 0)
      );
      hasNextPage = currentPage < totalPages;
      // These backends paginate via will_paginate (not Kaminari — ActiveRecord::Relation#page is
      // will_paginate's; Kaminari is only used elsewhere, on plain arrays), whose `previous_page`
      // has no out-of-range check: `current_page > 1 ? ... : nil`. Match that exactly (no
      // `&& currentPage <= totalPages` guard) for genuine parity with searchFeedback's
      // `previous_page.present?`, rather than inventing stricter semantics no backend here
      // actually implements.
      hasPrevPage = currentPage > 1;
    } else if (items.length > 0) {
      // Rather than let a missing/malformed header silently report total_count: 0 alongside a
      // non-empty page, total_count/total_pages fall back to a lower-bound estimate: every prior
      // page assumed full, plus this page's actual result count. This bound is sound specifically
      // *because* `items` is non-empty — offset-based pagination (`OFFSET (page-1)*per LIMIT per`)
      // can only return rows if that many preceding rows exist, so a real result at `currentPage`
      // proves at least `(currentPage - 1) * perPage` prior rows exist regardless of how large
      // `currentPage` is. It's still only ever a lower bound though — NOT reliable enough to
      // derive has_next_page/has_prev_page from (a full page doesn't prove there's nothing beyond
      // it), so has_next_page is derived independently: a full page implies there may be more.
      totalCount = perPage > 0 ? (currentPage - 1) * perPage + items.length : items.length;
      totalPages = perPage > 0 ? Math.ceil(totalCount / perPage) : currentPage;
      hasNextPage = perPage > 0 && items.length >= perPage;
      hasPrevPage = currentPage > 1;
    } else {
      // An EMPTY page proves the opposite of a non-empty one: it means `currentPage` is at or past
      // the end (or the search matched nothing at all), not that `(currentPage - 1) * perPage`
      // prior rows exist — extrapolating from `currentPage` here would fabricate a total governed
      // entirely by whatever `page` the caller happened to pass (e.g. `page: 1000000` -> a
      // fictitious ~25M-row total). With no evidence of how many real rows exist, report what we
      // can actually confirm: none, on this page.
      totalCount = 0;
      totalPages = 0;
      hasNextPage = false;
      // Still page-relative, not result-relative: a caller can always step back toward page 1
      // regardless of whether this specific page happened to come back empty.
      hasPrevPage = currentPage > 1;
    }

    return {
      current_page: currentPage,
      per_page: perPage,
      total_count: totalCount,
      total_pages: totalPages,
      has_next_page: hasNextPage,
      has_prev_page: hasPrevPage
    };
  }

  protected log(...args: any[]): void {
    if (!this.silent) {
      console.log(...args);
    }
  }

  /** `console.warn` with the SDK's prefix, unless `silent`. */
  protected warn(message: string): void {
    if (!this.silent) {
      console.warn(`[coolhand-node] ⚠️ ${message}`);
    }
  }

  protected logSeparator(): void {
    if (!this.silent) {
      console.log('═'.repeat(60));
    }
  }

  public getApiEndpoint(): string {
    return this.apiEndpoint;
  }
}