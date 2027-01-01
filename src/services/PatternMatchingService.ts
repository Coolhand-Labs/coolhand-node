import { CoolhandAPIPattern, CoolhandMatchedPattern, CoolhandRequestOptions } from '../types';
import { DEFAULT_API_PATTERNS } from '../default-api-patterns.js';
import { normalizeHostname } from '../utils/url-host.js';

// Credential-bearing headers redacted unconditionally, regardless of which (if any)
// pattern matched — closes the gap where an unmatched/misdetected request or a custom
// patternsFile entry without a `headers` map would otherwise leak these unredacted.
const DEFAULT_REDACTED_HEADERS = [
  'authorization',
  'api-key',
  'x-api-key',
  'cookie',
  'set-cookie',
  'proxy-authorization',
  'openai-api-key',
  'x-goog-api-key',
  'cf-aig-authorization',
  'x-amz-security-token',
  'ocp-apim-subscription-key',
  'subscription-key',
  'xi-api-key',
];

// Header names that look credential-bearing even though they aren't in the exact-name list above
// (`x-auth-token`, `cf-access-client-secret`, `x-csrf-token`, ...). Rate-limit telemetry such as
// `anthropic-ratelimit-tokens-remaining` matches "token" but carries no secret and is genuinely
// useful in logs, so it is exempt.
const CREDENTIAL_HEADER_PATTERN = /auth|key|token|secret|cookie|passw|credential|bearer|jwt|signature/;
const CREDENTIAL_HEADER_EXEMPT_PATTERN = /rate-?limit/;

function isCredentialHeaderName(lowerName: string): boolean {
  return CREDENTIAL_HEADER_PATTERN.test(lowerName) && !CREDENTIAL_HEADER_EXEMPT_PATTERN.test(lowerName);
}

// A `domains` entry made only of `*` and `.` (e.g. `*`, `**`, `*.*`) has no label to anchor on and
// would match every host — self-inflicted by a custom patternsFile, but still worth refusing.
function isWildcardOnlyDomain(domain: string): boolean {
  return /^[*.\s]*$/.test(domain);
}

// A wildcard domain becomes a regex whose `*` is `[a-z0-9-]+`; where the literal text between stars
// also fits that class (e.g. `*-*-*.example.com`) the regex backtracks polynomially, with a degree
// that grows with the number of stars. Bound both ends: a DNS name is at most 253 characters, and a
// domain with more than a few wildcard labels is not a realistic provider host.
const MAX_HOSTNAME_LENGTH = 253;
const MAX_DOMAIN_WILDCARDS = 3;

function wildcardCount(domain: string): number {
  return (domain.replace(/\*+/g, '*').match(/\*/g) ?? []).length;
}

