import { PassThrough } from 'stream';
import type { IncomingMessage, ClientRequest } from 'http';
import { CoolhandCallData, CoolhandRequestOptions, CoolhandMatchedPattern } from '../types';
import { PatternMatchingService } from './PatternMatchingService.js';
import { decompressBuffer, MAX_DECOMPRESSED_BYTES } from '../utils/decompress.js';
import { globalCaptureBudget } from '../utils/capture-budget.js';
import { CappedBuffer, truncationMessage } from '../utils/capped-buffer.js';
import { createDeferredBodyCapture } from '../utils/deferred-body-capture.js';
import { isNonInferenceURL } from '../non-inference-filter.js';
import { createResponseTee } from '../utils/tee-response.js';
import { teeResponseForCapture } from '../utils/capped-fetch-body.js';
import { normalizeRequestArgs } from '../utils/normalize-request-args.js';
import { patchResponseEmit } from '../utils/response-interceptor.js';
import { computeSelfEndpoint, isSelfOrExcluded, SelfEndpoint } from '../utils/self-endpoint.js';
import { buildRequestURL } from '../utils/build-url.js';
import { getFetchURL, getFetchMethod, getFetchHeaders, getFetchRequestBody } from '../utils/fetch-request-helpers.js';
import { extractRequestHostname } from '../utils/extract-hostname.js';
import { formatErrorMessage } from '../utils/format-error.js';
import { captureRequestChunk, captureRequestBodyInBackground, parseAndSanitizeBody, recordCapturedResponse } from '../utils/request-capture.js';
import { startTimer } from '../utils/duration.js';
import { getState } from '../utils/global-state.js';
import { createRequireBase } from '../utils/require-base.js';
import { snapshotDeclared } from '../utils/declared-context.js';

type OriginalRequestFn = typeof import('http').request | typeof import('https').request;

// Node.js http/https modules — loaded via createRequire rather than a static
// `import * as https from 'https'`. tsup's CJS output compiles a static import to
// `__toESM(require("https"))`, whose __copyProps helper defines properties without
// `configurable: true` (defaults to false), so the Object.defineProperty patching
// below would silently no-op. createRequire returns the real, mutable CJS module
// object instead. See global-monitor.ts's loadNodeModulesSync for the sibling fix
// (issue #25) this mirrors — the synchronous half only, since setupMonitoring()
// below is called synchronously from Coolhand's constructor and has no async path.
let https: any = null;
let http: any = null;

let _createRequire: ((id: string) => any) | null = null;
try { _createRequire = (require as any)('module').createRequire; } catch { /* not available in native ESM */ }

// Tries createRequire first, then `process.getBuiltinModule` (Node 20.16+ / 22.3+) — the only
// synchronous route in native ESM, which has no `require`. Both return the real, mutable CJS module
// objects. Mirrors getNodeBuiltin in PatternMatchingService.
const tryLoadNodeModules = (load: () => [any, any]): boolean => {
  try {
    const [httpsModule, httpModule] = load();
    // Commit only when both resolved, so a failure never leaves one module set without the other.
    if (!httpsModule || !httpModule) { return false; }
    https = httpsModule;
    http = httpModule;
    return true;
  } catch {
    return false; // let the caller try the next strategy
  }
};

