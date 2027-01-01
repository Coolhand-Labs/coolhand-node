/**
 * Global monitoring functionality for coolhand-node
 *
 * This module provides universal HTTP monitoring that automatically detects
 * and logs AI API calls across any Node.js application.
 */

import { CoolhandCallData, CoolhandRequestOptions, CoolhandMatchedPattern } from './types.js';
import { PatternMatchingService } from './services/PatternMatchingService.js';
import { LoggingService } from './services/LoggingService.js';
import { decompressBuffer, MAX_DECOMPRESSED_BYTES } from './utils/decompress.js';
import { globalCaptureBudget } from './utils/capture-budget.js';
import { CappedBuffer, truncationMessage } from './utils/capped-buffer.js';
import { createDeferredBodyCapture } from './utils/deferred-body-capture.js';
import { isNonInferenceURL } from './non-inference-filter.js';
import { createResponseTee } from './utils/tee-response.js';
import { teeResponseForCapture } from './utils/capped-fetch-body.js';
import { normalizeRequestArgs } from './utils/normalize-request-args.js';
import { patchResponseEmit } from './utils/response-interceptor.js';
import { computeSelfEndpoint, isSelfOrExcluded as isSelfOrExcludedShared } from './utils/self-endpoint.js';
import { buildRequestURL } from './utils/build-url.js';
import { DEFAULT_EXCLUDE_API_PATTERNS } from './default-exclude-api-patterns.js';
import { warnOnGlobLikePatterns } from './utils/exclude-patterns.js';
import { getFetchURL, getFetchMethod, getFetchHeaders, getFetchRequestBody } from './utils/fetch-request-helpers.js';
import { extractRequestHostname } from './utils/extract-hostname.js';
import { formatErrorMessage } from './utils/format-error.js';
import { createRequireBase } from './utils/require-base.js';
import { getState, _resetGlobalState as resetGlobalState } from './utils/global-state.js';
import { captureRequestChunk, captureRequestBodyInBackground, parseAndSanitizeBody, recordCapturedResponse } from './utils/request-capture.js';
import { startTimer } from './utils/duration.js';
import type { PassThrough } from 'stream';
import { snapshotDeclared } from './utils/declared-context.js';

type HttpClientRequest = any; // Will be properly typed when http is loaded
type HttpIncomingMessage = any; // Will be properly typed when http is loaded

// Runtime detection utility
const isEdgeRuntime = () => {
  return (typeof (globalThis as any).EdgeRuntime !== 'undefined') ||
         process.env.NEXT_RUNTIME === 'edge' ||
         (typeof (globalThis as any).window !== 'undefined');
};

// Node.js modules - conditionally imported
let https: any = null;
let http: any = null;
// Precisely typed (unlike https/http above) since `import type` is free at runtime and
// createResponseTee's PassThrough-specific echo semantics benefit from the real type here.
let PassThroughCtor: (new () => PassThrough) | null = null;

// Available in CJS builds (and tsup's CJS shim); null in native ESM and Edge runtimes.
// Using try/catch avoids a static top-level import of 'module' that would throw at
// evaluation time in edge runtimes before isEdgeRuntime() can guard against it.
let _createRequire: ((id: string) => any) | null = null;
try { _createRequire = (require as any)('module').createRequire; } catch { /* not available in native ESM or Edge */ }

// Synchronous module loader — used by initGlobalMonitoringCore so patching happens
// immediately when auto-monitor is imported in CJS builds.
const loadNodeModulesSync = (): boolean => {
  if (isEdgeRuntime()) {
    console.warn('⚠️  Edge runtime detected - HTTP/HTTPS patching will be limited to fetch() only');
    return false;
  }
  if (!_createRequire) { return false; } // native ESM — fall through to async path
  try {
    const req = _createRequire(createRequireBase());
    https = req('https');
    http = req('http');
    PassThroughCtor = req('stream').PassThrough;
    return true;
  } catch {
    return false;
  }
};

// Lazy load Node.js modules only when not in Edge runtime
const loadNodeModules = async () => {
  if (isEdgeRuntime()) {
    console.warn('⚠️  Edge runtime detected - HTTP/HTTPS patching will be limited to fetch() only');
    return false;
  }

  try {
    let httpsModule = await import('https') as any;
    let httpModule = await import('http') as any;

    // ESM namespace objects have non-configurable properties which cannot be patched
    // via Object.defineProperty. Detect this and fall back to createRequire, which
    // returns the mutable CJS module object where properties are configurable.
    const desc = Object.getOwnPropertyDescriptor(httpsModule, 'request');
    if (desc && desc.configurable === false) {
      log('ESM namespace detected (non-configurable properties), using createRequire fallback');
      const { createRequire: cr } = await import('module') as any;
      const cjsRequire = cr(createRequireBase());
      httpsModule = cjsRequire('https');
      httpModule = cjsRequire('http');
    }

    https = httpsModule;
    http = httpModule;
    PassThroughCtor = ((await import('stream')) as any).PassThrough;

    return true;
  } catch {
    console.warn('⚠️  Node.js HTTP modules not available - falling back to fetch() only');
    return false;
  }
};