// Canonical path used for `paths`/`requiresPathMatch` matching, so a request can't dodge (or
// spuriously trigger) a match by how its path is spelled. `URL` already normalizes URL-derived
// pathnames but `http.request({ path })` reaches us verbatim, so both go through here: the query
// is dropped, dot-segments are resolved (`/x/../model/` -> `/model/`) and duplicate slashes
// collapsed (`//model/x` -> `/model/x`).
function normalizeMatchPath(path: string): string {
  const raw = path.split(/[?#]/, 1)[0];
  // Leading slashes are stripped before parsing: `//model/x` would otherwise read as a
  // protocol-relative host rather than a path.
  const resolved = raw.replace(/^\/+/, '');
  try {
    return new URL('http://coolhand.invalid/' + resolved).pathname.replace(/\/{2,}/g, '/');
  } catch {
    return '/' + resolved.replace(/\/{2,}/g, '/');
  }
}

// Synchronously resolves a Node built-in from either module format. `require` is preferred where it
// exists (CJS, and Jest — whose `jest.mock('fs')` only intercepts `require`); native ESM has no
// `require`, so it falls back to `process.getBuiltinModule` (Node 20.16+ / 22.3+). Returns null
// where neither is available (old Node in ESM, or non-Node runtimes).
interface NodeBuiltins {
  fs: typeof import('fs');
  path: typeof import('path');
}

function getNodeBuiltin<K extends keyof NodeBuiltins>(name: K): NodeBuiltins[K] | null {
  if (typeof require !== 'undefined') {
    // Literal `require` calls (not `require(name)`) so bundlers can statically resolve/externalize
    // them; inside `try` so the ESM build doesn't warn about them. `require()` returns `any`, so
    // the per-key return type needs no cast.
    try {
      switch (name) {
        case 'fs': return require('fs');
        case 'path': return require('path');
      }
    } catch { /* fall through */ }
  }
  try {
    const getBuiltinModule = (process as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule;
    if (typeof getBuiltinModule === 'function') {
      return (getBuiltinModule.call(process, name) as NodeBuiltins[K] | undefined) ?? null;
    }
  } catch { /* not available */ }
  return null;
}

// Runtime detection utility
const isEdgeRuntime = () => {
  return (typeof (globalThis as any).EdgeRuntime !== 'undefined') ||
         process.env.NEXT_RUNTIME === 'edge' ||
         (typeof (globalThis as any).window !== 'undefined');
};


export interface PatternMatchingServiceOptions {
  customPatternsFile?: string;
  silent?: boolean;
}

export class PatternMatchingService {
  private apiPatterns: CoolhandAPIPattern[] = [];
  private isInitialized: boolean = false;
  private pendingCustomPatternsFile?: string;
  private pendingLoad?: Promise<void>;
  private silent: boolean;

  constructor(options?: string | PatternMatchingServiceOptions) {
    if (typeof options === 'string') {
      this.silent = false;
      this.initializePatternsSync(options);
    } else {
      this.silent = options?.silent ?? false;
      this.initializePatternsSync(options?.customPatternsFile);
    }
  }

  private initializePatternsSync(customPatternsFile?: string): void {
    if (this.isInitialized) {return;}

    if (!customPatternsFile || isEdgeRuntime()) {
      // The built-in patterns are compiled in, so they need no filesystem access. Edge runtimes
      // have no filesystem at all, so a custom file cannot be loaded there either.
      this.loadDefaultPatterns();
    } else {
      try {
        const fs = getNodeBuiltin('fs');
        const path = getNodeBuiltin('path');
        if (fs && path) {
          this.loadCustomPatternsSync(customPatternsFile, fs, path);
        } else {
          // Native ESM on a Node without process.getBuiltinModule (< 20.16 / 22.3): there is no
          // synchronous way to reach fs from here. Start on the built-in patterns and remember the
          // file for loadPatterns(). A custom patterns file being silently ignored would be a
          // surprise, so say so even in silent mode.
          this.pendingCustomPatternsFile = customPatternsFile;
          console.warn(
            `⚠️  Coolhand: patternsFile "${customPatternsFile}" cannot be loaded synchronously in native ESM on this ` +
            'Node.js version (needs 20.16+ / 22.3+, or use the CommonJS build). The built-in patterns are active until ' +
            'it is loaded asynchronously: initializeGlobalMonitoring() and auto-monitor do this automatically; ' +
            'when using the Coolhand class, call `await coolhand.loadPatterns()`.'
          );
          this.loadDefaultPatterns();
        }
      } catch {
        if (!this.silent) { console.warn('Could not load fs/path modules, falling back to default patterns'); }
        this.loadDefaultPatterns();
      }
    }

    this.isInitialized = true;
  }

  /**
   * Completes loading of a custom `patternsFile` that could not be read synchronously (native ESM on
   * Node < 20.16 / < 22.3). A no-op when there is nothing pending — including on every other Node
   * version, where the constructor already loaded the file — and safe to call repeatedly. Never
   * rejects: a missing or invalid file keeps the built-in patterns, as in the synchronous path.
   */
  loadPatterns(): Promise<void> {
    this.pendingLoad ??= this.loadPendingPatterns();
    return this.pendingLoad;
  }

  private async loadPendingPatterns(): Promise<void> {
    const file = this.pendingCustomPatternsFile;
    if (!file) {return;}
    this.pendingCustomPatternsFile = undefined;
    try {
      const [fs, path] = await Promise.all([import('fs'), import('path')]);
      this.loadCustomPatternsSync(file, fs, path);
    } catch (error) {
      if (!this.silent) { console.error(`❌ Error loading API patterns:`, (error as Error).message); }
    }
  }

  private loadDefaultPatterns(): void {
    // Deep copy so a caller mutating the loaded patterns cannot alter the shared defaults.
    this.apiPatterns = JSON.parse(JSON.stringify(DEFAULT_API_PATTERNS)) as CoolhandAPIPattern[];
    if (!this.silent) { console.log(`📋 Loaded ${this.apiPatterns.length} default API patterns`); }
  }

  // Guards against valid JSON that isn't shaped as { patterns: [{ domains: string[], ... }] } —
  // e.g. a typo'd or hand-edited COOLHAND_PATTERNS_FILE — so it triggers the same
  // fallback-to-defaults path as invalid JSON, instead of crashing every request later.
  private validatePatternsShape(patternsData: unknown, sourceFile: string): CoolhandAPIPattern[] {
    const patterns = (patternsData as { patterns?: unknown } | null)?.patterns;
    const isStringArray = (value: unknown): boolean => Array.isArray(value) && value.every((item) => typeof item === 'string');
    const isValid = Array.isArray(patterns) && patterns.every((pattern) => {
      if (!pattern || typeof pattern !== 'object') { return false; }
      const { domains, paths, ports } = pattern as CoolhandAPIPattern;
      // `paths`/`ports` are read on every request by findDomainMatch, so a wrong type here would
      // throw inside the hot path and disable matching for every pattern after this one.
      return isStringArray(domains)
        && (paths === undefined || isStringArray(paths))
        && (ports === undefined || (Array.isArray(ports) && ports.every((port) => Number.isInteger(port))));
    });
    if (!isValid) {
      throw new Error(`Coolhand: patterns file "${sourceFile}" is not shaped correctly (expected { patterns: [{ domains: string[], paths?: string[], ports?: number[], ... }] })`);
    }
    return (patterns as CoolhandAPIPattern[]).map((pattern) => {
      const domains = pattern.domains.filter((domain) => {
        if (typeof domain === 'string' && isWildcardOnlyDomain(domain)) {
          if (!this.silent) { console.warn(`⚠️  Coolhand: ignoring domain "${domain}" in "${pattern.name}" (${sourceFile}) — it would match every host`); }
          return false;
        }
        if (typeof domain === 'string' && wildcardCount(domain) > MAX_DOMAIN_WILDCARDS) {
          if (!this.silent) { console.warn(`⚠️  Coolhand: ignoring domain "${domain}" in "${pattern.name}" (${sourceFile}) — more than ${MAX_DOMAIN_WILDCARDS} wildcards`); }
          return false;
        }
        return true;
      });
      // An empty path string is a substring of every pathname, so it would match every request.
      // For a pattern that matches by path across domains, a path of only slashes (`/`) is too.
      const paths = pattern.paths?.filter((entry) => {
        if (entry === '' || (pattern.allowPathMatchAcrossDomains === true && /^\/+$/.test(entry))) {
          if (!this.silent) { console.warn(`⚠️  Coolhand: ignoring path "${entry}" in "${pattern.name}" (${sourceFile}) — it would match every request`); }
          return false;
        }
        return true;
      });
      const pathsUnchanged = paths === undefined || paths.length === pattern.paths?.length;
      return domains.length === pattern.domains.length && pathsUnchanged ? pattern : { ...pattern, domains, ...(paths ? { paths } : {}) };
    });
  }

  private loadCustomPatternsSync(customPatternsFile: string, fs: typeof import('fs'), path: typeof import('path')): void {
    try {
      const patternsFile = path.resolve(customPatternsFile);

      if (fs.existsSync(patternsFile)) {
        const fileContent = fs.readFileSync(patternsFile, 'utf-8');
        const patternsData: unknown = JSON.parse(fileContent);
        this.apiPatterns = this.validatePatternsShape(patternsData, patternsFile);
        if (!this.silent) { console.log(`📋 Loaded ${this.apiPatterns.length} API patterns from custom patterns file`); }
      } else {
        if (!this.silent) { console.warn(`⚠️  API patterns file not found: ${patternsFile}. Falling back to default patterns.`); }
        this.loadDefaultPatterns();
      }
    } catch (error) {
      if (!this.silent) { console.error(`❌ Error loading API patterns:`, (error as Error).message); }
      this.loadDefaultPatterns();
    }
  }

  // Ensure patterns are loaded before any operations (now always sync)
  private ensureInitialized(): void {
    if (!this.isInitialized) {
      this.initializePatternsSync();
    }
  }

  private hostnameMatchesDomain(hostname: string, domain: string): boolean {
    if (domain.includes('*')) {
      return hostname.length <= MAX_HOSTNAME_LENGTH && !isWildcardOnlyDomain(domain) && this.wildcardDomainRegex(domain).test(hostname);
    }
    // `hostname` is already lowercased by findDomainMatch; lowercase the configured domain too
    // so a custom pattern written as `API.Example.com` keeps matching.
    const lowerDomain = domain.toLowerCase();
    return hostname === lowerDomain || hostname.endsWith('.' + lowerDomain);
  }

  // A `*` in a domain stands for exactly one DNS label (e.g. the region in
  // `bedrock-runtime.*.amazonaws.com`). Like plain domains, it also matches any
  // subdomain in front of it.
  private wildcardDomainCache = new Map<string, RegExp>();
  private wildcardDomainRegex(domain: string): RegExp {
    let regex = this.wildcardDomainCache.get(domain);
    if (!regex) {
      // Consecutive `*`s mean the same as one (a label), and left as-is they would build a regex
      // with polynomial backtracking (`[a-z0-9-]+[a-z0-9-]+...`).
      const body = domain.replace(/\*+/g, '*').split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[a-z0-9-]+');
      regex = new RegExp(`(^|\\.)${body}$`, 'i');
      this.wildcardDomainCache.set(domain, regex);
    }
    return regex;
  }

  // An entry matches `pathname` as a prefix that ends on a segment boundary, so `/v1/embed`
  // matches `/v1/embed` and `/v1/embed/x` but not `/v1/embed-jobs`; an entry that itself ends
  // in `/` is a plain prefix.
  private pathnameMatchesEntry(pathname: string, entry: string): boolean {
    if (!pathname.startsWith(entry)) { return false; }
    return entry.endsWith('/') || pathname.length === entry.length || pathname[entry.length] === '/';
  }

  // Single domain-matching implementation shared by every entry point (options-based and
  // URL-based, async and sync), so `requiresPathMatch` and `ports` behave identically
  // everywhere. Without `requiresPathMatch` a `domains` match applies to every path, exactly
  // as it always has. With it, the request must also hit one of the pattern's `paths` — and
  // only then may `ports` identify a host-less provider such as a local Ollama.
  // `path` may still carry a query string (http.request's options.path does). This runs on
  // every http/https/fetch call, so the cheap host/port test comes first and the path is only
  // split for patterns whose host or port already matched.
  private findDomainMatch(hostname: string, port: number | undefined, path: string | undefined): CoolhandMatchedPattern | null {
    let pathname: string | undefined;
    // Hostnames are case-insensitive, and `options.hostname` reaches us exactly as the host
    // app wrote it (only URL-derived hostnames are already lowercased).
    // Also drops a trailing dot: `api.openai.com.` is the same DNS name as `api.openai.com`.
    const lowerHostname = normalizeHostname(hostname);
    for (const pattern of this.apiPatterns) {
      const matchedDomain = pattern.domains.find((domain) => this.hostnameMatchesDomain(lowerHostname, domain));
      const portMatches = pattern.requiresPathMatch === true && port !== undefined && pattern.ports?.includes(port) === true;
      if (matchedDomain === undefined && !portMatches) { continue; }

      if (!pattern.requiresPathMatch) {
        if (matchedDomain === undefined) { continue; }
        return { pattern, matchType: 'domain', matchValue: matchedDomain };
      }

      if (path === undefined) { continue; }
      pathname ??= normalizeMatchPath(path);
      const requestPathname = pathname;
      const matchedPath = pattern.paths?.find((entry) => this.pathnameMatchesEntry(requestPathname, entry));
      if (matchedPath === undefined) { continue; }

      return matchedDomain !== undefined
        ? { pattern, matchType: 'domain', matchValue: matchedDomain }
        : { pattern, matchType: 'path', matchValue: matchedPath };
    }
    return null;
  }

  private matchesFromOptions(options: CoolhandRequestOptions): CoolhandMatchedPattern | null {
    const hostname = options.hostname || options.host || '';
    // Node accepts a numeric string for `port`; normalize so `ports` compares reliably.
    const port = Number(options.port) || undefined;
    return this.findDomainMatch(hostname, port, this.pathFromOptions(options));
  }

  private pathFromOptions(options: CoolhandRequestOptions): string | undefined {
    if (options.path) { return options.path; } // normalized in findDomainMatch
    const full = options.href || options.url;
    if (full) {
      try { return new URL(full).pathname; } catch { return undefined; }
    }
    return undefined;
  }

  // Defense in depth: a bug in any matcher (e.g. malformed apiPatterns surviving
  // load-time validation) must never break the host app's networking — this is the
  // hot path called from every patched http/https/fetch entry point.
  private safeMatch(fn: () => CoolhandMatchedPattern | null): CoolhandMatchedPattern | null {
    try {
      return fn();
    } catch (error) {
      if (!this.silent) { console.warn(`⚠️  Coolhand: pattern matching failed, request will not be monitored:`, (error as Error).message); }
      return null;
    }
  }

  public async matchesAPIPattern(options: CoolhandRequestOptions | string | URL): Promise<CoolhandMatchedPattern | null> {
    return this.safeMatch(() => {
      this.ensureInitialized();

      if (typeof options === 'string') {
        return this.matchesAPIPatternFromURL(options);
      }

      if (options instanceof URL) {
        return this.matchesAPIPatternFromURL(options.toString());
      }

      return this.matchesFromOptions(options);
    });
  }

  // Synchronous version for backwards compatibility (uses cached patterns)
  public matchesAPIPatternSync(options: CoolhandRequestOptions | string | URL): CoolhandMatchedPattern | null {
    return this.safeMatch(() => {
      if (typeof options === 'string') {
        return this.matchesAPIPatternFromURL(options);
      }

      if (options instanceof URL) {
        return this.matchesAPIPatternFromURL(options.toString());
      }

      return this.matchesFromOptions(options);
    });
  }

  public matchesAPIPatternFromURL(url: string): CoolhandMatchedPattern | null {
    return this.safeMatch(() => {
      let urlObj: URL;
      try {
        urlObj = new URL(url);
      } catch {
        // Unparseable URL — no hostname can be reliably/safely anchored, so there is
        // nothing left to match against. Every call site already treats `null` as
        // "not one of our providers, pass through unmonitored," which is the correct,
        // safe behavior here — see issue #171 (unanchored substring fallback let
        // e.g. "notopenai.com" or "evil.com/openai.com/x" falsely match). Scoped to just
        // the URL constructor so an unrelated bug in the matching loops below (e.g.
        // corrupted apiPatterns) still escapes to safeMatch's warning instead of being
        // silently swallowed here too.
        return null;
      }

      const domainMatch = this.findDomainMatch(urlObj.hostname, Number(urlObj.port) || undefined, urlObj.pathname);
      if (domainMatch) { return domainMatch; }

      // Check path matches (only for patterns that explicitly opt in to
      // cross-domain path matching — see CoolhandAPIPattern.allowPathMatchAcrossDomains)
      for (const pattern of this.apiPatterns) {
        if (pattern.paths && pattern.allowPathMatchAcrossDomains) {
          for (const pathPattern of pattern.paths) {
            if (normalizeMatchPath(urlObj.pathname).includes(pathPattern)) {
              return {
                pattern,
                matchType: 'path',
                matchValue: pathPattern
              };
            }
          }
        }
      }

      return null;
    });
  }

  // http(s).request accepts `options.headers` as an array too — either flat
  // (`['Authorization', 'Bearer ...']`) or as `[name, value]` pairs — whose Object.entries() keys
  // would be array indexes, so nothing below would ever match a credential header.
  private static headerEntries(headers: unknown): Array<[string, unknown]> {
    if (!Array.isArray(headers)) {
      return Object.entries((headers ?? {}) as Record<string, unknown>);
    }
    if (headers.some((item) => Array.isArray(item))) {
      return headers.filter((item): item is [string, unknown] => Array.isArray(item) && typeof item[0] === 'string');
    }
    const entries: Array<[string, unknown]> = [];
    for (let i = 0; i + 1 < headers.length; i += 2) {
      if (typeof headers[i] === 'string') { entries.push([headers[i], headers[i + 1]]); }
    }
    return entries;
  }

  public sanitizeHeaders(headers: any, pattern?: CoolhandAPIPattern): Record<string, any> {
    // Repeated names (flat/pair arrays can repeat one) are collected first and joined by the
    // normalization pass below; a Map keeps this linear and immune to names like `constructor`
    // colliding with Object.prototype.
    const collected = new Map<string, unknown[]>();
    for (const [key, value] of PatternMatchingService.headerEntries(headers)) {
      const name = key.toLowerCase();
      const values = collected.get(name);
      if (values) { values.push(value); } else { collected.set(name, [value]); }
    }
    const sanitized: Record<string, any> = Object.fromEntries(
      Array.from(collected, ([name, values]) => [name, values.length === 1 ? values[0] : values.flat()])
    );

    // Default sanitization rules — applied unconditionally, independent of pattern match
    for (const headerName of DEFAULT_REDACTED_HEADERS) {
      if (sanitized[headerName] !== undefined) {
        sanitized[headerName] = '[REDACTED]';
      }
    }
    for (const headerName of Object.keys(sanitized)) {
      if (sanitized[headerName] !== undefined && isCredentialHeaderName(headerName)) {
        sanitized[headerName] = '[REDACTED]';
      }
    }

    // Pattern-specific sanitization
    if (pattern?.headers) {
      for (const [headerKey, redactionValue] of Object.entries(pattern.headers)) {
        const lowerKey = headerKey.toLowerCase();
        if (sanitized[lowerKey]) {
          sanitized[lowerKey] = redactionValue;
        }
      }
    }

    // Normalize header arrays to strings
    for (const key of Object.keys(sanitized)) {
      const val = sanitized[key];
      if (Array.isArray(val)) {
        sanitized[key] = val.length === 1 ? val[0] : val.join(', ');
      }
    }

    return sanitized;
  }

  // Compared via normalizeKey (lowercased, `_`/`-` stripped) so `accessToken`, `access_token` and
  // `access-token` are all one entry.
  // x-goog-api-key is normally sent as a header (already redacted via sanitizeHeaders/
  // api-patterns.json) — included here too as defense-in-depth for callers that pass it
  // as a query param instead. X-Amz-Signature/X-Amz-Credential are genuinely query params
  // on AWS SigV4-presigned URLs. subscription-key is APIM's query-param form of the
  // Ocp-Apim-Subscription-Key header (Azure Cognitive Services / AI Foundry family).
  private static readonly SENSITIVE_QUERY_PARAMS = new Set([
    'key', 'api_key', 'apikey', 'token', 'access_token', 'secret',
    'password', 'signature', 'sig', 'x-goog-api-key',
    'x-amz-signature', 'x-amz-credential', 'x-amz-security-token',
    'subscription-key', 'ocp-apim-subscription-key', 'x-api-key', 'client_secret', 'refresh_token', 'id_token', 'authorization',
    'api_token', 'auth_token', 'bearer_token', 'secret_key', 'private_key', 'access_key', 'auth', 'bearer', 'pwd',
    'x-goog-signature', 'x-goog-credential', 'session_token', 'oauth_token', 'passwd', 'secret_access_key'
  ].map((name) => PatternMatchingService.normalizeKey(name)));

  public sanitizeURL(url: string): string {
    // Untyped callers (and the manual `logRequest` path) can hand over a non-string; log it as text
    // rather than throwing, and never as the literal words "undefined"/"null".
    if (url === undefined || url === null) { return ''; }
    if (typeof url !== 'string') {
      try { url = String(url); } catch { return ''; }
    }
    try {
      const urlObj = new URL(url);
      // A scheme-less `user:pass@host/v1` parses as an opaque `user:` URL with no host (and
      // `file:` URLs have none either); the lexical path below handles those.
      if (!urlObj.host) { return PatternMatchingService.redactUnparsableURL(url); }
      let redacted = false;
      // `https://user:pass@host/...` — userinfo is a credential too.
      if (urlObj.username || urlObj.password) {
        urlObj.username = '';
        urlObj.password = '';
        redacted = true;
      }
      if (urlObj.search) {
        // Rebuilt in one pass rather than calling searchParams.set() per sensitive name: set() has
        // to drop every duplicate of that name and is quadratic on a URL with many repeated params.
        const params = new URLSearchParams();
        let paramRedacted = false;
        for (const [name, value] of urlObj.searchParams) {
          if (PatternMatchingService.SENSITIVE_QUERY_PARAMS.has(PatternMatchingService.normalizeKey(name))) {
            params.append(name, '[REDACTED]');
            paramRedacted = true;
          } else {
            params.append(name, value);
          }
        }
        if (paramRedacted) {
          urlObj.search = params.toString();
          redacted = true;
        }
      }
      return redacted ? urlObj.toString() : url;
    } catch {
      return PatternMatchingService.redactUnparsableURL(url);
    }
  }

  // Lexical counterpart for what `new URL()` can't parse: strips `//user:pass@` (or scheme-less
  // `user:pass@`) userinfo, then redacts the query string by name.
  private static redactUnparsableURL(url: string): string {
    // Opaque schemes carry no authority, so an `@` there is part of the address, not userinfo.
    if (/^(?:mailto|data|tel|urn|about|javascript|blob|sips?|xmpp|sms|geo|magnet|im):/i.test(url)) {
      return PatternMatchingService.redactUnparsableURLQuery(url);
    }
    // The authority runs to the first `/`, and the userinfo to the last `@` in it, so a password
    // holding an unescaped `?` or `#` (which is why such a URL fails to parse) is still stripped.
    // A scheme-less `host?next=a:b@c.com` has its `:` after the query starts, so it is not userinfo,
    // and `host:8080?email=a@b.com` has a bare port (digits then `?`/`#`/end) after its `:`, so neither is.
    // Records whether the stripped span ran across a `?` or `#`: then it may have swallowed the start of
    // the real query (`//host?e=a@b.com&key=SECRET`), taking the sensitive names in it out of reach.
    let crossedQuery = false;
    const strip = (pattern: RegExp, replacement: string): string => url.replace(pattern, (match, ...groups) => {
      crossedQuery ||= /[?#]/.test(match.slice(typeof groups[0] === 'string' ? groups[0].length : 0));
      return replacement.replace('$1', typeof groups[0] === 'string' ? groups[0] : '');
    });
    let withoutUserinfo: string;
    let headOnly: RegExp;
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url) || url.startsWith('//')) {
      withoutUserinfo = strip(/^((?:[a-z][a-z0-9+.-]*:)?\/\/)[^/]*@/i, '$1');
      if (withoutUserinfo === url) {
        // A `user:pa/ss@host` password holding an unescaped `/` ends the authority early. Strip it too,
        // rather than leave the credential in a URL that can't be parsed anyway. (The user part excludes
        // `:` so only the first colon is tried; otherwise a URL of many colons would backtrack quadratically.)
        withoutUserinfo = strip(/^((?:[a-z][a-z0-9+.-]*:)?\/\/)[^/@?#:]*:[^?#]*@/i, '$1');
      }
      headOnly = /^((?:[a-z][a-z0-9+.-]*:)?\/\/)[^/?#]*@/i;
    } else {
      // A `/` after a non-numeric first segment is treated as part of the password (`user:pa/ss@host`).
      withoutUserinfo = strip(/^[^/?#:]*:(?!\d+(?:[/?#]|$)).+@/, '');
      headOnly = /^[^/?#:]*:(?!\d+(?:[/?#]|$))[^?#]*@/;
    }
    if (crossedQuery) {
      // Ambiguous: `?` could belong to a password or open the query. If the query read that way names a
      // secret, redact that reading (with any userinfo before the `?` still stripped) rather than lose it.
      const asQuery = PatternMatchingService.redactUnparsableURLQuery(url);
      if (asQuery !== url) {
        return asQuery.replace(headOnly, (_match, prefix: unknown) => (typeof prefix === 'string' ? prefix : ''));
      }
    }
    return PatternMatchingService.redactUnparsableURLQuery(withoutUserinfo);
  }

  // `new URL()` rejects relative or scheme-less URLs (`/v1/chat?key=...`, `api.example.com/v1?key=...`),
  // which a manual `logRequest()` submission may carry. Their query string is still redacted by name.
  private static redactUnparsableURLQuery(url: string): string {
    const queryStart = url.indexOf('?');
    if (queryStart === -1) { return url; }
    const hashStart = url.indexOf('#', queryStart);
    const queryEnd = hashStart === -1 ? url.length : hashStart;
    const params = new URLSearchParams(url.slice(queryStart + 1, queryEnd));
    const rebuilt = new URLSearchParams();
    let redacted = false;
    for (const [name, value] of params) {
      if (PatternMatchingService.SENSITIVE_QUERY_PARAMS.has(PatternMatchingService.normalizeKey(name))) {
        rebuilt.append(name, '[REDACTED]');
        redacted = true;
      } else {
        rebuilt.append(name, value);
      }
    }
    return redacted ? `${url.slice(0, queryStart + 1)}${rebuilt.toString()}${url.slice(queryEnd)}` : url;
  }

  // Substrings (not exact key names) so e.g. Elasticsearch's `encoded_api_key` is caught
  // even though it isn't literally `api_key`. Normalized/compared with separators stripped
  // so `connection_string` and `connectionString` are both caught by one entry.
  private static readonly CREDENTIAL_KEY_FRAGMENTS = ['key', 'secret', 'password', 'passwd', 'pwd', 'token', 'credential', 'connectionstring'];

  private static normalizeKey(key: string): string {
    return key.toLowerCase().replace(/[_-]/g, '');
  }

  // Credential-bearing keys that are redacted wherever they appear in a body, normalized as above:
  //  - Anthropic `mcp_servers[].authorization_token`
  //  - OpenAI realtime `client_secret` (an ephemeral key returned in *response* bodies)
  private static readonly ALWAYS_REDACTED_BODY_KEYS = new Set(['authorizationtoken', 'clientsecret']);

  // Generic credential names (OAuth token responses, login forms), redacted anywhere in a body but
  // only when the value is a string — a tool schema such as `{ password: { type: 'string' } }` has
  // an object value and is ordinary data. Deliberately not bare `key`/`token`, which are common
  // data keys (e.g. logprobs `{ token: 'hi' }`). Also deliberately not `pwd`: in agent and shell tool
  // payloads it is the working directory (`{ pwd: '/home/me/project' }`), so redacting it would blank
  // ordinary data. It is still redacted as a URL query parameter and inside `data_sources`.
  private static readonly ALWAYS_REDACTED_BODY_STRING_KEYS = new Set([
    'accesstoken', 'refreshtoken', 'idtoken', 'apikey', 'xapikey', 'password', 'secret', 'secretkey', 'privatekey',
    'apitoken', 'authtoken', 'bearertoken', 'accesskey', 'sessiontoken', 'passwd', 'secretaccesskey', 'oauthtoken',
    'newpassword', 'oldpassword', 'currentpassword', 'confirmpassword', 'passwordconfirmation',
    'openaiapikey', 'anthropicapikey', 'awssessiontoken', 'awssecretaccesskey',
    'googleapikey', 'anthropicauthtoken', 'githubtoken', 'apisecret'
  ]);

  // A repeated FormData field (`formDataToText`) or a list of secrets arrives as an array of strings.
  // Any string element is enough (fail closed): a mixed array such as `['hunter2', 1]` still holds a secret,
  // and so does a nested one (`[['hunter2']]`).
  private static isStringOrStringArray(val: unknown, depth = 0): boolean {
    if (typeof val === 'string') { return true; }
    return Array.isArray(val)
      && depth < PatternMatchingService.MAX_BODY_DEPTH
      && val.some((item) => PatternMatchingService.isStringOrStringArray(item, depth + 1));
  }

  // Names only meaningful as a form field, where a bare value is the credential (RFC 7009 revocation
  // / RFC 7662 introspection `token=...`, JWT-bearer `assertion=...`). Not applied to JSON bodies.
  private static readonly FORM_ONLY_CREDENTIAL_KEYS = new Set(['token', 'assertion', 'clientassertion']);

  // Rails/PHP-style bracketed names (`user[password]`, `password[]`) name a credential by any segment.
  // Shared by the form-urlencoded path and by FormData fields (which reach us as JSON keys of that shape).
  private static matchesCredentialName(
    name: string,
    names: ReadonlySet<string>,
    normalizedName: string = PatternMatchingService.normalizeKey(name)
  ): boolean {
    if (names.has(normalizedName)) { return true; }
    if (!name.includes('[')) { return false; }
    return name
      .split(/[[\]]+/)
      .some((segment) => segment.trim() !== '' && names.has(PatternMatchingService.normalizeKey(segment.trim())));
  }

  private static isCredentialStringKey(name: string, normalizedName?: string): boolean {
    return PatternMatchingService.matchesCredentialName(name, PatternMatchingService.ALWAYS_REDACTED_BODY_STRING_KEYS, normalizedName);
  }

  private static isFormCredentialKey(name: string): boolean {
    const normalizedName = PatternMatchingService.normalizeKey(name);
    return PatternMatchingService.isCredentialStringKey(name, normalizedName)
      || PatternMatchingService.matchesCredentialName(name, PatternMatchingService.ALWAYS_REDACTED_BODY_KEYS, normalizedName)
      || PatternMatchingService.matchesCredentialName(name, PatternMatchingService.FORM_ONLY_CREDENTIAL_KEYS, normalizedName);
  }

  // An `application/x-www-form-urlencoded` body (`grant_type=refresh_token&refresh_token=...`, the
  // usual OAuth token request) reaches sanitizeBody as a plain string. It is told apart from JSON by
  // not starting with `{`, `[` or `"` (a truncated or malformed JSON body does); whitespace or quotes
  // inside a value (an un-encoded client) must not disable it, or the credential would be logged.
  // Returns the input untouched when no field is redacted.
  private static redactFormEncodedFields(rawText: string): string {
    const text = rawText.trim();
    if (!text.includes('=') || /^[{["]/.test(text)) { return rawText; }
    let changed = false;
    const redacted = text
      .split('&')
      .map((pair) => {
        const eq = pair.indexOf('=');
        if (eq === -1) { return pair; }
        let name = pair.slice(0, eq).replace(/\+/g, ' ');
        try {
          name = decodeURIComponent(name);
        } catch {
          // A malformed escape elsewhere in the name must not hide the bracketed credential segment.
          name = name.replace(/%5B/gi, '[').replace(/%5D/gi, ']');
        }
        // `user[password]`, `password[]` and `user[password][]` all name a credential field.
        if (!PatternMatchingService.isFormCredentialKey(name.trim())) { return pair; }
        changed = true;
        return `${pair.slice(0, eq + 1)}[REDACTED]`;
      })
      .join('&');
    return changed ? redacted : rawText;
  }

  // `;name=value` header parameters. The first treats `\` as an escape; the second does not, for a
  // client that writes a literal backslash (`filename="C:\dir\"`) where the first would swallow the closing quote.
  private static readonly MULTIPART_PARAM_PATTERNS = [
    /;\s*([\w*-]+)\s*=\s*(?:"((?:\\.|[^"\\])*)"|([^;\s]*))/g,
    /;\s*([\w*-]+)\s*=\s*(?:"([^"]*)"|([^;\s]*))/g,
  ];

  // A `multipart/form-data` body (file uploads, e.g. audio transcription) reaches sanitizeBody as a
  // plain string with no content type, so it is recognized by shape: a `--boundary` delimiter line
  // (after an optional preamble) followed within a few header lines by `Content-Disposition:
  // form-data`. The values of credential-named parts are replaced (`name="api_key"`,
  // `user[password]`, ...), keeping the framing so the rest of the body still reads. Returns `null`
  // when the text isn't multipart, and the input untouched when no part is redacted.
  private static redactMultipartFields(text: string): string | null {
    // The header-line count is bounded so a pile of `--x` lines can't make the scan quadratic.
    const delimiterMatch = /(?:^\s*|\n)(--[^\r\n]{1,200})\r?\n(?:[^\r\n]*\r?\n){0,4}?content-disposition:\s*form-data/i.exec(text);
    if (!delimiterMatch) { return null; }

    // Transport padding after the delimiter is allowed (RFC 2046), so it is trimmed before matching.
    // Only a delimiter at the start of a line splits: a short boundary (`--B`) must not cut through
    // part content that happens to contain it, which would leave a secret fragment unredacted.
    const delimiter = delimiterMatch[1].trimEnd();
    // A line-start lookbehind of `^\s*|\n` would rescan back over every whitespace run in a part
    // (quadratic on a large whitespace-heavy upload), so leading whitespace is peeled off instead.
    const leading = /^\s*/.exec(text)?.[0] ?? '';
    const delimiterPattern = new RegExp(
      `(?<=^|\\n)${delimiter.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=(?:--)?[ \\t]*(?:\\r?\\n|$))`
    );
    let changed = false;
    const redacted = text
      .slice(leading.length)
      .split(delimiterPattern)
      .map((piece, index) => {
        // The first piece is the preamble; a piece starting `--` is the closing delimiter.
        if (index === 0 || piece.startsWith('--')) { return piece; }
        const separator = /\r?\n\r?\n/.exec(piece);
        if (!separator) { return piece; }
        const headers = piece.slice(0, separator.index);
        // Header parameters are tokenized in sequence, so a quoted value (`filename="x; name=y"`,
        // `name="a\"b"`) is consumed whole and can't be mistaken for the part name. `name*=UTF-8''api_key`
        // is the RFC 5987 form; its charset/language prefix is dropped.
        // Every `name` / `name*` parameter is checked, not just the first: receivers disagree on which
        // wins when both (or a duplicate) are present, so a decoy first name must not hide the real one.
        // A second pass without backslash escapes covers a client that writes a literal backslash
        // (`filename="C:\dir\"`), where the escape-aware pass would swallow the closing quote.
        const isCredentialPart = PatternMatchingService.MULTIPART_PARAM_PATTERNS
          .some((paramPattern, pass) => Array.from(headers.matchAll(paramPattern)).some((param) => {
            const key = param[1].toLowerCase();
            if (key !== 'name' && key !== 'name*') { return false; }
            // An unquoted value may still be wrapped in single quotes by a non-browser client.
            let name = (param[2] ?? param[3].replace(/^'(.*)'$/, '$1'));
            if (pass === 0) { name = name.replace(/\\(.)/g, '$1'); }
            if (key === 'name*') { name = name.replace(/^[^']*'[^']*'/, ''); }
            try {
              name = decodeURIComponent(name);
            } catch { /* keep the raw name */ }
            return PatternMatchingService.isFormCredentialKey(name.trim());
          }));
        const valueStart = separator.index + separator[0].length;
        const value = piece.slice(valueStart);
        const trailingNewline = /\r?\n$/.exec(value)?.[0] ?? '';
        if (isCredentialPart) {
          changed = true;
          return `${piece.slice(0, valueStart)}[REDACTED]${trailingNewline}`;
        }
        // A part can itself carry a form-urlencoded value (`grant_type=x&client_secret=...`); the
        // whole-body form pass is skipped for multipart, so that part value is scrubbed here.
        const plainValue = value.slice(0, value.length - trailingNewline.length);
        const scrubbed = PatternMatchingService.redactFormEncodedFields(plainValue);
        if (scrubbed === plainValue) { return piece; }
        changed = true;
        return `${piece.slice(0, valueStart)}${scrubbed}${trailingNewline}`;
      })
      .join(delimiter);
    return changed ? leading + redacted : text;
  }

  // `authorization` / `headers` are only credentials on an MCP tool/server definition — OpenAI
  // Responses MCP tools carry `{ type: 'mcp', server_url, authorization, headers }`. Scoped to
  // those objects because a bare `headers` or `authorization` key elsewhere (tool schemas, message
  // content) is ordinary data.
  private static readonly MCP_CREDENTIAL_KEYS = new Set(['authorization', 'headers']);

  // Deeper subtrees are replaced rather than walked, so a pathologically nested body can't blow the
  // stack — and, failing closed, whatever is in them is never logged.
  private static readonly MAX_BODY_DEPTH = 64;

  private static isMcpDefinition(node: Record<string, unknown>): boolean {
    return node.type === 'mcp' || 'server_url' in node || 'serverUrl' in node || 'server_label' in node || 'serverLabel' in node;
  }

  // Credentials that appear in request/response bodies rather than headers/URLs, which
  // sanitizeHeaders/sanitizeURL never see:
  //  - Azure OpenAI's "On Your Data" feature embeds datastore credentials under
  //    data_sources/dataSources (e.g. an Azure AI Search admin key, or a Cosmos/Mongo connection
  //    string). Scoped to that subtree so message content and tool schemas outside it stay
  //    verbatim. See issue #245.
  //  - MCP server/tool credentials and realtime client secrets (see the key sets above).
  private redactBodyCredentials(value: unknown, insideDataSources: boolean, depth: number): unknown {
    if (depth > PatternMatchingService.MAX_BODY_DEPTH) {
      return '[REDACTED: nested too deeply]';
    }

    if (Array.isArray(value)) {
      return value.map((item) => this.redactBodyCredentials(item, insideDataSources, depth + 1));
    }

    if (value && typeof value === 'object') {
      const node = value as Record<string, unknown>;
      const isMcp = PatternMatchingService.isMcpDefinition(node);
      const result: Record<string, unknown> = {};
      for (const [key, val] of Object.entries(node)) {
        const normalizedKey = PatternMatchingService.normalizeKey(key);
        const nowInside = insideDataSources || normalizedKey === 'datasources';
        const redact =
          (nowInside && PatternMatchingService.CREDENTIAL_KEY_FRAGMENTS.some((fragment) => normalizedKey.includes(fragment))) ||
          PatternMatchingService.matchesCredentialName(key, PatternMatchingService.ALWAYS_REDACTED_BODY_KEYS, normalizedKey) ||
          (PatternMatchingService.isCredentialStringKey(key, normalizedKey) && PatternMatchingService.isStringOrStringArray(val)) ||
          (isMcp && PatternMatchingService.MCP_CREDENTIAL_KEYS.has(normalizedKey));
        const next = redact ? '[REDACTED]' : this.redactBodyCredentials(val, nowInside, depth + 1);
        if (key === '__proto__') {
          // A plain assignment would set the prototype and silently drop the key from the log.
          Object.defineProperty(result, key, { value: next, enumerable: true, writable: true, configurable: true });
        } else {
          result[key] = next;
        }
      }
      return result;
    }

    return value;
  }

  // Each letter of a credential word may also appear as a JSON `\\uXXXX` escape (`"pass\\u0077ord"`
  // is the key `password` once parsed), so the words are matched escape-aware rather than literally.
  private static escapeAwareWord(word: string): string {
    return Array.from(word)
      .map((ch) => {
        const hex = (c: string) => c.charCodeAt(0).toString(16).padStart(4, '0');
        return `(?:${ch}|\\\\u${hex(ch.toLowerCase())}|\\\\u${hex(ch.toUpperCase())})`;
      })
      .join('');
  }

  // The credential words, matched on their own (no surrounding context) so the scan is a single
  // linear pass; redactCredentialStrings then checks the quotes around each hit.
  private static readonly CREDENTIAL_WORD_PATTERN = (() => {
    const word = (w: string) => PatternMatchingService.escapeAwareWord(w);
    return new RegExp([
      word('key'), word('secret'), word('password'), word('token'), word('authorization'),
      `${word('connection')}(?:_|\\\\u005f)?${word('string')}`,
    ].join('|'), 'gi');
  })();

  // A key must be at most this many characters on either side of the credential word, so a stray
  // quote far away can't make a whole span of prose look like one key.
  private static readonly MAX_KEY_AFFIX = 200;

  // Replaces the string value of every `"<key containing a credential word>" : "..."` in an
  // unparseable body (malformed or truncated — a body that parses as JSON never reaches this). The
  // value may be unterminated: a body cut off at the capture cap can end mid-credential.
  //
  // Anchored on the key rather than tokenizing every string, so an unbalanced or stray quote
  // elsewhere can't flip string parity and hide a credential. Linear on adversarial input: credential
  // words are found in one pass, and the quotes around them come from a cursor that only moves
  // forward (each quote is visited once) — per-hit `indexOf`/`lastIndexOf` would rescan a long
  // quote-free span for every hit. Keys with an unescaped quote inside, or longer than MAX_KEY_AFFIX
  // around the word, are not matched.
  private redactCredentialStrings(text: string): string {
    const words = new RegExp(PatternMatchingService.CREDENTIAL_WORD_PATTERN);
    const keyTail = /\s*:\s*"/y;
    const maxAffix = PatternMatchingService.MAX_KEY_AFFIX;

    let prevQuote = -1; // last quote before the current word
    let nextQuote = text.indexOf('"'); // first quote at/after the current word
    const advanceTo = (position: number) => {
      while (nextQuote !== -1 && nextQuote < position) {
        prevQuote = nextQuote;
        nextQuote = text.indexOf('"', nextQuote + 1);
      }
    };

    let out = '';
    let last = 0;
    let match: RegExpExecArray | null;
    while ((match = words.exec(text)) !== null) {
      const wordEnd = match.index + match[0].length;
      advanceTo(match.index);
      if (prevQuote === -1 || nextQuote === -1) { continue; }
      if (match.index - prevQuote - 1 > maxAffix || nextQuote - wordEnd > maxAffix) { continue; }

      keyTail.lastIndex = nextQuote + 1;
      if (!keyTail.test(text)) { continue; }

      const valueStart = keyTail.lastIndex;
      let end = valueStart;
      while (end < text.length && text[end] !== '"') {
        end += text[end] === '\\' ? 2 : 1;
      }
      end = Math.min(end, text.length);
      out += text.slice(last, valueStart) + '[REDACTED]';
      last = end; // the closing quote (if any) is kept
      words.lastIndex = end;
    }
    return out + text.slice(last);
  }

  // Bodies reach us as strings whenever parseBody couldn't produce an object: a top-level JSON
  // array (re-joined as NDJSON), NDJSON itself, a BOM-prefixed document, or a body truncated at the
  // capture cap. They must be redacted like parsed bodies rather than logged verbatim.
  private sanitizeStringBody(text: string): string {
    const stripped = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;

    try {
      return JSON.stringify(this.redactBodyCredentials(JSON.parse(stripped), false, 0));
    } catch { /* not a single JSON document */ }

    const lines = stripped.split('\n');
    if (lines.length > 1) {
      try {
        return lines
          .map((line) => (line.trim() === '' ? line : JSON.stringify(this.redactBodyCredentials(JSON.parse(line), false, 0))))
          .join('\n');
      } catch { /* not NDJSON either */ }
    }

    // Multipart skips the form-urlencoded pass (it would split part content on `&`) but still gets
    // the key-name scrub, so a `"password": "..."` inside a JSON part is caught too.
    const multipart = PatternMatchingService.redactMultipartFields(stripped);
    if (multipart !== null) { return this.redactCredentialStrings(multipart); }

    // Unparseable (truncated, malformed): can't know the structure, so redact by key name instead.
    // Deliberately over-inclusive — a body we can't parse is safer over-redacted than leaked.
    return this.redactCredentialStrings(PatternMatchingService.redactFormEncodedFields(text));
  }

  public sanitizeBody(body: Record<string, unknown> | string | null): Record<string, unknown> | string | null {
    if (!body) {
      return body;
    }
    try {
      if (typeof body === 'string') {
        return this.sanitizeStringBody(body);
      }
      if (typeof body !== 'object') {
        return body;
      }
      return this.redactBodyCredentials(body, false, 0) as Record<string, unknown>;
    } catch (error) {
      if (!this.silent) { console.warn(`⚠️  Coolhand: body sanitization failed, request body will not be captured:`, (error as Error).message); }
      return null;
    }
  }

  public async getLoadedPatterns(): Promise<CoolhandAPIPattern[]> {
    this.ensureInitialized();
    return [...this.apiPatterns];
  }

  public async getPatternsCount(): Promise<number> {
    this.ensureInitialized();
    return this.apiPatterns.length;
  }

  // Synchronous versions for backwards compatibility
  public getLoadedPatternsSync(): CoolhandAPIPattern[] {
    return [...this.apiPatterns];
  }

  public getPatternsCountSync(): number {
    return this.apiPatterns.length;
  }
}