const loadNodeModules = (): boolean => {
  const createReq = _createRequire;
  if (createReq) {
    const viaRequire = tryLoadNodeModules(() => {
      const req = createReq(createRequireBase());
      return [req('https'), req('http')];
    });
    if (viaRequire) { return true; }
  }
  const getBuiltinModule = (process as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule;
  if (typeof getBuiltinModule !== 'function') { return false; }
  return tryLoadNodeModules(() => [getBuiltinModule.call(process, 'https'), getBuiltinModule.call(process, 'http')]);
};

// Stored on globalThis, not a class-static field — a plain static would only be shared within a
// single loaded copy of this module. If the host's dependency graph pulls in coolhand-node via
// both `require()` and `import` (or two transitive deps resolve different build variants), each
// gets its own module instance with its own class definition, and a class-static field can't see
// across that boundary — two instances could each believe they're the sole owner and both patch
// the shared https/http/fetch globals, double-logging every request. globalThis is shared
// process-wide regardless of module instance, matching global-monitor.ts's identical rationale
// for storing its own state there instead of module-level variables.
const ACTIVE_OWNER_KEY = '__coolhand_node_request_monitoring_active_owner_v1__';

/** Reads the current process-wide active owner — exported for use in tests only. */
export function _getActiveOwner(): RequestMonitoringService | null {
  return (globalThis as any)[ACTIVE_OWNER_KEY] ?? null;
}

function setActiveOwner(owner: RequestMonitoringService): void {
  (globalThis as any)[ACTIVE_OWNER_KEY] = owner;
}

/** Clears the active-owner singleton — for use in tests only. */
export function _resetActiveOwner(): void {
  delete (globalThis as any)[ACTIVE_OWNER_KEY];
  // The http/https/fetch patch flags live in the shared global state (see CoolhandGlobalState);
  // tests that restore the real modules between cases need them cleared along with the owner.
  const state = getState();
  state.httpPatched = false;
  state.fetchPatched = false;
}

export class RequestMonitoringService {
  private callCounter: number = 0;
  private interceptedCalls: number = 0;
  private silent: boolean;
  private patternMatchingService: PatternMatchingService;
  public excludeApiPatterns: string[] = [];
  private selfEndpoint: SelfEndpoint | null = null;

  constructor(
    patternMatchingService: PatternMatchingService,
    silent: boolean = true
  ) {
    this.patternMatchingService = patternMatchingService;
    this.silent = silent;
  }

  public setupMonitoring(): void {
    const owner = _getActiveOwner();

    if (owner === null) {
      setActiveOwner(this);

      const state = getState();
      if (state.httpPatched) {
        // Auto-monitor (or another copy of this SDK) already wrapped http/https — wrapping again
        // would log every request twice and hold two tees / 2 x 50 MB buffers per response.
        // Gated on `silent` like the fetch skip below: `new Coolhand()` always lands here when
        // auto-monitor is also loaded, so warning regardless of `silent` would be noise for every
        // default (silent) construction.
        if (!this.silent) {
          console.warn(
            '⚠️  Coolhand: http/https interception is already active in this process (auto-monitor or another ' +
            'Coolhand copy), so this instance did not patch it again. Requests are logged by the existing ' +
            "interceptor — this instance's excludeApiPatterns, baseUrl and apiKey are NOT used for automatic interception."
          );
        }
      } else if (loadNodeModules()) {
        state.httpPatched = true;

        // Patch HTTPS
        this.patchHTTPS();

        // Patch HTTP (some libraries might use HTTP with upgrade)
        this.patchHTTP();
      } else if (!this.silent) {
        console.warn(
          '⚠️  Node.js HTTP modules not available - HTTP/HTTPS interception disabled (fetch() interception still active). ' +
          'In native ESM this needs Node 20.16+ / 22.3+; on older Node use initializeGlobalMonitoring() or the CommonJS build.'
        );
      }

      // Patch fetch if available (Node 18+)
      if (state.fetchPatched) {
        this.log('🔄 fetch already patched by another Coolhand layer, skipping');
      } else {
        this.patchFetch();
      }
    } else if (owner !== this) {
      // Only one Coolhand instance's patches are ever live per process — the http/https/fetch
      // replacements install once and close over whichever instance called setupMonitoring()
      // first. Without this warning, a second instance's excludeApiPatterns/baseUrl/apiKey are
      // silently never consulted, with no signal to the developer that it didn't work.
      console.warn(
        '⚠️  Coolhand: this instance was NOT able to start monitoring outbound requests. ' +
        'Another Coolhand instance already owns HTTP/HTTPS/fetch interception in this process — ' +
        "only one instance's configuration (excludeApiPatterns, baseUrl, apiKey) is ever active " +
        "per process. This instance's excludeApiPatterns and logging destination will NOT be " +
        'used for automatic interception. Construct only one Coolhand instance per process, or ' +
        "use a single instance's excludeApiPatterns to control which traffic is logged."
      );
    }
    // owner === this: a re-entrant call on the instance that already owns the live patches —
    // a harmless no-op.

    // Debug: Log when any request happens
    this.log('📡 Monitoring all outbound requests...');
  }

  private patchHTTPS(): void {
    const originalRequest = https.request;
    const originalGet = https.get;
    const monitor = this;

    try {
      const requestDescriptor = Object.getOwnPropertyDescriptor(https, 'request');
      if (!requestDescriptor || requestDescriptor.configurable !== false) {
        Object.defineProperty(https, 'request', {
          value: function(
            urlOrOptions: CoolhandRequestOptions | string | URL,
            optionsOrCallback?: CoolhandRequestOptions | ((res: IncomingMessage) => void),
            extraCallback?: (res: IncomingMessage) => void
          ) {
            const { options, callback } = normalizeRequestArgs(urlOrOptions, optionsOrCallback, extraCallback);
            monitor.debugRequest('HTTPS REQUEST', options);

            // Check if this matches any API pattern
            const matchedPattern = monitor.patternMatchingService.matchesAPIPatternSync(options);

            if (matchedPattern) {
              const targetUrl = monitor.buildURL(options, 'https');
              if (monitor.isSelfOrExcludedURL(targetUrl)) {
                return originalRequest.call(this, options as any, callback as any);
              }
              const method = typeof options === 'object' && 'method' in options ? (options as any).method || 'GET' : 'GET';
              if (isNonInferenceURL(targetUrl, method)) {
                return originalRequest.call(this, options as any, callback as any);
              }
              monitor.log(`🎯 INTERCEPTING ${matchedPattern.pattern.name} HTTPS call`);
              return monitor.interceptRequest(originalRequest, options, callback, 'https', matchedPattern);
            }

            return originalRequest.call(this, options as any, callback as any);
          },
          writable: true,
          configurable: true
        });
      } else {
        console.warn('⚠️  Could not patch https.request: property is non-configurable');
      }
    } catch {
      // Silently ignore if we can't patch
      monitor.log('Warning: Could not patch https.request');
    }

    try {
      const getDescriptor = Object.getOwnPropertyDescriptor(https, 'get');
      if (!getDescriptor || getDescriptor.configurable !== false) {
        Object.defineProperty(https, 'get', {
          value: function(
            urlOrOptions: CoolhandRequestOptions | string | URL,
            optionsOrCallback?: CoolhandRequestOptions | ((res: IncomingMessage) => void),
            extraCallback?: (res: IncomingMessage) => void
          ) {
            const { options, callback } = normalizeRequestArgs(urlOrOptions, optionsOrCallback, extraCallback);
            monitor.debugRequest('HTTPS GET', options);
            const matchedPattern = monitor.patternMatchingService.matchesAPIPatternSync(options);

            if (matchedPattern) {
              const targetUrl = monitor.buildURL(options, 'https');
              if (monitor.isSelfOrExcludedURL(targetUrl)) {
                return originalGet.call(this, options as any, callback as any);
              }
              if (isNonInferenceURL(targetUrl, 'GET')) {
                return originalGet.call(this, options as any, callback as any);
              }
              monitor.log(`🎯 INTERCEPTING ${matchedPattern.pattern.name} HTTPS GET`);
              return monitor.interceptRequest(originalGet, options, callback, 'https', matchedPattern);
            }

            return originalGet.call(this, options as any, callback as any);
          },
          writable: true,
          configurable: true
        });
      } else {
        console.warn('⚠️  Could not patch https.get: property is non-configurable');
      }
    } catch {
      // Silently ignore if we can't patch
      monitor.log('Warning: Could not patch https.get');
    }
  }

  private patchHTTP(): void {
    const originalRequest = http.request;
    const originalGet = http.get;
    const monitor = this;

    try {
      const requestDescriptor = Object.getOwnPropertyDescriptor(http, 'request');
      if (!requestDescriptor || requestDescriptor.configurable !== false) {
        Object.defineProperty(http, 'request', {
          value: function(
            urlOrOptions: CoolhandRequestOptions | string | URL,
            optionsOrCallback?: CoolhandRequestOptions | ((res: IncomingMessage) => void),
            extraCallback?: (res: IncomingMessage) => void
          ) {
            const { options, callback } = normalizeRequestArgs(urlOrOptions, optionsOrCallback, extraCallback);
            monitor.debugRequest('HTTP REQUEST', options);
            const matchedPattern = monitor.patternMatchingService.matchesAPIPatternSync(options);

            if (matchedPattern) {
              const targetUrl = monitor.buildURL(options, 'http');
              if (monitor.isSelfOrExcludedURL(targetUrl)) {
                return originalRequest.call(this, options as any, callback as any);
              }
              const method = typeof options === 'object' && 'method' in options ? (options as any).method || 'GET' : 'GET';
              if (isNonInferenceURL(targetUrl, method)) {
                return originalRequest.call(this, options as any, callback as any);
              }
              monitor.log(`🎯 INTERCEPTING ${matchedPattern.pattern.name} HTTP call`);
              return monitor.interceptRequest(originalRequest, options, callback, 'http', matchedPattern);
            }

            return originalRequest.call(this, options as any, callback as any);
          },
          writable: true,
          configurable: true
        });
      } else {
        console.warn('⚠️  Could not patch http.request: property is non-configurable');
      }
    } catch {
      // Silently ignore if we can't patch
      monitor.log('Warning: Could not patch http.request');
    }

    try {
      const getDescriptor = Object.getOwnPropertyDescriptor(http, 'get');
      if (!getDescriptor || getDescriptor.configurable !== false) {
        Object.defineProperty(http, 'get', {
          value: function(
            urlOrOptions: CoolhandRequestOptions | string | URL,
            optionsOrCallback?: CoolhandRequestOptions | ((res: IncomingMessage) => void),
            extraCallback?: (res: IncomingMessage) => void
          ) {
            const { options, callback } = normalizeRequestArgs(urlOrOptions, optionsOrCallback, extraCallback);
            monitor.debugRequest('HTTP GET', options);
            const matchedPattern = monitor.patternMatchingService.matchesAPIPatternSync(options);

            if (matchedPattern) {
              const targetUrl = monitor.buildURL(options, 'http');
              if (monitor.isSelfOrExcludedURL(targetUrl)) {
                return originalGet.call(this, options as any, callback as any);
              }
              if (isNonInferenceURL(targetUrl, 'GET')) {
                return originalGet.call(this, options as any, callback as any);
              }
              monitor.log(`🎯 INTERCEPTING ${matchedPattern.pattern.name} HTTP GET`);
              return monitor.interceptRequest(originalGet, options, callback, 'http', matchedPattern);
            }

            return originalGet.call(this, options as any, callback as any);
          },
          writable: true,
          configurable: true
        });
      } else {
        console.warn('⚠️  Could not patch http.get: property is non-configurable');
      }
    } catch {
      // Silently ignore if we can't patch
      monitor.log('Warning: Could not patch http.get');
    }
  }

  private patchFetch(): void {
    if (typeof globalThis.fetch === 'function') {
      getState().fetchPatched = true;
      const originalFetch = globalThis.fetch;
      const monitor = this;

      globalThis.fetch = async function(url: string | URL | Request, rawOptions?: RequestInit | null) {
        // `fetch(url, null)` is valid per the Fetch spec (null init behaves like {}), but a default
        // parameter only covers `undefined`.
        const options = rawOptions ?? {};
        // getFetchURL/getFetchMethod handle both fetch() calling conventions — `fetch(url, init)`
        // and `fetch(new Request(...))` — the latter of which `url.toString()` alone would render
        // as the useless "[object Request]" (Request doesn't override toString, unlike URL),
        // silently failing every pattern match below instead of throwing.
        const urlStr = getFetchURL(url);

        monitor.debugRequest('FETCH', { url: urlStr, ...options });

        const matchedPattern = monitor.patternMatchingService.matchesAPIPatternFromURL(urlStr);

        if (matchedPattern) {
          if (monitor.isSelfOrExcludedURL(urlStr)) {
            return originalFetch.call(this, url, options);
          }
          const method = getFetchMethod(url, options);
          if (isNonInferenceURL(urlStr, method)) {
            return originalFetch.call(this, url, options);
          }
          monitor.log(`🎯 INTERCEPTING ${matchedPattern.pattern.name} FETCH call`);
          return monitor.interceptFetch(originalFetch, url, options, matchedPattern);
        }

        return originalFetch.call(this, url, options);
      };
    }
  }

  private interceptRequest(
    originalRequest: OriginalRequestFn,
    options: CoolhandRequestOptions | string | URL,
    callback?: (res: IncomingMessage) => void,
    protocol: 'https' | 'http' = 'https',
    matchedPattern?: CoolhandMatchedPattern
  ): ClientRequest {
    this.interceptedCalls++;
    const elapsedMs = startTimer();

    const url = this.buildURL(options, protocol);

    let callData: CoolhandCallData;
    try {
      callData = {
        id: this.interceptedCalls,
        timestamp: new Date().toISOString(),
        method: typeof options === 'object' && 'method' in options ? options.method || 'GET' : 'GET',
        url: this.patternMatchingService.sanitizeURL(url),
        headers: this.patternMatchingService.sanitizeHeaders(
          typeof options === 'object' && 'headers' in options ? options.headers || {} : {},
          matchedPattern?.pattern
        ),
        request_body: null,
        response_body: null,
        response_headers: null,
        status_code: null,
        protocol: protocol
      };
      // Snapshot now, synchronously: the log is sent from a later async context (see declared-context.ts).
      snapshotDeclared(callData);
    } catch (err) {
      // Building the (sanitized) log record must never stop the host's own request from being made.
      this.log(`⚠️ Could not prepare capture; not intercepting this request: ${formatErrorMessage(err)}`);
      return originalRequest(options as any, callback as any);
    }

    this.log(`📞 Starting API call #${callData.id} to ${callData.url}`);

    const requestBuffer = new CappedBuffer(MAX_DECOMPRESSED_BYTES, (reason) => {
      this.log(truncationMessage('Request body', callData.id, MAX_DECOMPRESSED_BYTES, reason));
    }, globalCaptureBudget);

    // Parsing + sanitizing a large body is expensive, so it runs after the host's send (see req.end
    // below) and is flushed before logging, so the logged body is always the sanitized one.
    const requestBodyCapture = createDeferredBodyCapture(
      requestBuffer,
      (parsed) => this.patternMatchingService.sanitizeBody(parsed),
      (body) => { callData.request_body = body; },
      (err) => this.log(`⚠️ Request body capture failed for call #${callData.id}: ${formatErrorMessage(err)}`)
    );

    // No callback passed here — patchResponseEmit below substitutes the delivered response for
    // every 'response' listener uniformly, whether registered via a callback passed to
    // .request()/.get() (re-registered below) or via req.on('response', ...) by host code. Passing
    // a callback to originalRequest would make Node deliver the *raw* res to it directly, bypassing
    // the substitution and reopening the starvation bug for that calling convention.
    const req = originalRequest(options as any);

    let responseSeen = false;
    patchResponseEmit(req, (res: IncomingMessage): IncomingMessage => {
      this.log(`📥 Response received for call #${callData.id}, status: ${res.statusCode}`);
      responseSeen = true;

      const responseBuffer = new CappedBuffer(MAX_DECOMPRESSED_BYTES, (reason) => {
        this.log(truncationMessage('Response body', callData.id, MAX_DECOMPRESSED_BYTES, reason));
      }, globalCaptureBudget);

      // See createResponseTee: hands listeners an independent stream so the interceptor's own
      // capture below can't starve a host callback that consumes `res` asynchronously.
      // req.listenerCount('response') reflects both calling conventions at this point (the
      // re-registered callback and/or any req.on('response', ...) a host attached directly) — an
      // unread tee must never be constructed, since createResponseTee's backpressure guard only
      // activates once *something* reads it.
      const hostStream = req.listenerCount('response') > 0
        ? createResponseTee(res, PassThrough, MAX_DECOMPRESSED_BYTES, () => {
            this.log(`⚠️ Host response stream for call #${callData.id} exceeded ${MAX_DECOMPRESSED_BYTES} bytes; destroying host copy`);
          })
        : null;

      res.on('data', (chunk: any) => {
        responseBuffer.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });

      // Completes the call exactly once, whichever of 'end' / 'aborted' / 'close' arrives first — an
      // aborted or destroyed response never emits 'end', so without the other two triggers it
      // would never be logged. Only 'end' is a completed stream.
      let finalized = false;
      const finalize = async (ended: boolean): Promise<void> => {
        if (finalized) { return; }
        finalized = true;
        callData.duration_ms = elapsedMs();
        if (!ended) { callData.stream_incomplete = true; }
        requestBodyCapture.flush();
        try {
          try {
            const rawBuffer = responseBuffer.concat();
            const contentEncoding = res.headers?.['content-encoding'];
            const responseBody = await decompressBuffer(rawBuffer, contentEncoding, this.log.bind(this), !ended, responseBuffer.isTruncated);
            callData.response_body = parseAndSanitizeBody(
              responseBody,
              (body) => this.patternMatchingService.sanitizeBody(body),
              (err) => this.log(`⚠️ Response body sanitize failed for call #${callData.id}: ${formatErrorMessage(err)}`)
            );
          } catch (err: any) {
            this.log(`⚠️ Response body capture failed for call #${callData.id}: ${err?.message}`);
            callData.response_body = null;
          } finally {
            // The raw bytes have been decoded (or abandoned); give the capture budget back.
            responseBuffer.release();
          }
          callData.response_headers = this.patternMatchingService.sanitizeHeaders(res.headers, matchedPattern?.pattern);
          callData.status_code = res.statusCode || null;

          // Emit event for the logging service to handle
          this.onRequestComplete(callData, matchedPattern);
        } catch (err) {
          this.log(`⚠️ Could not complete call #${callData.id}: ${formatErrorMessage(err)}`);
        }
      };

      res.on('end', () => finalize(true));
      res.on('aborted', () => finalize(false));
      res.on('close', () => finalize(false));

      // hostStream is duck-typed to match http.IncomingMessage at runtime (see createResponseTee).
      return (hostStream as unknown as IncomingMessage) || res;
    }, () => {
      // req.emit couldn't be patched (e.g. another library already made it non-writable) — the
      // capture pipeline above will never run for this request. Surface that instead of silently
      // dropping the log entry with no signal at all.
      this.log(`⚠️ Could not intercept response for call #${callData.id}; this request will not be captured/logged`);
    });

    // Node's http.request(options, callback) is sugar for `req.once('response', callback)` — since
    // we withheld callback from originalRequest above, register the equivalent ourselves so it goes
    // through patchResponseEmit's substitution like any other 'response' listener.
    if (callback) { req.once('response', callback); }

    // Intercept request body
    const originalWrite = req.write.bind(req);
    const originalEnd = req.end.bind(req);

    // Capture is best-effort and always runs *before* forwarding the original arguments untouched:
    // nothing here may throw into, delay, or alter the host's own write/end. `req.end(callback)`
    // and `req.end(chunk, callback)` are valid Node signatures — captureRequestChunk ignores
    // non-chunk arguments instead of trying to buffer them.
    const onCaptureError = (err: unknown) => {
      this.log(`⚠️ Request body capture failed for call #${callData.id}: ${formatErrorMessage(err)}`);
    };

    req.write = function(chunk: any, encoding?: any, callback?: any) {
      captureRequestChunk(requestBuffer, chunk, encoding, onCaptureError);
      return originalWrite(chunk, encoding, callback);
    };

    req.end = ((chunk?: any, encoding?: any, callback?: any) => {
      captureRequestChunk(requestBuffer, chunk, encoding, onCaptureError);
      // Send first; capture the body afterwards so it can't delay the host's request.
      const result = originalEnd(chunk, encoding, callback);
      requestBodyCapture.schedule();
      this.log(`📤 Request complete for call #${callData.id}`);
      return result;
    }).bind(this);

    // A request that ends (error, abort, timeout) without any response never reaches finalize(), so drop its
    // request body here; otherwise it would hold capture budget until garbage collection.
    req.on('close', () => { if (!responseSeen) { requestBodyCapture.discard(); } });

    req.on('error', (err) => {
      this.log(`❌ Request error for call #${callData.id}:`, err.message);
      // Adding this listener must not change what the host observes: with no host 'error'
      // listener, Node would have thrown the error from emit(); ours would otherwise swallow it
      // and leave the host's promise hanging. If we are the only listener at emit time, surface
      // it the same way.
      if (req.listenerCount('error') === 1) {
        throw err;
      }
    });

    return req;
  }

  private async interceptFetch(
    originalFetch: typeof fetch,
    url: string | URL | Request,
    options: RequestInit,
    matchedPattern?: CoolhandMatchedPattern
  ): Promise<Response> {
    this.interceptedCalls++;
    const elapsedMs = startTimer();

    let callData: CoolhandCallData;
    try {
      callData = {
        id: this.interceptedCalls,
        timestamp: new Date().toISOString(),
        method: getFetchMethod(url, options),
        url: this.patternMatchingService.sanitizeURL(getFetchURL(url)),
        headers: this.patternMatchingService.sanitizeHeaders(
          getFetchHeaders(url, options),
          matchedPattern?.pattern
        ),
        request_body: null,
        response_body: null,
        response_headers: null,
        status_code: null,
        protocol: 'fetch'
      };
      // Snapshot now, synchronously: the log is sent from a later async context (see declared-context.ts).
      snapshotDeclared(callData);
    } catch (err) {
      // Building the (sanitized) log record must never stop the host's own fetch from being made.
      this.log(`⚠️ Could not prepare capture; not intercepting this fetch: ${formatErrorMessage(err)}`);
      return originalFetch.call(globalThis, url, options);
    }

    this.log(`📞 Starting FETCH call #${callData.id} to ${callData.url}`);

    // Body capture and the outbound request run concurrently (see global-monitor.ts's identical
    // interceptFetch) — a Request-object body read (clone().text()) is not guaranteed to be
    // instantaneous, and awaiting it before dispatching the real request would delay every
    // intercepted fetch() behind request-body capture, or hang it indefinitely. The capture promise
    // never rejects, so a failure there can't reach the host or leave an unhandledRejection.
    const requestBody = captureRequestBodyInBackground(
      getFetchRequestBody(url, options),
      callData,
      (body) => this.patternMatchingService.sanitizeBody(body),
      this.log.bind(this)
    );

    // Only the real fetch is inside the rethrowing try: an error here is the host's own, and must
    // reach it unchanged. Anything the interceptor does with the response afterwards is best-effort.
    let response: Response;
    try {
      response = await originalFetch.call(globalThis, url, options);
    } catch (error) {
      this.log(`❌ Fetch error for call #${callData.id}:`, formatErrorMessage(error));
      throw error;
    }

    try {
      callData.status_code = response.status;
      callData.response_headers = this.patternMatchingService.sanitizeHeaders(
        Object.fromEntries(response.headers.entries()),
        matchedPattern?.pattern
      );

      // Capture the body as the host reads it (bounded, and a host cancel cancels the download —
      // see teeResponseForCapture) and log in the background once the host is done, so a
      // slow/streaming body doesn't delay the caller's fetch().
      const capture = teeResponseForCapture(response, MAX_DECOMPRESSED_BYTES, (reason) => {
        this.log(truncationMessage('Response body', callData.id, MAX_DECOMPRESSED_BYTES, reason));
      });
      recordCapturedResponse(
        callData,
        capture,
        (body) => this.patternMatchingService.sanitizeBody(body),
        this.log.bind(this),
        elapsedMs
      )
        // Complete once the request body capture has settled too (bounded, so an endless body stream can't block it).
        .then(() => requestBody.waitForCapture())
        .finally(() => {
          requestBody.markSubmitted();
          this.onRequestComplete(callData, matchedPattern);
        })
        .catch((err) => {
          this.log(`⚠️ Could not complete call #${callData.id}: ${formatErrorMessage(err)}`);
        });

      return capture.response;
    } catch (err) {
      this.log(`⚠️ Response capture failed for call #${callData.id}: ${formatErrorMessage(err)}`);
    }

    return response;
  }

  /**
   * Registers the SDK's own backend endpoint so it's never re-intercepted (see
   * src/utils/self-endpoint.ts). Unlike excludeApiPatterns, this is unconditional and not
   * user-overridable — it must hold even if a custom patternsFile entry matches this host.
   */
  public setSelfApiEndpoint(apiEndpoint: string): void {
    this.selfEndpoint = computeSelfEndpoint(apiEndpoint);
  }

  // Combines the self-endpoint and excludeApiPatterns checks against an already-built URL —
  // callers also need that same URL for isNonInferenceURL right afterward, so this takes the
  // built string directly rather than (options, protocol), letting each patched call site build
  // the URL once and reuse it for both checks instead of parsing it twice. Delegates to the
  // shared isSelfOrExcluded in self-endpoint.ts (also used by global-monitor.ts) so both
  // interception paths honor identical semantics.
  private isSelfOrExcludedURL(url: string): boolean {
    return isSelfOrExcluded(url, this.selfEndpoint, this.excludeApiPatterns);
  }

  private buildURL(options: CoolhandRequestOptions | string | URL, protocol: string): string {
    return buildRequestURL(options, protocol);
  }

  private debugRequest(type: string, options: CoolhandRequestOptions | string | URL | any): void {
    const hostname = extractRequestHostname(options);
    this.log(`🌐 ${type} to: ${hostname}`);

    // Count all requests
    this.callCounter++;
  }

  private log(...args: any[]): void {
    if (!this.silent) {
      console.log(...args);
    }
  }

  // Event handler that will be overridden by the main class
  public onRequestComplete: (callData: CoolhandCallData, matchedPattern?: CoolhandMatchedPattern) => void = () => {};

  public getStats() {
    return {
      totalRequests: this.callCounter,
      interceptedCalls: this.interceptedCalls
    };
  }
}