// Combines the self-endpoint and excludeApiPatterns checks — every patched request/get/fetch
// call site needs both together, rather than repeating `isSelfEndpoint(url) || isExcluded(url)`
// at each one. Delegates to the shared isSelfOrExcluded in self-endpoint.ts (also used by
// RequestMonitoringService) so both interception paths honor identical semantics.
function isSelfOrExcluded(url: string): boolean {
  const state = getState();
  return isSelfOrExcludedShared(url, state.selfEndpoint, state.excludeApiPatterns);
}

/**
 * Reset all singleton state — for use in tests only. A wrapper rather than a re-export: tsc's CJS
 * re-export uses Object.defineProperty, which several test files stub out.
 */
export function _resetGlobalState(): void {
  resetGlobalState();
}

const DEDUP_WINDOW_MS = 1000;

interface GlobalMonitorConfig {
  apiKey: string;
  silent?: boolean;
  patternsFile?: string;
  debug?: boolean;
  dryRun?: boolean;
  baseUrl?: string;
  requestTimeoutMs?: number;
  /** URL substrings (not globs) — a request is skipped if its full URL contains any entry. See docs/exclude-patterns.md. */
  excludeApiPatterns?: string[];
  /** @deprecated Use `baseUrl` instead. Removed in v0.4.0; this shim will be removed in a future release. */
  environment?: 'local' | 'production';
}

/**
 * Synchronous core initialization — sets up services and applies patches immediately.
 * In CJS builds (and TypeScript projects compiled to CJS) this patches https.request
 * at module evaluation time, so static imports of libraries like @langchain/openai
 * are intercepted correctly. In native ESM builds _createRequire is unavailable, so
 * only fetch is patched here; call loadAndPatchNodeModulesIfNeeded() to finish.
 */
export function initGlobalMonitoringCore(config: GlobalMonitorConfig): void {
  const state = getState();
  if (state.isGloballyPatched) { return; }

  // Kept local (not written to `state` yet) so a throw below leaves state fully
  // untouched, not just the service fields — see the construct-then-commit comment below.
  const silent = config.silent !== false;
  let resolvedBaseUrl = config.baseUrl;

  // TODO: remove after v1.x.x — backward-compat shim for deprecated `environment` option
  if (config.environment !== undefined) {
    console.warn(
      '[coolhand-node] DEPRECATION WARNING: The `environment` option was removed in v0.4.0. ' +
      "Use `baseUrl: 'http://localhost:3000'` instead of `environment: 'local'`. " +
      'Remove `environment: \'production\'` — the default endpoint is unchanged.'
    );
    if (config.environment === 'local' && resolvedBaseUrl === undefined) {
      resolvedBaseUrl = 'http://localhost:3000';
    }
  }

  if (config.debug && !config.dryRun) {
    console.warn(
      '[coolhand-node] DEPRECATION WARNING: `debug: true` no longer suppresses API calls. ' +
      'Use `dryRun: true` to prevent data submission. ' +
      '`debug` now only enables verbose logging.'
    );
  }

  // Construct into locals first — only assign to state once both fallible constructors
  // (LoggingService validates baseUrl and can throw) succeed, so a failed init never
  // leaves globalPatternService set without a matching globalLoggingService, and never
  // reaches the patching below.
  const patternService = new PatternMatchingService({ customPatternsFile: config.patternsFile, silent });
  const loggingService = new LoggingService({
    apiKey: config.apiKey,
    silent,
    debug: config.debug,
    dryRun: config.dryRun,
    baseUrl: resolvedBaseUrl,
    requestTimeoutMs: config.requestTimeoutMs
  });

  state.silent = silent;
  state.globalPatternService = patternService;
  state.globalLoggingService = loggingService;
  warnOnGlobLikePatterns(config.excludeApiPatterns);
  state.excludeApiPatterns = [...(config.excludeApiPatterns ?? DEFAULT_EXCLUDE_API_PATTERNS)];
  state.selfEndpoint = computeSelfEndpoint(loggingService.getApiEndpoint());

  const hasNodeModules = loadNodeModulesSync();
  if (hasNodeModules) {
    patchHttpModules();
  }
  patchFetch();
  state.isGloballyPatched = true;
}

/**
 * Async completion step for native ESM builds where loadNodeModulesSync() cannot
 * obtain createRequire. Loads http/https via dynamic import and applies patches.
 * No-op if modules were already loaded by the synchronous path (CJS builds).
 */
export async function loadAndPatchNodeModulesIfNeeded(): Promise<void> {
  // Completes a custom patternsFile that native ESM on older Node couldn't read synchronously
  // (a no-op everywhere else). Deliberately sequential, before the http/https patching below: until
  // the file loads, the built-in patterns are active, and patching http/https concurrently would
  // extend the set of requests captured with patterns the user meant to replace. (fetch is already
  // patched by initGlobalMonitoringCore, so this narrows that window rather than closing it.)
  // Optional call: the state lives on globalThis and may have been created by an older copy of the
  // package whose PatternMatchingService has no loadPatterns().
  await getState().globalPatternService?.loadPatterns?.();
  if (https !== null) { return; } // already loaded synchronously
  if (getState().httpPatched) { return; } // another copy/layer already patched
  if (isEdgeRuntime()) { return; }
  const hasNodeModules = await loadNodeModules();
  if (hasNodeModules) {
    patchHttpModules();
  }
}

/**
 * Initialize global monitoring - patches HTTP modules to monitor ALL outbound requests
 * This should be called once at the start of your application
 */
export async function initializeGlobalMonitoring(config: GlobalMonitorConfig): Promise<void> {
  const state = getState();

  if (state.isGloballyPatched) {
    log('🔄 Global monitoring already initialized, skipping...');
    // auto-monitor may have initialized first while its async patternsFile load is still in
    // flight (native ESM, older Node); resolve only once that file is active. Idempotent.
    await state.globalPatternService?.loadPatterns?.();
    return;
  }

  initGlobalMonitoringCore(config);
  await loadAndPatchNodeModulesIfNeeded();

  if (!state.silent) {
    console.log('🌐 Global Coolhand monitoring initialized');
    if (config.dryRun) {
      console.log('🚫 Dry run mode: ON — API calls will be skipped');
    }
    if (config.debug) {
      console.log('🔬 Debug mode: ON — verbose logging enabled');
    }
    console.log(`🎯 API Endpoint: ${state.globalLoggingService!.getApiEndpoint()}`);
    console.log(`📋 Loaded ${await state.globalPatternService!.getPatternsCount()} AI API patterns`);
    console.log(`🔍 Monitoring mode: ${https !== null ? 'Full (HTTP/HTTPS/Fetch)' : 'Fetch only (Edge runtime)'}`);
  }
}

/**
 * Get global monitoring statistics
 */
export function getGlobalStats() {
  const state = getState();
  return {
    totalRequests: state.callCounter,
    interceptedCalls: state.interceptedCalls,
    apiEndpoint: state.globalLoggingService?.getApiEndpoint() || 'Not initialized',
    isInitialized: state.isGloballyPatched
  };
}

/**
 * Check if global monitoring is active
 */
export function isGlobalMonitoringActive(): boolean {
  return getState().isGloballyPatched;
}

// Takes the already-built URL rather than (options, protocol): every call site already has it
// on hand (from the same `buildURL`/`targetUrl` it needs for isSelfOrExcluded/isNonInferenceURL),
// so this avoids re-parsing `options` into a URL string a second time per request.
function generateRequestId(url: string, method: string): string {
  return `${method.toUpperCase()}:${url}`;
}

function isRequestActive(requestId: string): boolean {
  const state = getState();
  const active = state.globalActiveRequests.get(requestId);
  if (!active) {return false;}

  const now = Date.now();
  if (now - active.timestamp > DEDUP_WINDOW_MS) {
    state.globalActiveRequests.delete(requestId);
    return false;
  }

  return true;
}

function registerActiveRequest(requestId: string): string {
  const state = getState();
  const uniqueId = `${requestId}-${Date.now()}-${Math.random()}`;
  const now = Date.now();

  const existing = state.globalActiveRequests.get(requestId);
  if (existing) {
    existing.requestIds.add(uniqueId);
  } else {
    state.globalActiveRequests.set(requestId, {
      timestamp: now,
      requestIds: new Set([uniqueId])
    });
  }

  return uniqueId;
}

function unregisterActiveRequest(requestId: string, uniqueId: string): void {
  const state = getState();
  const active = state.globalActiveRequests.get(requestId);
  if (active) {
    active.requestIds.delete(uniqueId);
    if (active.requestIds.size === 0) {
      state.globalActiveRequests.delete(requestId);
    }
  }
}

function isIdempotentMethod(method: string): boolean {
  const normalized = method.toUpperCase();
  return normalized === 'GET' || normalized === 'HEAD';
}

// Idempotent across module copies and across patching layers (see CoolhandGlobalState.httpPatched).
// The flag is set before patching, and there is no `await` between the check and the set, so two
// concurrent async initializations cannot both wrap http/https.
function patchHttpModules(): void {
  const state = getState();
  if (state.httpPatched) {
    log('🔄 http/https already patched, skipping');
    return;
  }
  state.httpPatched = true;
  patchHTTPS();
  patchHTTP();
}

function patchHTTPS(): void {
  const originalRequest = https.request;
  const originalGet = https.get;

  try {
    const requestDescriptor = Object.getOwnPropertyDescriptor(https, 'request');
    if (!requestDescriptor || requestDescriptor.configurable !== false) {
      Object.defineProperty(https, 'request', {
        value: function(
          urlOrOptions: CoolhandRequestOptions | string | URL,
          optionsOrCallback?: CoolhandRequestOptions | ((res: HttpIncomingMessage) => void),
          extraCallback?: (res: HttpIncomingMessage) => void
        ) {
          const { options, callback } = normalizeRequestArgs(urlOrOptions, optionsOrCallback, extraCallback);
          debugRequest('HTTPS REQUEST', options);

          const { globalPatternService } = getState();
          if (!globalPatternService) {
            return originalRequest.call(this, options as any, callback as any);
          }

          const matchedPattern = globalPatternService.matchesAPIPatternSync(options);

          if (matchedPattern) {
            const targetUrl = buildURL(options, 'https');
            if (isSelfOrExcluded(targetUrl)) {
              return originalRequest.call(this, options as any, callback as any);
            }

            const method = typeof options === 'object' && 'method' in options ? options.method || 'GET' : 'GET';
            const requestId = generateRequestId(targetUrl, `https-${method}`);

            if (isIdempotentMethod(method) && isRequestActive(requestId)) {
              log(`🔄 Skipping duplicate HTTPS request: ${method} ${sanitizeForLog(targetUrl)}`);
              return originalRequest.call(this, options as any, callback as any);
            }

            if (isNonInferenceURL(targetUrl, method)) {
              return originalRequest.call(this, options as any, callback as any);
            }

            log(`🎯 INTERCEPTING ${matchedPattern.pattern.name} HTTPS call`);
            return interceptRequest(originalRequest, options, targetUrl, callback, 'https', matchedPattern);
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
    log('Warning: Could not patch https.request');
  }

  try {
    const getDescriptor = Object.getOwnPropertyDescriptor(https, 'get');
    if (!getDescriptor || getDescriptor.configurable !== false) {
      Object.defineProperty(https, 'get', {
        value: function(
          urlOrOptions: CoolhandRequestOptions | string | URL,
          optionsOrCallback?: CoolhandRequestOptions | ((res: HttpIncomingMessage) => void),
          extraCallback?: (res: HttpIncomingMessage) => void
        ) {
          const { options, callback } = normalizeRequestArgs(urlOrOptions, optionsOrCallback, extraCallback);
          debugRequest('HTTPS GET', options);

          const { globalPatternService } = getState();
          if (!globalPatternService) {
            return originalGet.call(this, options as any, callback as any);
          }

          const matchedPattern = globalPatternService.matchesAPIPatternSync(options);

          if (matchedPattern) {
            const targetUrl = buildURL(options, 'https');
            if (isSelfOrExcluded(targetUrl)) {
              return originalGet.call(this, options as any, callback as any);
            }

            const requestId = generateRequestId(targetUrl, 'https-GET');

            if (isRequestActive(requestId)) {
              log(`🔄 Skipping duplicate HTTPS GET: ${sanitizeForLog(targetUrl)}`);
              return originalGet.call(this, options as any, callback as any);
            }

            if (isNonInferenceURL(targetUrl, 'GET')) {
              return originalGet.call(this, options as any, callback as any);
            }

            log(`🎯 INTERCEPTING ${matchedPattern.pattern.name} HTTPS GET`);
            return interceptRequest(originalGet, options, targetUrl, callback, 'https', matchedPattern);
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
    log('Warning: Could not patch https.get');
  }
}

function patchHTTP(): void {
  const originalRequest = http.request;
  const originalGet = http.get;

  try {
    const requestDescriptor = Object.getOwnPropertyDescriptor(http, 'request');
    if (!requestDescriptor || requestDescriptor.configurable !== false) {
      Object.defineProperty(http, 'request', {
        value: function(
          urlOrOptions: CoolhandRequestOptions | string | URL,
          optionsOrCallback?: CoolhandRequestOptions | ((res: HttpIncomingMessage) => void),
          extraCallback?: (res: HttpIncomingMessage) => void
        ) {
          const { options, callback } = normalizeRequestArgs(urlOrOptions, optionsOrCallback, extraCallback);
          debugRequest('HTTP REQUEST', options);

          const { globalPatternService } = getState();
          if (!globalPatternService) {
            return originalRequest.call(this, options as any, callback as any);
          }

          const matchedPattern = globalPatternService.matchesAPIPatternSync(options);

          if (matchedPattern) {
            const targetUrl = buildURL(options, 'http');
            if (isSelfOrExcluded(targetUrl)) {
              return originalRequest.call(this, options as any, callback as any);
            }

            const method = typeof options === 'object' && 'method' in options ? options.method || 'GET' : 'GET';
            const requestId = generateRequestId(targetUrl, `http-${method}`);

            if (isIdempotentMethod(method) && isRequestActive(requestId)) {
              log(`🔄 Skipping duplicate HTTP request: ${method} ${sanitizeForLog(targetUrl)}`);
              return originalRequest.call(this, options as any, callback as any);
            }

            if (isNonInferenceURL(targetUrl, method)) {
              return originalRequest.call(this, options as any, callback as any);
            }

            log(`🎯 INTERCEPTING ${matchedPattern.pattern.name} HTTP call`);
            return interceptRequest(originalRequest, options, targetUrl, callback, 'http', matchedPattern);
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
    log('Warning: Could not patch http.request');
  }

  try {
    const getDescriptor = Object.getOwnPropertyDescriptor(http, 'get');
    if (!getDescriptor || getDescriptor.configurable !== false) {
      Object.defineProperty(http, 'get', {
        value: function(
          urlOrOptions: CoolhandRequestOptions | string | URL,
          optionsOrCallback?: CoolhandRequestOptions | ((res: HttpIncomingMessage) => void),
          extraCallback?: (res: HttpIncomingMessage) => void
        ) {
          const { options, callback } = normalizeRequestArgs(urlOrOptions, optionsOrCallback, extraCallback);
          debugRequest('HTTP GET', options);

          const { globalPatternService } = getState();
          if (!globalPatternService) {
            return originalGet.call(this, options as any, callback as any);
          }

          const matchedPattern = globalPatternService.matchesAPIPatternSync(options);

          if (matchedPattern) {
            const targetUrl = buildURL(options, 'http');
            if (isSelfOrExcluded(targetUrl)) {
              return originalGet.call(this, options as any, callback as any);
            }

            const requestId = generateRequestId(targetUrl, 'http-GET');

            if (isRequestActive(requestId)) {
              log(`🔄 Skipping duplicate HTTP GET: ${sanitizeForLog(targetUrl)}`);
              return originalGet.call(this, options as any, callback as any);
            }

            if (isNonInferenceURL(targetUrl, 'GET')) {
              return originalGet.call(this, options as any, callback as any);
            }

            log(`🎯 INTERCEPTING ${matchedPattern.pattern.name} HTTP GET`);
            return interceptRequest(originalGet, options, targetUrl, callback, 'http', matchedPattern);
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
    log('Warning: Could not patch http.get');
  }
}

function patchFetch(): void {
  const state = getState();
  if (state.fetchPatched) {
    log('🔄 fetch already patched, skipping');
    return;
  }
  if (typeof globalThis.fetch === 'function') {
    state.fetchPatched = true;
    const originalFetch = globalThis.fetch;

    globalThis.fetch = async function(url: string | URL | Request, rawOptions?: RequestInit | null) {
      // `fetch(url, null)` is valid per the Fetch spec (null init behaves like {}), but a default
      // parameter only covers `undefined`.
      const options = rawOptions ?? {};
      const urlStr = getFetchURL(url);
      debugRequest('FETCH', { url: urlStr, ...options });

      const { globalPatternService } = getState();
      if (!globalPatternService) {
        return originalFetch.call(this, url, options);
      }

      const matchedPattern = globalPatternService.matchesAPIPatternFromURL(urlStr);

      if (matchedPattern) {
        if (isSelfOrExcluded(urlStr)) {
          return originalFetch.call(this, url, options);
        }

        const method = getFetchMethod(url, options);
        const requestId = generateRequestId(urlStr, `fetch-${method}`);

        if (isIdempotentMethod(method) && isRequestActive(requestId)) {
          log(`🔄 Skipping duplicate FETCH: ${method} ${sanitizeForLog(urlStr)}`);
          return originalFetch.call(this, url, options);
        }

        if (isNonInferenceURL(urlStr, method)) {
          return originalFetch.call(this, url, options);
        }

        log(`🎯 INTERCEPTING ${matchedPattern.pattern.name} FETCH call`);
        return interceptFetch(originalFetch, url, options, matchedPattern);
      }

      return originalFetch.call(this, url, options);
    };
  }
}


function interceptRequest(
  originalRequest: any,
  options: CoolhandRequestOptions | string | URL,
  url: string,
  callback?: (res: HttpIncomingMessage) => void,
  protocol: 'https' | 'http' = 'https',
  matchedPattern?: CoolhandMatchedPattern
): HttpClientRequest {
  const state = getState();
  state.interceptedCalls++;
  const elapsedMs = startTimer();

  const method = typeof options === 'object' && 'method' in options ? options.method || 'GET' : 'GET';
  const requestId = generateRequestId(url, `${protocol}-${method}`);
  const uniqueId = registerActiveRequest(requestId);

  let callData: CoolhandCallData;
  try {
    callData = {
      id: state.interceptedCalls,
      timestamp: new Date().toISOString(),
      method: method,
      url: state.globalPatternService?.sanitizeURL(url) ?? url,
      headers: state.globalPatternService?.sanitizeHeaders(
        typeof options === 'object' && 'headers' in options ? options.headers || {} : {},
        matchedPattern?.pattern
      ) || {},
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
    log(`⚠️ Could not prepare capture; not intercepting this request: ${formatErrorMessage(err)}`);
    unregisterActiveRequest(requestId, uniqueId);
    return originalRequest(options as any, callback as any);
  }

  log(`📞 Starting API call #${callData.id} to ${callData.url}`);

  const requestBuffer = new CappedBuffer(MAX_DECOMPRESSED_BYTES, (reason) => {
    log(truncationMessage('Request body', callData.id, MAX_DECOMPRESSED_BYTES, reason));
  }, globalCaptureBudget);

  // Parsing + sanitizing a large body is expensive, so it runs after the host's send (see req.end
  // below) and is flushed before logging, so the logged body is always the sanitized one.
  const requestBodyCapture = createDeferredBodyCapture(
    requestBuffer,
    // Re-read state (the `state` above outlives a reset); no sanitizer means the body is dropped.
    (body) => getState().globalPatternService?.sanitizeBody(body) ?? null,
    (body) => { callData.request_body = body; },
    (err) => log(`⚠️ Request body capture failed for call #${callData.id}: ${formatErrorMessage(err)}`)
  );

  // No callback passed here — patchResponseEmit below substitutes the delivered response for
  // every 'response' listener uniformly, whether registered via a callback passed to
  // .request()/.get() (re-registered below) or via req.on('response', ...) by host code. Passing
  // a callback to originalRequest would make Node deliver the *raw* res to it directly, bypassing
  // the substitution and reopening the starvation bug for that calling convention.
  let req: HttpClientRequest;
  try {
    req = originalRequest(options as any);
  } catch (err) {
    // The real request can throw synchronously (e.g. ERR_INVALID_PROTOCOL on a URL/module scheme
    // mismatch); no req exists to carry the cleanup handlers below, so release the dedup entry and
    // the request body capture here.
    requestBodyCapture.discard();
    unregisterActiveRequest(requestId, uniqueId);
    throw err;
  }

  let responseSeen = false;
  patchResponseEmit(req, (res: HttpIncomingMessage): HttpIncomingMessage => {
    log(`📥 Response received for call #${callData.id}, status: ${res.statusCode}`);
    responseSeen = true;

    const responseBuffer = new CappedBuffer(MAX_DECOMPRESSED_BYTES, (reason) => {
      log(truncationMessage('Response body', callData.id, MAX_DECOMPRESSED_BYTES, reason));
    }, globalCaptureBudget);

    // See createResponseTee: hands listeners an independent stream so the interceptor's own
    // capture below can't starve a host callback that consumes `res` asynchronously.
    // req.listenerCount('response') reflects both calling conventions at this point (the
    // re-registered callback and/or any req.on('response', ...) a host attached directly) — an
    // unread tee must never be constructed, since createResponseTee's backpressure guard only
    // activates once *something* reads it. Falls back to the raw `res` only if `stream` somehow
    // failed to load, matching prior (buggy) behavior rather than dropping the response.
    const hostStream = (req.listenerCount('response') > 0 && PassThroughCtor)
      ? createResponseTee(res, PassThroughCtor, MAX_DECOMPRESSED_BYTES, () => {
          log(`⚠️ Host response stream for call #${callData.id} exceeded ${MAX_DECOMPRESSED_BYTES} bytes; destroying host copy`);
        })
      : null;

    res.on('data', (chunk: any) => {
      responseBuffer.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });

    // Logs the call exactly once, whichever of 'end' / 'aborted' / 'close' arrives first. A response
    // that is aborted or destroyed never emits 'end', so without the other two triggers its dedup
    // entry would leak and the call would never be logged. Only 'end' is a completed stream.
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
          const responseBody = await decompressBuffer(rawBuffer, contentEncoding, log, !ended, responseBuffer.isTruncated);
          callData.response_body = parseAndSanitizeBody(
            responseBody,
            (body) => getState().globalPatternService?.sanitizeBody(body) ?? null,
            (err) => log(`⚠️ Response body sanitize failed for call #${callData.id}: ${formatErrorMessage(err)}`)
          );
        } catch (err: any) {
          log(`⚠️ Response body capture failed for call #${callData.id}: ${err?.message}`);
          callData.response_body = null;
        } finally {
          // The raw bytes have been decoded (or abandoned); give the capture budget back.
          responseBuffer.release();
        }
        const s = getState();
        callData.response_headers = s.globalPatternService?.sanitizeHeaders(res.headers, matchedPattern?.pattern) || {};
        callData.status_code = res.statusCode || null;

        // Log to API
        if (s.globalLoggingService) {
          s.globalLoggingService.logRequestToAPI(callData, matchedPattern, 'global-monitoring').catch(logFailedRequestSubmission);
        }
      } catch (err) {
        log(`⚠️ Could not log call #${callData.id}: ${formatErrorMessage(err)}`);
      } finally {
        // Cleanup
        unregisterActiveRequest(requestId, uniqueId);
      }
    };

    res.on('end', () => finalize(true));
    res.on('aborted', () => finalize(false));
    res.on('close', () => finalize(false));

    return hostStream || res;
  }, () => {
    // req.emit couldn't be patched (e.g. another library already made it non-writable) — the
    // capture pipeline above will never run for this request, including its unregisterActiveRequest
    // cleanup. Do it here instead of leaving the dedup entry to sit until DEDUP_WINDOW_MS's natural
    // expiry, so a burst of idempotent requests to the same URL isn't spuriously deduped meanwhile.
    log(`⚠️ Could not intercept response for call #${callData.id}; this request will not be captured/logged`);
    unregisterActiveRequest(requestId, uniqueId);
  });

  // Node's http.request(options, callback) is sugar for `req.once('response', callback)` — since
  // we withheld callback from originalRequest above, register the equivalent ourselves so it goes
  // through patchResponseEmit's substitution like any other 'response' listener.
  if (callback) { req.once('response', callback); }

  // Intercept request body
  const originalWrite = req.write.bind(req);
  const originalEnd = req.end.bind(req);

  // Capture is best-effort and always runs *before* forwarding the original arguments untouched:
  // nothing here may throw into, delay, or alter the host's own write/end. `req.end(callback)` and
  // `req.end(chunk, callback)` are valid Node signatures — captureRequestChunk ignores non-chunk
  // arguments instead of trying to buffer them.
  const onCaptureError = (err: unknown) => {
    log(`⚠️ Request body capture failed for call #${callData.id}: ${formatErrorMessage(err)}`);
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
    log(`📤 Request complete for call #${callData.id}`);
    return result;
  });

  // A request that ends (error, abort, timeout) without any response never reaches finalize(), so drop its
  // request body here; otherwise it would hold capture budget until garbage collection.
  req.on('close', () => { if (!responseSeen) { requestBodyCapture.discard(); } });

  req.on('error', (err: Error) => {
    log(`❌ Request error for call #${callData.id}:`, err.message);
    unregisterActiveRequest(requestId, uniqueId);
    // Adding this listener must not change what the host observes: with no host 'error' listener,
    // Node would have thrown the error from emit(); ours would otherwise swallow it and leave the
    // host's promise hanging. If we are the only listener at emit time, surface it the same way.
    if (req.listenerCount('error') === 1) {
      throw err;
    }
  });

  return req;
}

async function interceptFetch(
  originalFetch: typeof fetch,
  url: string | URL | Request,
  options: RequestInit,
  matchedPattern?: CoolhandMatchedPattern
): Promise<Response> {
  const state = getState();
  state.interceptedCalls++;
  const elapsedMs = startTimer();

  const method = getFetchMethod(url, options);
  const urlStr = getFetchURL(url);
  const requestId = generateRequestId(urlStr, `fetch-${method}`);
  const uniqueId = registerActiveRequest(requestId);

  let callData: CoolhandCallData;
  try {
    callData = {
      id: state.interceptedCalls,
      timestamp: new Date().toISOString(),
      method: method,
      url: state.globalPatternService?.sanitizeURL(urlStr) ?? urlStr,
      headers: state.globalPatternService?.sanitizeHeaders(
        getFetchHeaders(url, options),
        matchedPattern?.pattern
      ) || {},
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
    log(`⚠️ Could not prepare capture; not intercepting this fetch: ${formatErrorMessage(err)}`);
    unregisterActiveRequest(requestId, uniqueId);
    return originalFetch.call(globalThis, url, options);
  }

  log(`📞 Starting FETCH call #${callData.id} to ${callData.url}`);

  // Body capture and the outbound request run concurrently — a Request-object body read
  // (clone().text()) isn't guaranteed to be instantaneous, and awaiting it before dispatching the
  // real request would delay every intercepted fetch() behind it, or hang it indefinitely. The
  // capture promise never rejects, so a failure there can't reach the host or leave an
  // unhandledRejection.
  const requestBody = captureRequestBodyInBackground(
    getFetchRequestBody(url, options),
    callData,
    (body) => state.globalPatternService?.sanitizeBody(body) ?? null,
    log
  );

  // Only the real fetch is inside the rethrowing try: an error here is the host's own, and must
  // reach it unchanged. Anything the interceptor does with the response afterwards is best-effort.
  let response: Response;
  try {
    response = await originalFetch.call(globalThis, url, options);
  } catch (error) {
    log(`❌ Fetch error for call #${callData.id}:`, formatErrorMessage(error));
    unregisterActiveRequest(requestId, uniqueId);
    throw error;
  }

  try {
    callData.status_code = response.status;
    callData.response_headers = state.globalPatternService?.sanitizeHeaders(
      Object.fromEntries(response.headers.entries()),
      matchedPattern?.pattern
    ) || {};

    // Capture the body as the host reads it (bounded, and a host cancel cancels the download —
    // see teeResponseForCapture) and log in the background once the host is done, so a
    // slow/streaming body doesn't delay the caller's fetch().
    const capture = teeResponseForCapture(response, MAX_DECOMPRESSED_BYTES, (reason) => {
      log(truncationMessage('Response body', callData.id, MAX_DECOMPRESSED_BYTES, reason));
    });
    recordCapturedResponse(
      callData,
      capture,
      (body) => getState().globalPatternService?.sanitizeBody(body) ?? null,
      log,
      elapsedMs
    )
      // Log once the request body capture has settled too (bounded, so an endless body stream can't block logging).
      .then(() => requestBody.waitForCapture())
      .finally(() => {
        requestBody.markSubmitted();
        const s = getState();
        if (s.globalLoggingService) {
          s.globalLoggingService.logRequestToAPI(callData, matchedPattern, 'global-monitoring').catch(logFailedRequestSubmission);
        }
        unregisterActiveRequest(requestId, uniqueId);
      })
      .catch(logFailedRequestSubmission);

    return capture.response;
  } catch (err) {
    log(`⚠️ Response capture failed for call #${callData.id}: ${formatErrorMessage(err)}`);
    unregisterActiveRequest(requestId, uniqueId);
  }

  return response;
}

function buildURL(options: CoolhandRequestOptions | string | URL | any, protocol: string): string {
  // `url` is honored here (not in the shared helper) to preserve this interceptor's existing behavior.
  if (typeof options === 'object' && !(options instanceof URL) && typeof options.url === 'string' && options.url && !options.href) { return options.url; }

  return buildRequestURL(options, protocol);
}

function sanitizeForLog(url: string): string {
  return getState().globalPatternService?.sanitizeURL(url) ?? url;
}

function debugRequest(type: string, options: CoolhandRequestOptions | string | URL | any): void {
  const hostname = extractRequestHostname(options);
  log(`🌐 ${type} to: ${hostname}`);

  // Count all requests
  getState().callCounter++;
}

function log(...args: any[]): void {
  if (!getState().silent) {
    console.log(...args);
  }
}

// logRequestToAPI already catches its own errors internally and resolves to `null` rather than
// rejecting; this .catch() is defense-in-depth against that contract changing (or being
// bypassed by a test double) rather than a path exercised in normal operation.
function logFailedRequestSubmission(error: unknown): void {
  log(`❌ Failed to log request to API: ${formatErrorMessage(error)}`);
}
