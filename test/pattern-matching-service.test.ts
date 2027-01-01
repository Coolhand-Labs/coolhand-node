import * as fs from 'fs';
import * as path from 'path';
import { PatternMatchingService } from '../src/services/PatternMatchingService';
import { CoolhandAPIPattern } from '../src/types';
import { DEFAULT_API_PATTERNS } from '../src/default-api-patterns';
import { getFetchRequestBody } from '../src/utils/fetch-request-helpers';
import { parseBody } from '../src/utils/parse-body';

// Mock fs module
jest.mock('fs');
jest.mock('path');

const mockFs = fs as jest.Mocked<typeof fs>;
const mockPath = path as jest.Mocked<typeof path>;

describe('PatternMatchingService', () => {
  let service: PatternMatchingService;

  const mockPatterns = {
    patterns: [
      {
        name: "OpenAI",
        domains: ["openai.com", "api.openai.com"],
        paths: ["/v1/chat/completions", "/v1/completions"],
        headers: {
          "authorization": "[REDACTED]",
          "openai-api-key": "[REDACTED]"
        }
      },
      {
        name: "Anthropic",
        domains: ["api.anthropic.com"],
        paths: ["/v1/messages"],
        headers: {
          "x-api-key": "[REDACTED]"
        }
      },
      {
        name: "TestAPI",
        domains: ["test.api.com"],
        // No paths defined for this pattern
        headers: {
          "api-key": "[REDACTED]"
        }
      },
      {
        name: "Google AI",
        domains: ["generativelanguage.googleapis.com"],
        paths: ["/v1/models", "/v1beta/models", ":generateContent", ":streamGenerateContent", ":countTokens", ":embedContent"],
        headers: {
          "authorization": "[REDACTED]",
          "x-goog-api-key": "[REDACTED]"
        }
      }
    ]
  };

  beforeEach(() => {
    jest.clearAllMocks();

    // Mock console methods
    jest.spyOn(console, 'warn').mockImplementation();
    jest.spyOn(console, 'error').mockImplementation();

    // Default path mocks
    mockPath.join.mockReturnValue('/mock/path/api-patterns.json');
    mockPath.resolve.mockImplementation((p) => `/resolved/${p}`);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('Constructor and Pattern Loading', () => {
    it('should load the built-in default patterns without touching the filesystem', () => {
      service = new PatternMatchingService();

      expect(mockFs.existsSync).not.toHaveBeenCalled();
      expect(mockFs.readFileSync).not.toHaveBeenCalled();
      expect(service.getPatternsCountSync()).toBe(DEFAULT_API_PATTERNS.length);
      expect(service.getLoadedPatternsSync()).toEqual(DEFAULT_API_PATTERNS);
    });

    it('should give each instance its own copy of the default patterns', () => {
      const first = new PatternMatchingService();
      first.getLoadedPatternsSync()[0].domains.push('mutated.example.com');
      (first as any).apiPatterns[0].domains.push('mutated.example.com');

      expect(new PatternMatchingService().getLoadedPatternsSync()).toEqual(DEFAULT_API_PATTERNS);
    });

    it('should load custom patterns file when specified', () => {
      mockFs.existsSync.mockReturnValue(true);
      mockFs.readFileSync.mockReturnValue(JSON.stringify(mockPatterns));

      service = new PatternMatchingService('./custom-patterns.json');

      expect(mockPath.resolve).toHaveBeenCalledWith('./custom-patterns.json');
      expect(mockFs.existsSync).toHaveBeenCalledWith('/resolved/./custom-patterns.json');
      expect(service.getPatternsCountSync()).toBe(4);
    });

    it('should handle missing custom patterns file gracefully', () => {
      mockFs.existsSync.mockReturnValue(false);

      service = new PatternMatchingService('./custom-patterns.json');

      expect(console.warn).toHaveBeenCalledWith(
        expect.stringContaining('API patterns file not found')
      );
      // Should fall back to the built-in default patterns — see #167
      expect(service.getPatternsCountSync()).toBe(DEFAULT_API_PATTERNS.length);

      // The service must remain usable/monitoring must still work after falling back.
      const result = service.matchesAPIPatternSync('https://api.openai.com/v1/chat/completions');
      expect(result).toMatchObject({ pattern: expect.objectContaining({ name: 'OpenAI' }) });
    });

    it('should handle invalid JSON in custom patterns file', () => {
      mockFs.existsSync.mockReturnValue(true);
      mockFs.readFileSync.mockReturnValue('invalid json');

      service = new PatternMatchingService('./custom-patterns.json');

      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining('Error loading API patterns'),
        expect.any(String)
      );
      expect(service.getPatternsCountSync()).toBe(DEFAULT_API_PATTERNS.length);
    });

    it('should handle file system errors', () => {
      mockFs.existsSync.mockImplementation(() => {
        throw new Error('File system error');
      });

      service = new PatternMatchingService('./custom-patterns.json');

      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining('Error loading API patterns'),
        'File system error'
      );
      expect(service.getPatternsCountSync()).toBe(DEFAULT_API_PATTERNS.length);
    });
  });

  describe('Patterns File Shape Validation', () => {
    const shapeInvalidCases: Array<[string, unknown]> = [
      ['missing patterns key', {}],
      ['patterns is null', { patterns: null }],
      ['patterns is not an array', { patterns: 'oops' }],
      ['root is a bare array', [{ name: 'OpenAI', domains: ['api.openai.com'] }]],
      ['a pattern entry is missing domains', { patterns: [{ name: 'NoDomains' }] }],
      ['a pattern entry has non-array domains', { patterns: [{ name: 'BadDomains', domains: 'api.openai.com' }] }],
      ['a pattern entry has a non-string domain', { patterns: [{ name: 'BadDomain', domains: [null] }] }],
      ['a pattern entry has non-array paths', { patterns: [{ name: 'BadPaths', domains: ['a.com'], paths: '/api/chat', requiresPathMatch: true }] }],
      ['a pattern entry has non-integer ports', { patterns: [{ name: 'BadPorts', domains: ['a.com'], ports: ['11434'], requiresPathMatch: true }] }]
    ];

    it.each(shapeInvalidCases)('falls back to default patterns when %s (custom patterns file)', (_label, badData) => {
      mockFs.existsSync.mockReturnValue(true);
      mockFs.readFileSync.mockReturnValue(JSON.stringify(badData));

      service = new PatternMatchingService('./custom-patterns.json');

      expect(service.getPatternsCountSync()).toBe(21);
      expect(() => service.matchesAPIPatternSync('https://api.openai.com/v1/chat/completions')).not.toThrow();
      expect(() => service.matchesAPIPatternFromURL('https://api.openai.com/v1/chat/completions')).not.toThrow();
    });
  });

  describe('Domain Pattern Matching', () => {
    beforeEach(() => {
      mockFs.existsSync.mockReturnValue(true);
      mockFs.readFileSync.mockReturnValue(JSON.stringify(mockPatterns));
      service = new PatternMatchingService('./mock-patterns.json');
    });

    it('should match URL string by domain', () => {
      const result = service.matchesAPIPatternSync('https://api.openai.com/v1/chat/completions');

      expect(result).toMatchObject({
        pattern: expect.objectContaining({ name: 'OpenAI' }),
        matchType: 'domain',
        matchValue: 'openai.com'
      });
    });

    it('should match URL object by domain', () => {
      const url = new URL('https://api.anthropic.com/v1/messages');
      const result = service.matchesAPIPatternSync(url);

      expect(result).toMatchObject({
        pattern: expect.objectContaining({ name: 'Anthropic' }),
        matchType: 'domain',
        matchValue: 'api.anthropic.com'
      });
    });

    it('should match RequestOptions object by domain', () => {
      const options = {
        hostname: 'api.openai.com',
        path: '/v1/completions',
        method: 'POST'
      };

      const result = service.matchesAPIPatternSync(options);

      expect(result).toMatchObject({
        pattern: expect.objectContaining({ name: 'OpenAI' }),
        matchType: 'domain',
        matchValue: 'openai.com'
      });
    });

    it('should match using host property when hostname is not available', () => {
      const options = {
        host: 'api.anthropic.com',
        path: '/v1/messages'
      };

      const result = service.matchesAPIPatternSync(options);

      expect(result).toMatchObject({
        pattern: expect.objectContaining({ name: 'Anthropic' }),
        matchType: 'domain',
        matchValue: 'api.anthropic.com'
      });
    });

    it('should match partial domain names', () => {
      const result = service.matchesAPIPatternSync('https://subdomain.api.openai.com/test');

      expect(result).toMatchObject({
        pattern: expect.objectContaining({ name: 'OpenAI' }),
        matchType: 'domain',
        matchValue: 'openai.com'
      });
    });

    it('should return null for non-matching domains', () => {
      const result = service.matchesAPIPatternSync('https://unknown-api.com/endpoint');

      expect(result).toBeNull();
    });

    it('should not match a hostname where the domain appears as a trailing substring', () => {
      const result = service.matchesAPIPatternSync('https://api.openai.com.attacker.net/health');

      expect(result).toBeNull();
    });

    it('should not match a hostname where the domain appears as a leading substring', () => {
      const result = service.matchesAPIPatternSync('https://my-openai.com.internal/health');

      expect(result).toBeNull();
    });

    it('should not match a hostname that merely contains the domain name without a label boundary', () => {
      const result = service.matchesAPIPatternSync('https://notopenai.com/health');

      expect(result).toBeNull();
    });
  });

  describe('Path Pattern Matching', () => {
    beforeEach(() => {
      mockFs.existsSync.mockReturnValue(true);
      mockFs.readFileSync.mockReturnValue(JSON.stringify(mockPatterns));
      service = new PatternMatchingService('./mock-patterns.json');
    });

    it('should NOT match by path across an unrelated domain by default (#162)', () => {
      const result = service.matchesAPIPatternFromURL('https://different-domain.com/v1/chat/completions');

      expect(result).toBeNull();
    });

    it('should prefer domain matching over path matching', () => {
      const result = service.matchesAPIPatternFromURL('https://api.openai.com/v1/messages');

      expect(result).toMatchObject({
        pattern: expect.objectContaining({ name: 'OpenAI' }),
        matchType: 'domain',
        matchValue: 'openai.com'
      });
    });

    it('should NOT match a partial path across an unrelated domain by default (#162)', () => {
      const result = service.matchesAPIPatternFromURL('https://other-domain.com/v1/chat/completions/stream');

      expect(result).toBeNull();
    });

    it('should handle patterns without paths', () => {
      const result = service.matchesAPIPatternFromURL('https://test.api.com/any/path');

      expect(result).toMatchObject({
        pattern: expect.objectContaining({ name: 'TestAPI' }),
        matchType: 'domain',
        matchValue: 'test.api.com'
      });
    });

    it('should NOT match unrelated internal/third-party hosts sharing a common path fragment (#162 exploit examples)', () => {
      expect(service.matchesAPIPatternFromURL('https://internal.corp.example.com/v1/messages')).toBeNull();
      expect(service.matchesAPIPatternFromURL('https://billing.example.com/api/v1/chat/completions')).toBeNull();
      expect(service.matchesAPIPatternFromURL('https://api.notanllm.com/v1/models?x=1')).toBeNull();
    });
  });

  describe('Cross-domain path matching (opt-in)', () => {
    const optInPatterns = {
      patterns: [
        {
          name: 'Legit Proxy',
          domains: ['legit.example.com'],
          paths: ['/v1/generate'],
          allowPathMatchAcrossDomains: true
        }
      ]
    };

    beforeEach(() => {
      mockFs.existsSync.mockReturnValue(true);
      mockFs.readFileSync.mockReturnValue(JSON.stringify(optInPatterns));
      service = new PatternMatchingService('./mock-patterns.json');
    });

    it('should match by path across an unrelated domain when the pattern opts in', () => {
      const result = service.matchesAPIPatternFromURL('https://my-proxy.example.net/v1/generate');

      expect(result).toMatchObject({
        pattern: expect.objectContaining({ name: 'Legit Proxy' }),
        matchType: 'path',
        matchValue: '/v1/generate'
      });
    });

    it('should still prefer domain matching over path matching when opted in', () => {
      const result = service.matchesAPIPatternFromURL('https://legit.example.com/v1/generate');

      expect(result).toMatchObject({
        pattern: expect.objectContaining({ name: 'Legit Proxy' }),
        matchType: 'domain',
        matchValue: 'legit.example.com'
      });
    });
  });

  describe('Path-anchored domain matching (requiresPathMatch, #245)', () => {
    // Mirrors the real "Azure AI Services" pattern: cognitiveservices.azure.com also serves
    // Speech/Vision/Language/Content Safety off the same domain, so a domain match alone must
    // not be enough — the path must also fall under one of the inference-only prefixes.
    const pathAnchoredPatterns = {
      patterns: [
        {
          name: 'Azure AI Services',
          domains: ['cognitiveservices.azure.com'],
          paths: ['/openai/', '/models/'],
          requiresPathMatch: true
        },
        {
          name: 'Azure OpenAI',
          domains: ['openai.azure.com']
        }
      ]
    };

    beforeEach(() => {
      mockFs.existsSync.mockReturnValue(true);
      mockFs.readFileSync.mockReturnValue(JSON.stringify(pathAnchoredPatterns));
      service = new PatternMatchingService('./mock-patterns.json');
    });

    it('matches a path-anchored domain when the path falls under an allowed prefix', () => {
      const result = service.matchesAPIPatternFromURL(
        'https://myresource.cognitiveservices.azure.com/openai/deployments/gpt-4/chat/completions?api-version=2024-02-01'
      );

      expect(result).toMatchObject({
        pattern: expect.objectContaining({ name: 'Azure AI Services' }),
        matchType: 'domain',
        matchValue: 'cognitiveservices.azure.com'
      });
    });

    it('matches the newer /openai/v1/... GA path via the same /openai/ prefix', () => {
      const result = service.matchesAPIPatternFromURL(
        'https://myresource.cognitiveservices.azure.com/openai/v1/chat/completions'
      );

      expect(result?.pattern.name).toBe('Azure AI Services');
    });

    it('does NOT match a path-anchored domain when the path is a different service on the same host', () => {
      const result = service.matchesAPIPatternFromURL(
        'https://myresource.cognitiveservices.azure.com/speechtotext/v3.1/transcriptions'
      );

      expect(result).toBeNull();
    });

    it('does NOT match a path-anchored domain when there is no path at all', () => {
      const result = service.matchesAPIPatternFromURL('https://myresource.cognitiveservices.azure.com/');

      expect(result).toBeNull();
    });

    it('applies the same restriction via the options-based (matchesAPIPatternSync) entry point', () => {
      const matched = service.matchesAPIPatternSync({
        hostname: 'myresource.cognitiveservices.azure.com',
        path: '/openai/deployments/gpt-4/chat/completions'
      });
      const unmatched = service.matchesAPIPatternSync({
        hostname: 'myresource.cognitiveservices.azure.com',
        path: '/vision/v3.2/analyze'
      });

      expect(matched?.pattern.name).toBe('Azure AI Services');
      expect(unmatched).toBeNull();
    });

    it('leaves unanchored patterns matching on any path (no requiresPathMatch)', () => {
      const result = service.matchesAPIPatternFromURL('https://myresource.openai.azure.com/anything/at/all');

      expect(result).toMatchObject({
        pattern: expect.objectContaining({ name: 'Azure OpenAI' }),
        matchType: 'domain'
      });
    });
  });

  describe('URL Parsing Error Handling', () => {
    beforeEach(() => {
      mockFs.existsSync.mockReturnValue(true);
      mockFs.readFileSync.mockReturnValue(JSON.stringify(mockPatterns));
      service = new PatternMatchingService('./mock-patterns.json');
    });

    it('returns null when URL parsing fails, even if the raw string contains a known domain', () => {
      // Issue #171: the catch-fallback used to do an unanchored substring match against the raw
      // URL string, reopening the exact bug class #117 fixed for the parseable-URL path. There is
      // no hostname left to safely anchor once URL parsing fails, so this must now return null.
      const result = service.matchesAPIPatternFromURL('invalid-url-with-openai.com');

      expect(result).toBeNull();
    });

    it('should return null for invalid URLs with no matching domains', () => {
      const result = service.matchesAPIPatternFromURL('invalid-url-no-match');

      expect(result).toBeNull();
    });

    it('does not match an unanchored substring resembling a known domain', () => {
      expect(service.matchesAPIPatternFromURL('notopenai.com')).toBeNull();
    });

    it('does not match a known domain embedded elsewhere in a malformed URL', () => {
      expect(service.matchesAPIPatternFromURL('evil.com/openai.com/x')).toBeNull();
    });

    it('does not match on an unparseable Request.toString() fallback value', () => {
      // Request has no custom toString(), so url.toString() on a Request instance yields
      // "[object Request]" — this reaches the catch-fallback on every fetch(new Request(...)) call.
      expect(service.matchesAPIPatternFromURL('[object Request]')).toBeNull();
    });
  });

  describe('Header Sanitization', () => {
    beforeEach(() => {
      mockFs.existsSync.mockReturnValue(true);
      mockFs.readFileSync.mockReturnValue(JSON.stringify(mockPatterns));
      service = new PatternMatchingService('./mock-patterns.json');
    });

    it('redacts credentials from flat array-form headers (http.request accepts them)', () => {
      const sanitized = service.sanitizeHeaders(['Authorization', 'Bearer sk-test123', 'Content-Type', 'application/json']);

      expect(sanitized).toEqual({ authorization: '[REDACTED]', 'content-type': 'application/json' });
    });

    it('redacts credentials from array-of-pairs headers and joins repeated names', () => {
      const sanitized = service.sanitizeHeaders([['X-Api-Key', 'secret'], ['Accept', 'a'], ['accept', 'b']]);

      expect(sanitized).toEqual({ 'x-api-key': '[REDACTED]', accept: 'a, b' });
    });

    it('ignores a dangling or non-string entry in a malformed flat header array', () => {
      expect(service.sanitizeHeaders(['Authorization', 'Bearer x', 'X-Orphan'])).toEqual({ authorization: '[REDACTED]' });
      expect(service.sanitizeHeaders([1, 2, 'Authorization', 'Bearer x'])).toEqual({ authorization: '[REDACTED]' });
    });

    it('strips a password holding an unescaped slash from an unparseable authority URL', () => {
      expect(service.sanitizeURL('https://svc:p/ass@internal.example.com/v1/chat?x=1')).toBe('https://internal.example.com/v1/chat?x=1');
    });

    it('strips a password holding an unescaped slash from a scheme-less userinfo URL', () => {
      expect(service.sanitizeURL('user:pa/ss@host.example.com/v1')).toBe('host.example.com/v1');
      expect(service.sanitizeURL('localhost:8080/v1/users/@me')).toBe('localhost:8080/v1/users/@me');
    });

    it('still redacts query secrets when an unparseable URL has an `@` inside its query', () => {
      expect(service.sanitizeURL('//api.example.com?contact=a@b.com&key=SECRET')).toBe('//api.example.com?contact=a%40b.com&key=%5BREDACTED%5D');
      expect(service.sanitizeURL('https://bad host?e=a@b.com&key=SECRET')).toBe('https://bad host?e=a%40b.com&key=%5BREDACTED%5D');
      expect(service.sanitizeURL('https://u:p@bad host?e=a@b&key=SECRET')).toBe('https://bad host?e=a%40b&key=%5BREDACTED%5D');
    });

    it('sanitizes an unparseable URL with a very long run of colons in linear time', () => {
      const start = Date.now();
      service.sanitizeURL(`https://h:${':'.repeat(200000)}`);
      expect(Date.now() - start).toBeLessThan(1000);
    });

    it('leaves host-less sip/xmpp address URLs alone', () => {
      expect(service.sanitizeURL('sip:alice@example.com')).toBe('sip:alice@example.com');
      expect(service.sanitizeURL('xmpp:user@host.example')).toBe('xmpp:user@host.example');
    });

    it('does not treat an empty password (`scheme:@scope/pkg`) as userinfo', () => {
      expect(service.sanitizeURL('npm:@scope/pkg')).toBe('npm:@scope/pkg');
    });

    it('does not mistake a scheme-less host:port followed by a query containing @ for userinfo', () => {
      expect(service.sanitizeURL('localhost:8080?email=a@b.com')).toBe('localhost:8080?email=a@b.com');
      expect(service.sanitizeURL('user:pass@host/v1')).toBe('host/v1');
    });

    describe('sanitizeURL never leaks userinfo from a URL it cannot parse or that carries no host', () => {
      it.each([
        'http://user:hunter2@a.com:99999/x',
        'http://user:hunter2@a.com:99999/x?key=s3cret#frag',
        '//user:hunter2@a.com:99999/x?key=s3cret',
        '  http://user:hunter2@a.com:99999/x?k=v',
        'http://user:hunter2@a.com:99999/x\n?k=v',
        'http://user:hu?nter2@a.com:99999/x',
        'http://user:hu#nter2@a.com:99999/x',
        'https://user:hu/nter2@a.com:99999/x',
        'user:hunter2@a.com:99999/x?k=v',
        'user:hu?nter2@a.com/x',
        'user:hu#nter2@a.com/x',
        'user:?hunter2@a.com/x',
        'user:#hunter2@a.com/x',
        'user:/hunter2@a.com/x',
        'user:/hun/ter2@a.com/x'
      ])('removes the password from %j', (input) => {
        expect(service.sanitizeURL(input)).not.toMatch(/hunter2|hu\?nter2|hu#nter2|hu\/nter2|hun\/ter2/);
      });

      it('does not keep a scheme-lookalike username as if it were a scheme', () => {
        expect(service.sanitizeURL('sk_live_abc:/pw@a.com/x')).not.toContain('pw');
        expect(service.sanitizeURL('sk-live:?pw@a.com/x')).not.toContain('pw');
      });

      it('does not throw on a non-string input, and does not log null/undefined as literal text', () => {
        expect(service.sanitizeURL(undefined as unknown as string)).toBe('');
        expect(service.sanitizeURL(null as unknown as string)).toBe('');
        expect(service.sanitizeURL(12345 as unknown as string)).toBe('12345');
        // An object with no toString makes String() throw; that must not escape.
        expect(service.sanitizeURL(Object.create(null) as unknown as string)).toBe('');
      });
    });

    it('strips userinfo credentials from URLs, with or without a query string', () => {
      expect(service.sanitizeURL('http://user:pass@localhost:11434/api/chat')).toBe('http://localhost:11434/api/chat');
      expect(service.sanitizeURL('https://user:pass@a.com/x?key=abc&q=1')).toBe('https://a.com/x?key=%5BREDACTED%5D&q=1');
      expect(service.sanitizeURL('https://a.com/x')).toBe('https://a.com/x');
    });

    it.each(['x-password', 'x-passwd', 'x-credentials', 'x-bearer', 'x-jwt', 'x-signature'])('redacts the %s header by name', (name) => {
      expect(service.sanitizeHeaders({ [name]: 'secret-value', accept: 'a' })).toEqual({ [name]: '[REDACTED]', accept: 'a' });
    });

    it('keeps a header named like an Object.prototype member as its own value', () => {
      expect(service.sanitizeHeaders(['constructor', 'a', 'constructor', 'b'])).toEqual({ constructor: 'a, b' });
      expect(service.sanitizeHeaders({ constructor: 'x' })).toEqual({ constructor: 'x' });
    });

    it('sanitizes headers with tens of thousands of repeated names in linear time', () => {
      const flat: string[] = [];
      for (let i = 0; i < 40_000; i++) { flat.push('X-Dup', 'v'); }
      const started = Date.now();
      const sanitized = service.sanitizeHeaders(flat);
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(String(sanitized['x-dup']).split(', ')).toHaveLength(40_000);
    });

    it.each(['api_token', 'auth_token', 'bearer_token', 'secret_key', 'private_key', 'access_key', 'auth', 'bearer', 'pwd'])(
      'redacts the %s query param', (param) => {
        expect(service.sanitizeURL(`https://a.com/x?${param}=abc&q=1`)).toContain(`${param}=%5BREDACTED%5D`);
      }
    );

    it('redacts a URL with tens of thousands of sensitive params in linear time', () => {
      const url = `https://a.com/x?${Array.from({ length: 100_000 }, () => 'key=1').join('&')}`;
      const started = Date.now();
      const out = service.sanitizeURL(url);
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(out).not.toContain('key=1');
    });

    it('redacts passwd/pwd/credential keys inside data_sources', () => {
      const body = { data_sources: [{ parameters: { passwd: 'a', PWD: 'b', credential: 'c', endpoint: 'https://x' } }] };
      expect(service.sanitizeBody(body)).toEqual({
        data_sources: [{ parameters: { passwd: '[REDACTED]', PWD: '[REDACTED]', credential: '[REDACTED]', endpoint: 'https://x' } }]
      });
    });

    it.each([
      'ocp-apim-subscription-key', 'api-key', 'x-api-key', 'client_secret', 'refresh_token', 'id_token', 'access-token',
      'X-Goog-Signature', 'X-Goog-Credential', 'session_token', 'oauth_token', 'passwd', 'secret_access_key'
    ])('redacts the %s query param', (param) => {
      expect(service.sanitizeURL(`https://a.com/x?${param}=abc&q=1`)).toContain(`${param}=%5BREDACTED%5D`);
      expect(service.sanitizeURL(`https://a.com/x?${param}=abc&q=1`)).toContain('q=1');
    });

    it('should apply default header sanitization', () => {
      const headers = {
        'authorization': 'Bearer sk-test123',
        'api-key': 'secret-key',
        'content-type': 'application/json'
      };

      const sanitized = service.sanitizeHeaders(headers);

      expect(sanitized).toEqual({
        'authorization': '[REDACTED]',
        'api-key': '[REDACTED]',
        'content-type': 'application/json'
      });
    });

    it('should apply pattern-specific sanitization', () => {
      const headers = {
        'authorization': 'Bearer sk-test123',
        'openai-api-key': 'sk-openai123',
        'content-type': 'application/json'
      };

      const pattern: CoolhandAPIPattern = {
        name: 'OpenAI',
        domains: ['openai.com'],
        headers: {
          'authorization': '[REDACTED]',
          'openai-api-key': '[REDACTED]'
        }
      };

      const sanitized = service.sanitizeHeaders(headers, pattern);

      expect(sanitized).toEqual({
        'authorization': '[REDACTED]',
        'openai-api-key': '[REDACTED]',
        'content-type': 'application/json'
      });
    });

    it('should handle case-insensitive header matching', () => {
      const headers = {
        'authorization': 'Bearer token',
        'x-api-key': 'secret'
      };

      const pattern: CoolhandAPIPattern = {
        name: 'Test',
        domains: ['test.com'],
        headers: {
          'authorization': '[REDACTED]',
          'x-api-key': '[REDACTED]'
        }
      };

      const sanitized = service.sanitizeHeaders(headers, pattern);

      expect(sanitized['authorization']).toBe('[REDACTED]');
      expect(sanitized['x-api-key']).toBe('[REDACTED]');
    });

    it('should redact capitalized header keys against default rules (#110)', () => {
      const headers = {
        'Authorization': 'Bearer sk-CAPITALIZED-SECRET',
        'Api-Key': 'secret-key'
      };

      const sanitized = service.sanitizeHeaders(headers);

      expect(sanitized['authorization']).toBe('[REDACTED]');
      expect(sanitized['api-key']).toBe('[REDACTED]');
    });

    it('should redact credential-bearing headers by default without a pattern (#163)', () => {
      const headers = {
        'x-api-key': 'secret-key',
        'cookie': 'session=abc',
        'set-cookie': 'sid=xyz',
        'proxy-authorization': 'Basic zzz',
        'openai-api-key': 'sk-openai-secret',
        'x-goog-api-key': 'g-key',
        'cf-aig-authorization': 'Bearer gateway-secret',
        'content-type': 'application/json'
      };

      const sanitized = service.sanitizeHeaders(headers);

      expect(sanitized['x-api-key']).toBe('[REDACTED]');
      expect(sanitized['cookie']).toBe('[REDACTED]');
      expect(sanitized['set-cookie']).toBe('[REDACTED]');
      expect(sanitized['proxy-authorization']).toBe('[REDACTED]');
      expect(sanitized['openai-api-key']).toBe('[REDACTED]');
      expect(sanitized['x-goog-api-key']).toBe('[REDACTED]');
      expect(sanitized['cf-aig-authorization']).toBe('[REDACTED]');
      expect(sanitized['content-type']).toBe('application/json');
    });

    it('should redact credential-bearing headers by default even when a mismatched pattern is passed (#163)', () => {
      const headers = {
        'authorization': 'Bearer sk-test123',
        'x-api-key': 'secret-key',
        'cookie': 'session=abc',
        'set-cookie': 'sid=xyz',
        'proxy-authorization': 'Basic zzz',
        'openai-api-key': 'sk-openai-secret',
        'x-goog-api-key': 'g-key',
        'cf-aig-authorization': 'Bearer gateway-secret'
      };

      // A pattern that doesn't declare these headers must not suppress the default redaction.
      const mismatchedPattern: CoolhandAPIPattern = {
        name: 'OpenAI',
        domains: ['openai.com'],
        headers: {
          'authorization': 'Bearer [REDACTED]'
        }
      };

      const sanitized = service.sanitizeHeaders(headers, mismatchedPattern);

      expect(sanitized['authorization']).toBe('Bearer [REDACTED]');
      expect(sanitized['x-api-key']).toBe('[REDACTED]');
      expect(sanitized['cookie']).toBe('[REDACTED]');
      expect(sanitized['set-cookie']).toBe('[REDACTED]');
      expect(sanitized['proxy-authorization']).toBe('[REDACTED]');
      expect(sanitized['openai-api-key']).toBe('[REDACTED]');
      expect(sanitized['x-goog-api-key']).toBe('[REDACTED]');
      expect(sanitized['cf-aig-authorization']).toBe('[REDACTED]');
    });

    it('should redact mixed-case header keys against lowercase pattern rules (#110)', () => {
      const headers = {
        'X-Api-Key': 'sk-openai123',
        'OpenAI-API-Key': 'sk-openai456'
      };

      const pattern: CoolhandAPIPattern = {
        name: 'OpenAI',
        domains: ['openai.com'],
        headers: {
          'x-api-key': '[REDACTED]',
          'openai-api-key': '[REDACTED]'
        }
      };

      const sanitized = service.sanitizeHeaders(headers, pattern);

      expect(sanitized['x-api-key']).toBe('[REDACTED]');
      expect(sanitized['openai-api-key']).toBe('[REDACTED]');
    });

    it('should preserve headers not in sanitization rules', () => {
      const headers = {
        'custom-header': 'keep-this',
        'authorization': 'Bearer token'
      };

      const sanitized = service.sanitizeHeaders(headers);

      expect(sanitized['custom-header']).toBe('keep-this');
      expect(sanitized['authorization']).toBe('[REDACTED]');
    });

    it('should handle empty headers object', () => {
      const sanitized = service.sanitizeHeaders({});

      expect(sanitized).toEqual({});
    });

    it('should not modify original headers object', () => {
      const headers = {
        'authorization': 'Bearer token'
      };

      const originalHeaders = { ...headers };
      service.sanitizeHeaders(headers);

      expect(headers).toEqual(originalHeaders);
    });

    it('should redact Ocp-Apim-Subscription-Key and subscription-key by default (#245)', () => {
      const headers = {
        'Ocp-Apim-Subscription-Key': 'live-cognitive-services-key',
        'subscription-key': 'another-apim-key',
        'content-type': 'application/json'
      };

      const sanitized = service.sanitizeHeaders(headers);

      expect(sanitized['ocp-apim-subscription-key']).toBe('[REDACTED]');
      expect(sanitized['subscription-key']).toBe('[REDACTED]');
      expect(sanitized['content-type']).toBe('application/json');
    });
  });

  describe('Public API Methods', () => {
    beforeEach(() => {
      mockFs.existsSync.mockReturnValue(true);
      mockFs.readFileSync.mockReturnValue(JSON.stringify(mockPatterns));
      service = new PatternMatchingService('./mock-patterns.json');
    });

    it('should return loaded patterns', () => {
      const patterns = service.getLoadedPatternsSync();

      expect(patterns).toHaveLength(4);
      expect(patterns[0]).toMatchObject({
        name: 'OpenAI',
        domains: ['openai.com', 'api.openai.com']
      });
    });

    it('should return a copy of patterns to prevent mutation', () => {
      const patterns = service.getLoadedPatternsSync();
      patterns.push({
        name: 'Modified',
        domains: ['modified.com']
      });

      expect(service.getPatternsCountSync()).toBe(4);
    });

    it('should return correct patterns count', () => {
      expect(service.getPatternsCountSync()).toBe(4);
    });

    it('should fall back to default patterns count when patterns file is missing', () => {
      mockFs.existsSync.mockReturnValue(false);
      const fallbackService = new PatternMatchingService('./mock-patterns.json');

      expect(fallbackService.getPatternsCountSync()).toBe(21);
    });
  });

  describe('Edge Cases', () => {
    beforeEach(() => {
      mockFs.existsSync.mockReturnValue(true);
      mockFs.readFileSync.mockReturnValue(JSON.stringify(mockPatterns));
      service = new PatternMatchingService('./mock-patterns.json');
    });

    it('should handle empty hostname in RequestOptions', () => {
      const options = {
        path: '/test'
      };

      const result = service.matchesAPIPatternSync(options);
      expect(result).toBeNull();
    });

    it('should handle empty URL string', () => {
      const result = service.matchesAPIPatternSync('');
      expect(result).toBeNull();
    });

    it('should NOT match by path for a pattern with an empty domains array and no opt-in (#162)', () => {
      const emptyPatternsData = {
        patterns: [
          {
            name: 'Empty',
            domains: [],
            paths: ['/test']
          }
        ]
      };

      mockFs.readFileSync.mockReturnValue(JSON.stringify(emptyPatternsData));
      const emptyService = new PatternMatchingService('./mock-patterns.json');

      const result = emptyService.matchesAPIPatternSync('https://any.com/test');
      expect(result).toBeNull();
    });
  });

  describe('Async vs Sync Method Consistency', () => {
    beforeEach(() => {
      mockFs.existsSync.mockReturnValue(true);
      mockFs.readFileSync.mockReturnValue(JSON.stringify(mockPatterns));
      service = new PatternMatchingService('./mock-patterns.json');
    });

    it('should return consistent results between async and sync pattern matching', async () => {
      const testURL = 'https://api.openai.com/v1/chat/completions';

      const syncResult = service.matchesAPIPatternSync(testURL);
      const asyncResult = await service.matchesAPIPattern(testURL);

      expect(syncResult).toEqual(asyncResult);
      expect(syncResult?.pattern.name).toBe('OpenAI');
    });

    it('should return consistent results between async and sync for RequestOptions', async () => {
      const options = {
        hostname: 'api.anthropic.com',
        path: '/v1/messages',
        method: 'POST'
      };

      const syncResult = service.matchesAPIPatternSync(options);
      const asyncResult = await service.matchesAPIPattern(options);

      expect(syncResult).toEqual(asyncResult);
      expect(syncResult?.pattern.name).toBe('Anthropic');
    });

    it('should return consistent results between async and sync for URL objects', async () => {
      const url = new URL('https://api.openai.com/v1/completions');

      const syncResult = service.matchesAPIPatternSync(url);
      const asyncResult = await service.matchesAPIPattern(url);

      expect(syncResult).toEqual(asyncResult);
      expect(syncResult?.pattern.name).toBe('OpenAI');
    });

    it('should return consistent counts between async and sync methods', async () => {
      const syncCount = service.getPatternsCountSync();
      const asyncCount = await service.getPatternsCount();

      expect(syncCount).toBe(asyncCount);
      expect(syncCount).toBe(4);
    });

    it('should return consistent patterns between async and sync methods', async () => {
      const syncPatterns = service.getLoadedPatternsSync();
      const asyncPatterns = await service.getLoadedPatterns();

      expect(syncPatterns).toEqual(asyncPatterns);
      expect(syncPatterns).toHaveLength(4);
    });
  });

  describe('Complex URL Parsing Scenarios', () => {
    beforeEach(() => {
      mockFs.existsSync.mockReturnValue(true);
      mockFs.readFileSync.mockReturnValue(JSON.stringify(mockPatterns));
      service = new PatternMatchingService('./mock-patterns.json');
    });

    it('should handle URLs with query parameters', () => {
      const url = 'https://api.openai.com/v1/chat/completions?model=gpt-4&stream=true';
      const result = service.matchesAPIPatternFromURL(url);

      expect(result).toMatchObject({
        pattern: expect.objectContaining({ name: 'OpenAI' }),
        matchType: 'domain',
        matchValue: 'openai.com'
      });
    });

    it('should handle URLs with fragments', () => {
      const url = 'https://api.anthropic.com/v1/messages#section1';
      const result = service.matchesAPIPatternFromURL(url);

      expect(result).toMatchObject({
        pattern: expect.objectContaining({ name: 'Anthropic' }),
        matchType: 'domain',
        matchValue: 'api.anthropic.com'
      });
    });

    it('should handle URLs with authentication info', () => {
      const url = 'https://user:pass@api.openai.com/v1/chat/completions';
      const result = service.matchesAPIPatternFromURL(url);

      expect(result).toMatchObject({
        pattern: expect.objectContaining({ name: 'OpenAI' }),
        matchType: 'domain',
        matchValue: 'openai.com'
      });
    });

    it('should handle URLs with non-standard ports', () => {
      const options = {
        hostname: 'api.openai.com',
        port: 8080,
        path: '/v1/chat/completions'
      };

      const result = service.matchesAPIPatternSync(options);

      expect(result).toMatchObject({
        pattern: expect.objectContaining({ name: 'OpenAI' }),
        matchType: 'domain',
        matchValue: 'openai.com'
      });
    });

    it('should handle IPv6 addresses gracefully', () => {
      const result = service.matchesAPIPatternSync('');
      expect(result).toBeNull();
    });

    it('should handle internationalized domain names', () => {
      const url = 'https://api.测试.com/v1/test';
      const result = service.matchesAPIPatternFromURL(url);
      expect(result).toBeNull(); // Should not match, but should not throw
    });

    it('should handle very long URLs', () => {
      const longPath = '/v1/chat/completions/' + 'a'.repeat(2000);
      const url = `https://api.openai.com${longPath}`;
      const result = service.matchesAPIPatternFromURL(url);

      expect(result).toMatchObject({
        pattern: expect.objectContaining({ name: 'OpenAI' }),
        matchType: 'domain',
        matchValue: 'openai.com'
      });
    });

    it('should handle encoded URLs', () => {
      const url = 'https://api.openai.com/v1/chat/completions?query=hello%20world';
      const result = service.matchesAPIPatternFromURL(url);

      expect(result).toMatchObject({
        pattern: expect.objectContaining({ name: 'OpenAI' }),
        matchType: 'domain',
        matchValue: 'openai.com'
      });
    });
  });

  describe('Advanced Header Sanitization', () => {
    beforeEach(() => {
      mockFs.existsSync.mockReturnValue(true);
      mockFs.readFileSync.mockReturnValue(JSON.stringify(mockPatterns));
      service = new PatternMatchingService('./mock-patterns.json');
    });

    it('should handle nested header objects', () => {
      const headers = {
        'authorization': 'Bearer token123',
        'custom': {
          'nested': 'value'
        }
      };

      const sanitized = service.sanitizeHeaders(headers);

      expect(sanitized.authorization).toBe('[REDACTED]');
      expect(sanitized.custom).toEqual({ nested: 'value' });
    });

    it('should handle header arrays', () => {
      const headers = {
        'authorization': 'Bearer token123',
        'accept': ['application/json', 'text/plain']
      };

      const sanitized = service.sanitizeHeaders(headers);

      expect(sanitized.authorization).toBe('[REDACTED]');
      expect(sanitized.accept).toBe('application/json, text/plain');
    });

    it('should unwrap single-element header arrays to string', () => {
      const headers = {
        'content-type': ['application/json']
      };

      const sanitized = service.sanitizeHeaders(headers);

      expect(sanitized['content-type']).toBe('application/json');
    });

    it('should handle multiple Bearer token formats', () => {
      const headers = {
        'authorization': 'Bearer sk-proj-1234567890abcdef',
        'x-api-key': 'Bearer another-token-format'
      };

      const sanitized = service.sanitizeHeaders(headers);

      expect(sanitized.authorization).toBe('[REDACTED]');
      expect(sanitized['x-api-key']).toBe('[REDACTED]'); // In default rules (#163)
    });

    it('should handle JWT tokens in authorization header', () => {
      const jwtToken = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4gRG9lIiwiaWF0IjoxNTE2MjM5MDIyfQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
      const headers = {
        'authorization': `Bearer ${jwtToken}`
      };

      const sanitized = service.sanitizeHeaders(headers);

      expect(sanitized.authorization).toBe('[REDACTED]');
    });

    it('should redact non-Bearer authorization schemes', () => {
      const headers = {
        'authorization': 'Basic dXNlcjpwYXNzd29yZA=='
      };

      const sanitized = service.sanitizeHeaders(headers);

      expect(sanitized.authorization).toBe('[REDACTED]');
    });

    it('should redact lowercase bearer scheme', () => {
      const headers = {
        'authorization': 'bearer sk-lowercase-SECRET'
      };

      const sanitized = service.sanitizeHeaders(headers);

      expect(sanitized.authorization).toBe('[REDACTED]');
    });

    it('should redact a non-Bearer authorization header under a pattern that only overrides other headers (e.g. Anthropic)', () => {
      const anthropicPattern: CoolhandAPIPattern = {
        name: 'Anthropic',
        domains: ['api.anthropic.com'],
        headers: {
          'x-api-key': '[REDACTED]'
        }
      };

      const headers = {
        'authorization': 'Basic dXNlcjpwYXNzd29yZA==',
        'x-api-key': 'ant-secret-key'
      };

      const sanitized = service.sanitizeHeaders(headers, anthropicPattern);

      expect(sanitized.authorization).toBe('[REDACTED]');
      expect(sanitized['x-api-key']).toBe('[REDACTED]');
    });

    it('should handle API keys with different prefixes', () => {
      const headers = {
        'x-api-key': 'sk-1234567890',
        'api-key': 'ak_live_1234567890',
        'auth-token': 'pat_1234567890'
      };

      const sanitized = service.sanitizeHeaders(headers);

      expect(sanitized['api-key']).toBe('[REDACTED]');
      expect(sanitized['x-api-key']).toBe('[REDACTED]'); // In default rules (#163)
      expect(sanitized['auth-token']).toBe('[REDACTED]'); // Caught by credential-name matching (#250)
    });

    it('should preserve non-sensitive header variations', () => {
      const headers = {
        'user-agent': 'MyApp/1.0',
        'accept-encoding': 'gzip, deflate',
        'content-type': 'application/json',
        'anthropic-ratelimit-tokens-remaining': '9000',
        'x-ratelimit-remaining-tokens': '1200'
      };

      const sanitized = service.sanitizeHeaders(headers);

      expect(sanitized['user-agent']).toBe('MyApp/1.0');
      expect(sanitized['accept-encoding']).toBe('gzip, deflate');
      expect(sanitized['content-type']).toBe('application/json');
      expect(sanitized['anthropic-ratelimit-tokens-remaining']).toBe('9000');
      expect(sanitized['x-ratelimit-remaining-tokens']).toBe('1200');
    });

    it.each([
      'x-auth-token', 'cf-access-client-secret', 'X-CSRF-Token', 'x-session-cookie', 'x-custom-api-key', 'authorization-info'
    ])('redacts credential-looking header %s by name (#250)', (name) => {
      const sanitized = service.sanitizeHeaders({ [name]: 'super-secret-value' });

      expect(sanitized[name.toLowerCase()]).toBe('[REDACTED]');
    });

    it('should handle pattern-specific complex sanitization rules', () => {
      const complexPattern: CoolhandAPIPattern = {
        name: 'ComplexAPI',
        domains: ['complex.api.com'],
        headers: {
          'authorization': '[REDACTED]',
          'x-api-key': '[REDACTED]',
          'custom-token': '[REDACTED]',
          'session-id': '[REDACTED]'
        }
      };

      const headers = {
        'authorization': 'Bearer complex-token',
        'x-api-key': 'complex-api-key',
        'custom-token': 'custom-value',
        'session-id': 'session-12345',
        'content-type': 'application/json',
        'user-agent': 'TestAgent'
      };

      const sanitized = service.sanitizeHeaders(headers, complexPattern);

      expect(sanitized.authorization).toBe('[REDACTED]');
      expect(sanitized['x-api-key']).toBe('[REDACTED]');
      expect(sanitized['custom-token']).toBe('[REDACTED]');
      expect(sanitized['session-id']).toBe('[REDACTED]');
      expect(sanitized['content-type']).toBe('application/json');
      expect(sanitized['user-agent']).toBe('TestAgent');
    });
  });

  describe('Performance and Stress Tests', () => {
    beforeEach(() => {
      mockFs.existsSync.mockReturnValue(true);
      mockFs.readFileSync.mockReturnValue(JSON.stringify(mockPatterns));
      service = new PatternMatchingService('./mock-patterns.json');
    });

    it('should handle large numbers of pattern matching operations efficiently', () => {
      const urls = [
        'https://api.openai.com/v1/chat/completions',
        'https://api.anthropic.com/v1/messages',
        'https://test.api.com/endpoint',
        'https://unknown.com/api',
        'https://another-unknown.com/test'
      ];

      const startTime = Date.now();

      for (let i = 0; i < 1000; i++) {
        urls.forEach(url => {
          service.matchesAPIPatternFromURL(url);
        });
      }

      const endTime = Date.now();
      const totalTime = endTime - startTime;

      // Should complete 5000 operations in reasonable time (less than 1 second)
      expect(totalTime).toBeLessThan(1000);
    });

    it('should handle large header objects efficiently', () => {
      const largeHeaders: Record<string, string> = {};
      for (let i = 0; i < 100; i++) {
        largeHeaders[`header-${i}`] = `value-${i}`;
      }
      largeHeaders.authorization = 'Bearer large-test-token';

      const startTime = Date.now();

      for (let i = 0; i < 100; i++) {
        service.sanitizeHeaders(largeHeaders);
      }

      const endTime = Date.now();
      const totalTime = endTime - startTime;

      // Should handle large header sanitization efficiently (generous budget to
      // stay stable under parallel test-worker CPU contention, not just on a quiet machine)
      expect(totalTime).toBeLessThan(300);
    });

    it('should handle patterns with many domains efficiently', () => {
      const largePatternsData = {
        patterns: [
          {
            name: 'LargePattern',
            domains: Array.from({ length: 100 }, (_, i) => `api${i}.example.com`),
            paths: ['/v1/test'],
            headers: { 'authorization': '[REDACTED]' }
          }
        ]
      };

      mockFs.readFileSync.mockReturnValue(JSON.stringify(largePatternsData));
      const largeService = new PatternMatchingService('./mock-patterns.json');

      const startTime = Date.now();

      for (let i = 0; i < 1000; i++) {
        largeService.matchesAPIPatternFromURL('https://api50.example.com/v1/test');
      }

      const endTime = Date.now();
      const totalTime = endTime - startTime;

      // Should handle large domain lists efficiently
      expect(totalTime).toBeLessThan(500);
    });
  });

  describe('Error Recovery and Resilience', () => {
    it('should recover gracefully from malformed pattern data', () => {
      const malformedPatterns = {
        patterns: [
          {
            name: 'Valid',
            domains: ['valid.com'],
            headers: { 'auth': '[REDACTED]' }
          },
          {
            // Missing name
            domains: ['missing-name.com']
          },
          {
            name: 'MissingDomains'
            // Missing domains
          },
          null, // Null pattern
          undefined, // Undefined pattern
          {
            name: 'ValidAfterErrors',
            domains: ['valid-after.com'],
            headers: { 'token': '[REDACTED]' }
          }
        ]
      };

      mockFs.existsSync.mockReturnValue(true);
      mockFs.readFileSync.mockReturnValue(JSON.stringify(malformedPatterns));

      // Should not throw at construction time...
      expect(() => new PatternMatchingService('./mock-patterns.json')).not.toThrow();
      service = new PatternMatchingService('./mock-patterns.json');

      // ...and since one entry is missing `domains`, the whole file is treated as
      // malformed and the service falls back to the 21 built-in default patterns,
      // rather than silently loading the entries that happen to be well-formed.
      expect(service.getPatternsCountSync()).toBe(21);

      // Nor should the very next request throw — this is the actual crash #116 describes.
      expect(() => service.matchesAPIPatternSync('https://valid.com/test')).not.toThrow();
      expect(() => service.matchesAPIPatternFromURL('https://valid.com/test')).not.toThrow();
      expect(service.matchesAPIPatternSync('https://api.openai.com/v1/chat/completions')).toMatchObject({
        pattern: expect.objectContaining({ name: 'OpenAI' })
      });
    });

    it('should degrade to null instead of throwing when apiPatterns is corrupted after load', () => {
      mockFs.existsSync.mockReturnValue(true);
      mockFs.readFileSync.mockReturnValue(JSON.stringify(mockPatterns));

      service = new PatternMatchingService('./mock-patterns.json');
      // Simulate a future bug elsewhere corrupting the cached patterns after a
      // successful, validated load — the matching methods must still not throw.
      (service as unknown as { apiPatterns: unknown }).apiPatterns = [{ name: 'Broken' }];

      expect(service.matchesAPIPatternSync('https://api.openai.com/v1/chat/completions')).toBeNull();
      expect(service.matchesAPIPatternFromURL('https://api.openai.com/v1/chat/completions')).toBeNull();
      expect(console.warn).toHaveBeenCalledWith(
        expect.stringContaining('pattern matching failed'),
        expect.any(String)
      );
    });

    it('should degrade to null instead of throwing when apiPatterns is not iterable', async () => {
      mockFs.existsSync.mockReturnValue(true);
      mockFs.readFileSync.mockReturnValue(JSON.stringify(mockPatterns));

      service = new PatternMatchingService('./mock-patterns.json');
      (service as unknown as { apiPatterns: unknown }).apiPatterns = undefined;

      expect(service.matchesAPIPatternSync('https://api.openai.com/v1/chat/completions')).toBeNull();
      expect(service.matchesAPIPatternFromURL('https://api.openai.com/v1/chat/completions')).toBeNull();
      await expect(service.matchesAPIPattern('https://api.openai.com/v1/chat/completions')).resolves.toBeNull();
    });

    it('should handle circular references in headers gracefully', () => {
      const circularHeaders: any = {
        authorization: 'Bearer token'
      };
      circularHeaders.self = circularHeaders;

      // Should not throw on circular references
      expect(() => service.sanitizeHeaders(circularHeaders)).not.toThrow();
    });

    it('should handle extremely long domain names', () => {
      const longDomain = 'a'.repeat(1000) + '.com';
      const url = `https://${longDomain}/api`;

      // Should not throw on very long domains
      expect(() => service.matchesAPIPatternFromURL(url)).not.toThrow();
      expect(service.matchesAPIPatternFromURL(url)).toBeNull();
    });

    it('should handle special characters in URLs', () => {
      const specialUrls = [
        'https://api.openai.com/v1/chat/completions?query=hello world', // Space
        'https://api.openai.com/v1/chat/completions?query=hello%20world', // Encoded space
        'https://api.openai.com/v1/chat/completions?emoji=🚀', // Emoji
        'https://api.openai.com/v1/chat/completions?chinese=测试', // Chinese characters
        'https://api.openai.com/v1/chat/completions?special=<>&"', // HTML special chars
      ];

      specialUrls.forEach(url => {
        expect(() => service.matchesAPIPatternFromURL(url)).not.toThrow();
      });
    });
  });

  describe('Integration Edge Cases', () => {
    beforeEach(() => {
      mockFs.existsSync.mockReturnValue(true);
      mockFs.readFileSync.mockReturnValue(JSON.stringify(mockPatterns));
      service = new PatternMatchingService('./mock-patterns.json');
    });

    it('should handle mixed case in domain matching', () => {
      const urls = [
        'https://API.OPENAI.COM/v1/test',
        'https://Api.OpenAI.Com/v1/test',
        'https://api.OPENAI.com/v1/test'
      ];

      urls.forEach(url => {
        const result = service.matchesAPIPatternFromURL(url);
        expect(result).toMatchObject({
          pattern: expect.objectContaining({ name: 'OpenAI' }),
          matchType: 'domain',
          matchValue: 'openai.com'
        });
      });
    });

    it('should prioritize domain matches over path matches consistently', () => {
      // URL that matches both domain and path patterns
      const url = 'https://api.openai.com/v1/messages'; // OpenAI domain + Anthropic path

      const result = service.matchesAPIPatternFromURL(url);

      // Should match by domain (OpenAI) not by path (Anthropic)
      expect(result).toMatchObject({
        pattern: expect.objectContaining({ name: 'OpenAI' }),
        matchType: 'domain',
        matchValue: 'openai.com'
      });
    });

    it('matches URLs the URL constructor can parse, and returns null for the ones it cannot (no string-matching fallback)', () => {
      // Issue #171: the catch-fallback used to string-match the raw URL, so every one of these
      // matched 'openai.com' regardless of whether it parsed. Now, only entries the WHATWG URL
      // constructor can actually parse go through the anchored try-branch and match; the rest hit
      // the catch block, which returns null rather than falling back to substring matching.
      expect(service.matchesAPIPatternFromURL('ftp://api.openai.com/test')).toMatchObject({
        pattern: expect.objectContaining({ name: 'OpenAI' }),
        matchType: 'domain',
        matchValue: 'openai.com'
      });
      expect(service.matchesAPIPatternFromURL('https:/api.openai.com/test')).toMatchObject({
        pattern: expect.objectContaining({ name: 'OpenAI' }),
        matchType: 'domain',
        matchValue: 'openai.com'
      });
      expect(service.matchesAPIPatternFromURL('not-a-url-at-all')).toBeNull();
      expect(service.matchesAPIPatternFromURL('://api.openai.com/test')).toBeNull();
      expect(service.matchesAPIPatternFromURL('api.openai.com/test')).toBeNull();
    });
  });

  describe('Google AI / Gemini Pattern Matching', () => {
    beforeEach(() => {
      mockFs.existsSync.mockReturnValue(true);
      mockFs.readFileSync.mockReturnValue(JSON.stringify(mockPatterns));
      service = new PatternMatchingService('./mock-patterns.json');
    });

    it('should match Gemini generateContent URL by domain', () => {
      const result = service.matchesAPIPatternFromURL(
        'https://generativelanguage.googleapis.com/v1beta/models/gemini-pro:generateContent'
      );
      expect(result).toMatchObject({
        pattern: expect.objectContaining({ name: 'Google AI' }),
        matchType: 'domain',
        matchValue: 'generativelanguage.googleapis.com'
      });
    });

    it('should match Gemini streamGenerateContent URL by domain', () => {
      const result = service.matchesAPIPatternFromURL(
        'https://generativelanguage.googleapis.com/v1beta/models/gemini-pro:streamGenerateContent?alt=sse'
      );
      expect(result).toMatchObject({
        pattern: expect.objectContaining({ name: 'Google AI' }),
        matchType: 'domain',
        matchValue: 'generativelanguage.googleapis.com'
      });
    });

    it('should match Gemini countTokens URL by domain', () => {
      const result = service.matchesAPIPatternFromURL(
        'https://generativelanguage.googleapis.com/v1beta/models/gemini-pro:countTokens'
      );
      expect(result).toMatchObject({
        pattern: expect.objectContaining({ name: 'Google AI' }),
        matchType: 'domain',
        matchValue: 'generativelanguage.googleapis.com'
      });
    });

    it('should NOT match :generateContent path on a non-Google domain by default (#162 — was a false-positive "proxy scenario")', () => {
      const result = service.matchesAPIPatternFromURL(
        'https://my-proxy.example.com/v1beta/models/gemini-pro:generateContent'
      );
      expect(result).toBeNull();
    });

    it('should NOT match :streamGenerateContent path on a non-Google domain by default (#162)', () => {
      const result = service.matchesAPIPatternFromURL(
        'https://my-proxy.example.com/v1beta/models/gemini-pro:streamGenerateContent?alt=sse'
      );
      expect(result).toBeNull();
    });

    it('should match Gemini URL with ?key= query param', () => {
      const result = service.matchesAPIPatternFromURL(
        'https://generativelanguage.googleapis.com/v1beta/models/gemini-pro:generateContent?key=AIzaSyDEADBEEF'
      );
      expect(result).toMatchObject({
        pattern: expect.objectContaining({ name: 'Google AI' }),
        matchType: 'domain',
        matchValue: 'generativelanguage.googleapis.com'
      });
    });

    it('should sanitize x-goog-api-key header via pattern rules', () => {
      const pattern: CoolhandAPIPattern = {
        name: 'Google AI',
        domains: ['generativelanguage.googleapis.com'],
        headers: {
          'authorization': '[REDACTED]',
          'x-goog-api-key': '[REDACTED]'
        }
      };

      const headers = {
        'x-goog-api-key': 'AIzaSyDEADBEEF1234',
        'content-type': 'application/json'
      };

      const sanitized = service.sanitizeHeaders(headers, pattern);
      expect(sanitized['x-goog-api-key']).toBe('[REDACTED]');
      expect(sanitized['content-type']).toBe('application/json');
    });
  });

  describe('Vertex AI Pattern Matching', () => {
    const mockPatternsWithVertex = {
      patterns: [
        ...mockPatterns.patterns,
        {
          name: 'Vertex AI',
          domains: ['aiplatform.googleapis.com'],
          paths: [':generateContent', ':streamGenerateContent', ':embedContent', ':predict', '/endpoints/openapi/'],
          headers: { authorization: '[REDACTED]' }
        }
      ]
    };

    beforeEach(() => {
      mockFs.existsSync.mockReturnValue(true);
      mockFs.readFileSync.mockReturnValue(JSON.stringify(mockPatternsWithVertex));
      service = new PatternMatchingService('./mock-patterns.json');
    });

    it('should match Vertex AI generateContent URL by domain', () => {
      const result = service.matchesAPIPatternFromURL(
        'https://aiplatform.googleapis.com/v1/projects/my-project/locations/us-central1/publishers/google/models/gemini-pro:generateContent'
      );
      expect(result).toMatchObject({
        pattern: expect.objectContaining({ name: 'Vertex AI' }),
        matchType: 'domain',
        matchValue: 'aiplatform.googleapis.com'
      });
    });

    it('should match Vertex AI OpenAI-compatible endpoint by domain', () => {
      const result = service.matchesAPIPatternFromURL(
        'https://aiplatform.googleapis.com/v1/projects/my-project/locations/us-central1/endpoints/openapi/chat/completions'
      );
      expect(result).toMatchObject({
        pattern: expect.objectContaining({ name: 'Vertex AI' }),
        matchType: 'domain',
        matchValue: 'aiplatform.googleapis.com'
      });
    });

    it('should redact x-goog-api-key header for Vertex AI Express Mode', () => {
      const pattern: CoolhandAPIPattern = {
        name: 'Vertex AI',
        domains: ['aiplatform.googleapis.com'],
        headers: {
          'authorization': '[REDACTED]',
          'x-goog-api-key': '[REDACTED]'
        }
      };
      const headers = {
        'x-goog-api-key': 'AIzaSyVertexSecret',
        'content-type': 'application/json'
      };
      const sanitized = service.sanitizeHeaders(headers, pattern);
      expect(sanitized['x-goog-api-key']).toBe('[REDACTED]');
      expect(sanitized['content-type']).toBe('application/json');
    });

    it('should not confuse Vertex AI with Google AI (generativelanguage domain)', () => {
      const result = service.matchesAPIPatternFromURL(
        'https://generativelanguage.googleapis.com/v1beta/models/gemini-pro:generateContent'
      );
      expect(result).toMatchObject({
        pattern: expect.objectContaining({ name: 'Google AI' }),
      });
    });
  });

  describe('Cloudflare AI Gateway Pattern Matching', () => {
    const mockPatternsWithCloudflare = {
      patterns: [
        ...mockPatterns.patterns,
        {
          name: 'Cloudflare AI Gateway',
          domains: ['gateway.ai.cloudflare.com'],
          paths: [],
          headers: {
            authorization: '[REDACTED]',
            'cf-aig-authorization': '[REDACTED]',
            'x-api-key': '[REDACTED]',
            'openai-api-key': '[REDACTED]',
            'x-goog-api-key': '[REDACTED]'
          }
        }
      ]
    };

    beforeEach(() => {
      mockFs.existsSync.mockReturnValue(true);
      mockFs.readFileSync.mockReturnValue(JSON.stringify(mockPatternsWithCloudflare));
      service = new PatternMatchingService('./mock-patterns.json');
    });

    it('should match Cloudflare AI Gateway URL by domain', () => {
      const result = service.matchesAPIPatternFromURL(
        'https://gateway.ai.cloudflare.com/v1/acct123/gw1/openai/chat/completions'
      );
      expect(result).toMatchObject({
        pattern: expect.objectContaining({ name: 'Cloudflare AI Gateway' }),
        matchType: 'domain',
        matchValue: 'gateway.ai.cloudflare.com'
      });
    });

    it('should match Cloudflare AI Gateway proxying Anthropic', () => {
      const result = service.matchesAPIPatternFromURL(
        'https://gateway.ai.cloudflare.com/v1/acct123/gw1/anthropic/v1/messages'
      );
      expect(result).toMatchObject({
        pattern: expect.objectContaining({ name: 'Cloudflare AI Gateway' }),
        matchType: 'domain',
        matchValue: 'gateway.ai.cloudflare.com'
      });
    });

    it('should redact proxied-provider auth headers via Cloudflare pattern', () => {
      const pattern: CoolhandAPIPattern = {
        name: 'Cloudflare AI Gateway',
        domains: ['gateway.ai.cloudflare.com'],
        headers: {
          authorization: '[REDACTED]',
          'cf-aig-authorization': '[REDACTED]',
          'x-api-key': '[REDACTED]',
          'openai-api-key': '[REDACTED]',
          'x-goog-api-key': '[REDACTED]'
        }
      };
      const headers = {
        'cf-aig-authorization': 'Bearer gateway-secret',
        'x-api-key': 'sk-ant-secret',
        'openai-api-key': 'sk-openai-secret',
        'x-goog-api-key': 'AIzaSySecret',
        'content-type': 'application/json'
      };
      const sanitized = service.sanitizeHeaders(headers, pattern);
      expect(sanitized['cf-aig-authorization']).toBe('[REDACTED]');
      expect(sanitized['x-api-key']).toBe('[REDACTED]');
      expect(sanitized['openai-api-key']).toBe('[REDACTED]');
      expect(sanitized['x-goog-api-key']).toBe('[REDACTED]');
      expect(sanitized['content-type']).toBe('application/json');
    });
  });

  describe('OpenRouter Pattern Matching', () => {
    const mockPatternsWithOpenRouter = {
      patterns: [
        ...mockPatterns.patterns,
        {
          name: 'OpenRouter',
          domains: ['openrouter.ai'],
          paths: ['/api/v1/chat/completions', '/api/v1/completions', '/api/v1/embeddings'],
          headers: {
            authorization: '[REDACTED]',
            'x-api-key': '[REDACTED]'
          }
        }
      ]
    };

    beforeEach(() => {
      mockFs.existsSync.mockReturnValue(true);
      mockFs.readFileSync.mockReturnValue(JSON.stringify(mockPatternsWithOpenRouter));
      service = new PatternMatchingService('./mock-patterns.json');
    });

    it('should match OpenRouter chat completions URL by domain', () => {
      const result = service.matchesAPIPatternFromURL(
        'https://openrouter.ai/api/v1/chat/completions'
      );
      expect(result).toMatchObject({
        pattern: expect.objectContaining({ name: 'OpenRouter' }),
        matchType: 'domain',
        matchValue: 'openrouter.ai'
      });
    });

    it('should match OpenRouter embeddings URL by domain', () => {
      const result = service.matchesAPIPatternFromURL(
        'https://openrouter.ai/api/v1/embeddings'
      );
      expect(result).toMatchObject({
        pattern: expect.objectContaining({ name: 'OpenRouter' }),
        matchType: 'domain',
        matchValue: 'openrouter.ai'
      });
    });

    it('should redact authorization and x-api-key headers for OpenRouter', () => {
      const pattern: CoolhandAPIPattern = {
        name: 'OpenRouter',
        domains: ['openrouter.ai'],
        headers: {
          authorization: '[REDACTED]',
          'x-api-key': '[REDACTED]'
        }
      };
      const headers = {
        authorization: 'Bearer sk-or-secret',
        'x-api-key': 'sk-or-key',
        'content-type': 'application/json'
      };
      const sanitized = service.sanitizeHeaders(headers, pattern);
      expect(sanitized['authorization']).toBe('[REDACTED]');
      expect(sanitized['x-api-key']).toBe('[REDACTED]');
      expect(sanitized['content-type']).toBe('application/json');
    });
  });

  describe('OpenCode Pattern Matching', () => {
    const mockPatternsWithOpenCode = {
      patterns: [
        ...mockPatterns.patterns,
        {
          name: 'OpenCode',
          domains: ['opencode.ai', 'api.opencode.ai'],
          paths: [],
          headers: {
            authorization: '[REDACTED]',
            'x-api-key': '[REDACTED]'
          }
        }
      ]
    };

    beforeEach(() => {
      mockFs.existsSync.mockReturnValue(true);
      mockFs.readFileSync.mockReturnValue(JSON.stringify(mockPatternsWithOpenCode));
      service = new PatternMatchingService('./mock-patterns.json');
    });

    it('should match OpenCode Zen chat completions URL by domain', () => {
      const result = service.matchesAPIPatternFromURL(
        'https://opencode.ai/zen/v1/chat/completions'
      );
      expect(result).toMatchObject({
        pattern: expect.objectContaining({ name: 'OpenCode' }),
        matchType: 'domain',
        matchValue: 'opencode.ai'
      });
    });

    it('should match misconfigured api.opencode.ai host by domain', () => {
      const result = service.matchesAPIPatternFromURL(
        'https://api.opencode.ai/v1/chat/completions'
      );
      // api.opencode.ai matches as a subdomain of the first listed domain, opencode.ai
      expect(result).toMatchObject({
        pattern: expect.objectContaining({ name: 'OpenCode' }),
        matchType: 'domain',
        matchValue: 'opencode.ai'
      });
    });

    it('should redact authorization and x-api-key headers for OpenCode', () => {
      const pattern: CoolhandAPIPattern = {
        name: 'OpenCode',
        domains: ['opencode.ai', 'api.opencode.ai'],
        headers: {
          authorization: '[REDACTED]',
          'x-api-key': '[REDACTED]'
        }
      };
      const headers = {
        authorization: 'Bearer sk-oc-secret',
        'x-api-key': 'sk-oc-key',
        'content-type': 'application/json'
      };
      const sanitized = service.sanitizeHeaders(headers, pattern);
      expect(sanitized['authorization']).toBe('[REDACTED]');
      expect(sanitized['x-api-key']).toBe('[REDACTED]');
      expect(sanitized['content-type']).toBe('application/json');
    });
  });

  describe('URL Sanitization', () => {
    beforeEach(() => {
      mockFs.existsSync.mockReturnValue(true);
      mockFs.readFileSync.mockReturnValue(JSON.stringify(mockPatterns));
      service = new PatternMatchingService('./mock-patterns.json');
    });

    it('should redact key param from Gemini URL', () => {
      const url = 'https://generativelanguage.googleapis.com/v1beta/models/gemini-pro:generateContent?key=AIzaSyDEADBEEF1234';
      const result = service.sanitizeURL(url);
      expect(result).not.toContain('AIzaSyDEADBEEF1234');
      expect(result).toContain('key=%5BREDACTED%5D');
      expect(result).toContain('generativelanguage.googleapis.com');
    });

    it('should preserve alt=sse and other non-sensitive params', () => {
      const url = 'https://generativelanguage.googleapis.com/v1beta/models/gemini-pro:streamGenerateContent?key=AIzaSySecret&alt=sse';
      const result = service.sanitizeURL(url);
      expect(result).not.toContain('AIzaSySecret');
      expect(result).toContain('alt=sse');
    });

    it('should be a no-op for URLs without sensitive params', () => {
      const url = 'https://api.openai.com/v1/chat/completions?model=gpt-4&stream=true';
      const result = service.sanitizeURL(url);
      expect(result).toBe(url);
    });

    it('should handle invalid URLs gracefully', () => {
      const result = service.sanitizeURL('not-a-valid-url');
      expect(result).toBe('not-a-valid-url');
    });

    it.each(['accessToken', 'access-token', 'ApiKey', 'clientSecret', 'refresh_token'])(
      'should redact %s param regardless of casing and separators (#250)',
      (param) => {
        const result = service.sanitizeURL(`https://api.example.com/v1/resource?${param}=super-secret-value`);
        expect(result).not.toContain('super-secret-value');
        expect(result).toContain('REDACTED');
      }
    );

    it('should redact URL userinfo (#250)', () => {
      const result = service.sanitizeURL('https://user:hunter2@api.example.com/v1/resource');
      expect(result).not.toContain('hunter2');
      expect(result).not.toContain('user:');
      expect(result).toContain('api.example.com/v1/resource');
    });

    it.each(['password', 'signature', 'sig', 'x-goog-api-key', 'X-Amz-Signature', 'X-Amz-Credential', 'subscription-key'])(
      'should redact %s param',
      (param) => {
        const url = `https://api.example.com/v1/resource?${param}=super-secret-value`;
        const result = service.sanitizeURL(url);
        expect(result).not.toContain('super-secret-value');
        expect(result).toContain('REDACTED');
      }
    );

    it('should redact sensitive params case-insensitively', () => {
      const url = 'https://api.example.com/v1/resource?SIGNATURE=super-secret-value';
      const result = service.sanitizeURL(url);
      expect(result).not.toContain('super-secret-value');
      expect(result).toContain('REDACTED');
    });
  });

  describe('Body Sanitization (#245)', () => {
    beforeEach(() => {
      mockFs.existsSync.mockReturnValue(true);
      mockFs.readFileSync.mockReturnValue(JSON.stringify(mockPatterns));
      service = new PatternMatchingService('./mock-patterns.json');
    });

    it('redacts an Azure OpenAI "On Your Data" datastore key under data_sources', () => {
      const body = {
        messages: [{ role: 'user', content: 'hello' }],
        data_sources: [
          {
            type: 'azure_search',
            parameters: {
              authentication: { type: 'api_key', key: 'live-azure-search-admin-key' }
            }
          }
        ]
      };

      const sanitized = service.sanitizeBody(body) as Record<string, any>;

      expect(sanitized.data_sources[0].parameters.authentication.key).toBe('[REDACTED]');
      expect(sanitized.messages).toEqual(body.messages);
    });

    it('matches dataSources (camelCase) the same as data_sources (snake_case)', () => {
      const body = { dataSources: [{ parameters: { authentication: { key: 'secret' } } }] };

      const sanitized = service.sanitizeBody(body) as Record<string, any>;

      expect(sanitized.dataSources[0].parameters.authentication.key).toBe('[REDACTED]');
    });

    it('matches connection_string and connectionString separator-insensitively', () => {
      const body = {
        data_sources: [
          { parameters: { connection_string: 'AccountKey=abc123' } },
          { parameters: { connectionString: 'AccountKey=xyz789' } }
        ]
      };

      const sanitized = service.sanitizeBody(body) as Record<string, any>;

      expect(sanitized.data_sources[0].parameters.connection_string).toBe('[REDACTED]');
      expect(sanitized.data_sources[1].parameters.connectionString).toBe('[REDACTED]');
    });

    it('matches encoded_api_key as a substring, not just exact api_key (Elasticsearch)', () => {
      const body = {
        data_sources: [{ parameters: { authentication: { encoded_api_key: 'ZWxhc3RpYy1zZWNyZXQ=' } } }]
      };

      const sanitized = service.sanitizeBody(body) as Record<string, any>;

      expect(sanitized.data_sources[0].parameters.authentication.encoded_api_key).toBe('[REDACTED]');
    });

    it('leaves message content and tool schemas outside data_sources untouched', () => {
      const body = {
        messages: [{ role: 'user', content: 'what is my api_key?' }],
        tools: [{ type: 'function', function: { name: 'get_key', parameters: { key: { type: 'string' } } } }]
      };

      const sanitized = service.sanitizeBody(body);

      expect(sanitized).toEqual(body);
    });

    it('passes through null and credential-free plain text bodies unchanged', () => {
      expect(service.sanitizeBody(null)).toBeNull();
      expect(service.sanitizeBody('plain text body')).toBe('plain text body');
    });

    describe('scope beyond data_sources (#250)', () => {
      it('redacts Anthropic mcp_servers[].authorization_token', () => {
        const sanitized = service.sanitizeBody({
          mcp_servers: [{ type: 'url', url: 'https://mcp.example.com', name: 'x', authorization_token: 'mcp-secret' }]
        }) as Record<string, any>;

        expect(sanitized.mcp_servers[0].authorization_token).toBe('[REDACTED]');
        expect(sanitized.mcp_servers[0].url).toBe('https://mcp.example.com');
      });

      it('redacts authorization and headers on an OpenAI Responses MCP tool', () => {
        const sanitized = service.sanitizeBody({
          tools: [{
            type: 'mcp', server_label: 'dmcp', server_url: 'https://mcp.example.com',
            authorization: 'Bearer abc', headers: { 'X-Api-Key': 'abc' }
          }]
        }) as Record<string, any>;

        expect(sanitized.tools[0].authorization).toBe('[REDACTED]');
        expect(sanitized.tools[0].headers).toBe('[REDACTED]');
        expect(sanitized.tools[0].server_label).toBe('dmcp');
      });

      it('leaves authorization/headers keys on non-MCP objects alone', () => {
        const body = { tools: [{ type: 'function', function: { name: 'f', parameters: { headers: 'ok', authorization: 'ok' } } }] };

        expect(service.sanitizeBody(body)).toEqual(body);
      });

      it('redacts an OpenAI realtime client_secret in a response body', () => {
        const sanitized = service.sanitizeBody({
          id: 'sess_1',
          client_secret: { value: 'ek_live_123', expires_at: 1700000000 }
        }) as Record<string, any>;

        expect(sanitized.client_secret).toBe('[REDACTED]');
        expect(sanitized.id).toBe('sess_1');
      });
    });

    describe('generic credential keys (#276)', () => {
      it('redacts a credential reached through a shared (diamond) object reference', () => {
        // The same sub-object referenced from many places is not a cycle and must be redacted at
        // every occurrence. Kept shallow: the sanitizer walks each reference path, so total work
        // doubles per shared level.
        let node: unknown = { password: 'hunter2', note: 'ok' };
        for (let i = 0; i < 10; i++) { node = { left: node, right: node }; }

        const text = JSON.stringify(service.sanitizeBody(node as Record<string, unknown>));

        expect(text).not.toContain('hunter2');
        expect(text).toContain('[REDACTED]');
        expect(text).toContain('"note":"ok"');
      });

      it('survives a self-referencing object without hanging or leaking the credential', () => {
        const body: Record<string, unknown> = { password: 'hunter2', note: 'ok' };
        body.self = body;

        const sanitized = service.sanitizeBody(body);

        expect(JSON.stringify(sanitized)).not.toContain('hunter2');
      });

      it.each(['GOOGLE_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'GITHUB_TOKEN', 'apiSecret'])('redacts the env-var style name %s', (key) => {
        expect(service.sanitizeBody({ [key]: 'live', note: 'ok' })).toEqual({ [key]: '[REDACTED]', note: 'ok' });
        expect(service.sanitizeBody(`${key}=live&scope=read`)).toBe(`${key}=[REDACTED]&scope=read`);
      });

      it('redacts a credential held in a nested array of strings', () => {
        const sanitized = service.sanitizeBody({ password: [['hunter2']] }) as Record<string, unknown>;

        expect(sanitized.password).toBe('[REDACTED]');
      });

      it('redacts a bracketed form field whose name has a malformed percent-escape', () => {
        const sanitized = service.sanitizeBody('user%5Bpassword%5D%zz=hunter2&scope=read') as string;

        expect(sanitized).not.toContain('hunter2');
        expect(sanitized).toContain('scope=read');
      });

      it('redacts the tokens in an OAuth token response and keeps the rest', () => {
        const sanitized = service.sanitizeBody({
          access_token: 'at-live', refresh_token: 'rt-live', id_token: 'it-live',
          token_type: 'Bearer', expires_in: 3600
        }) as Record<string, any>;

        expect(sanitized).toEqual({
          access_token: '[REDACTED]', refresh_token: '[REDACTED]', id_token: '[REDACTED]',
          token_type: 'Bearer', expires_in: 3600
        });
      });

      it('redacts api_key and password string values, including nested and in arrays', () => {
        const sanitized = service.sanitizeBody({
          api_key: 'sk-live',
          user: { password: 'hunter2', name: 'ada' },
          accounts: [{ apiKey: 'sk-other' }]
        }) as Record<string, any>;

        expect(sanitized.api_key).toBe('[REDACTED]');
        expect(sanitized.user).toEqual({ password: '[REDACTED]', name: 'ada' });
        expect(sanitized.accounts[0].apiKey).toBe('[REDACTED]');
      });

      it.each(['accessToken', 'access-token', 'ACCESS_TOKEN', 'ApiKey'])('matches %s separator- and case-insensitively', (key) => {
        const sanitized = service.sanitizeBody({ [key]: 'live' }) as Record<string, any>;

        expect(sanitized[key]).toBe('[REDACTED]');
      });

      it('redacts them in an NDJSON string body', () => {
        const sanitized = service.sanitizeBody(
          [JSON.stringify({ refresh_token: 'rt-live' }), JSON.stringify({ ok: true })].join('\n')
        ) as string;

        expect(sanitized).not.toContain('rt-live');
        expect(sanitized.split('\n')).toHaveLength(2);
      });

      it('leaves tool-schema properties named password/api_key untouched', () => {
        const body = {
          tools: [{
            type: 'function',
            function: {
              name: 'login',
              parameters: { type: 'object', properties: { password: { type: 'string' }, api_key: { type: 'string' } }, required: ['password'] }
            }
          }]
        };

        expect(service.sanitizeBody(body)).toEqual(body);
      });

      it('leaves message content, non-string values and bare token keys untouched', () => {
        const body = {
          messages: [{ role: 'user', content: 'my password and api_key are in the vault' }],
          password: 12345,
          api_key: null,
          id_token: { sub: 'x' },
          logprobs: { content: [{ token: 'hi', logprob: -0.1 }] }
        };

        expect(service.sanitizeBody(body)).toEqual(body);
      });

      it('redacts a repeated (array-valued) credential field', () => {
        const sanitized = service.sanitizeBody({ password: ['hunter2', 'hunter3'], model: 'x' }) as Record<string, any>;

        expect(sanitized).toEqual({ password: '[REDACTED]', model: 'x' });
      });

      it('redacts credentials in a form-urlencoded string body', () => {
        const sanitized = service.sanitizeBody(
          'grant_type=refresh_token&refresh_token=rt-live&client_secret=cs-live&user%5Bpassword%5D=hunter2&scope=read'
        ) as string;

        expect(sanitized).toBe(
          'grant_type=refresh_token&refresh_token=[REDACTED]&client_secret=[REDACTED]&user%5Bpassword%5D=[REDACTED]&scope=read'
        );
      });

      it('redacts bracketed array fields and tolerates a trailing newline in a form-urlencoded body', () => {
        const sanitized = service.sanitizeBody('password%5B%5D=hunter2&user%5Bapi_key%5D%5B%5D=sk-live&scope=read\n') as string;

        expect(sanitized).toBe('password%5B%5D=[REDACTED]&user%5Bapi_key%5D%5B%5D=[REDACTED]&scope=read');
      });

      it('still redacts a credential in a form body whose other values contain spaces or quotes', () => {
        const sanitized = service.sanitizeBody('password=hunter2&note=hello world "quoted"') as string;

        expect(sanitized).not.toContain('hunter2');
        expect(sanitized).toContain('note=hello world "quoted"');
      });

      it('redacts the other credential names the URL sanitizer already knows', () => {
        const sanitized = service.sanitizeBody({ session_token: 'st', private_key: 'pk', 'x-api-key': 'xk', note: 'ok' });

        expect(sanitized).toEqual({ session_token: '[REDACTED]', private_key: '[REDACTED]', 'x-api-key': '[REDACTED]', note: 'ok' });
      });

      it('leaves a pwd key alone in a body, since tool payloads use it for the working directory', () => {
        const body = { tool: 'shell', pwd: '/home/me/project' };

        expect(service.sanitizeBody(body)).toEqual(body);
        expect(service.sanitizeBody('pwd=/home/me/project&scope=read')).toBe('pwd=/home/me/project&scope=read');
      });

      it('redacts AWS-style secret_access_key and a form field name padded with spaces', () => {
        expect(service.sanitizeBody({ secret_access_key: 'aws-live', oauth_token: 'ot' })).toEqual({
          secret_access_key: '[REDACTED]', oauth_token: '[REDACTED]'
        });
        const sanitized = service.sanitizeBody('scope=read& password =hunter2') as string;
        expect(sanitized).not.toContain('hunter2');
      });

      it('redacts bracketed FormData field names and a bare form-urlencoded token', () => {
        expect(service.sanitizeBody({ 'user[password]': 'hunter2', 'keys[api_key][]': ['a', 'b'], model: 'x' })).toEqual({
          'user[password]': '[REDACTED]', 'keys[api_key][]': '[REDACTED]', model: 'x'
        });
        expect(service.sanitizeBody('token=tk-live&token_type_hint=refresh_token')).toBe('token=[REDACTED]&token_type_hint=refresh_token');
        expect(service.sanitizeBody({ token: 'hi' })).toEqual({ token: 'hi' });
      });

      it('redacts credential-named FormData fields end to end', async () => {
        const form = new FormData();
        form.append('model', 'whisper-1');
        form.append('api_key', 'sk-live');
        form.append('password', 'hunter2');

        const text = await getFetchRequestBody('https://api.openai.com/v1/audio', { body: form });
        const sanitized = service.sanitizeBody(parseBody(text)) as Record<string, any>;

        expect(sanitized).toEqual({ model: 'whisper-1', api_key: '[REDACTED]', password: '[REDACTED]' });
      });
    });

    describe('string bodies (#250)', () => {
      it('redacts credentials in an NDJSON string body (e.g. a top-level array)', () => {
        const ndjson = [
          JSON.stringify({ data_sources: [{ parameters: { key: 'live-key' } }] }),
          JSON.stringify({ ok: true })
        ].join('\n');

        const sanitized = service.sanitizeBody(ndjson) as string;

        expect(sanitized).not.toContain('live-key');
        expect(sanitized).toContain('[REDACTED]');
        expect(sanitized.split('\n')).toHaveLength(2);
      });

      it('redacts a BOM-prefixed JSON document', () => {
        const sanitized = service.sanitizeBody('\uFEFF' + JSON.stringify({ mcp_servers: [{ authorization_token: 'tok' }] })) as string;

        expect(sanitized).not.toContain('"tok"');
      });

      it('scrubs credential-named string values from an unparseable (truncated) body', () => {
        const truncated = '{"data_sources":[{"parameters":{"key":"live-key","endpoint":"https://x"}}],"messages":[{"content":"trunc';

        const sanitized = service.sanitizeBody(truncated) as string;

        expect(sanitized).not.toContain('live-key');
        expect(sanitized).toContain('"key":"[REDACTED]"');
        expect(sanitized).toContain('https://x');
      });

      it.each([
        'say "hi {"password":"hunter2"}',
        '{"a":"b"}\n{"x":"unterminated, {"password":"hunter2"}',
        '"stray quote {"api_key": "hunter2", "other": "ok"} tail"',
      ])('still redacts when an unbalanced quote precedes the credential: %s', (body) => {
        const sanitized = service.sanitizeBody(body) as string;

        expect(sanitized).not.toContain('hunter2');
        expect(sanitized).toContain('[REDACTED]');
      });

      it('redacts a credential whose key contains an escape sequence, in an unparseable body', () => {
        const sanitized = service.sanitizeBody('{"api\\u005fkey":"sk-live-123", "x":') as string;

        expect(sanitized).not.toContain('sk-live-123');
      });

      it('redacts a credential whose key hides the credential word behind a \\u escape, in an unparseable body', () => {
        const sanitized = service.sanitizeBody('{"pass\\u0077ord":"hunter2", "x":') as string;

        expect(sanitized).not.toContain('hunter2');
      });

      it.each([
        ['credential words after a lone quote', '"' + 'keykey'.repeat(400_000) + ' {'],
        ['credential words with no quotes at all', 'key'.repeat(800_000) + ' {'],
        ['a quote before every credential word', '"key '.repeat(500_000) + ' {'],
      ])('scans adversarial unparseable bodies in linear time: %s', (_name, body) => {
        const start = Date.now();

        service.sanitizeBody(body);

        expect(Date.now() - start).toBeLessThan(2000);
      });

      it('redacts every credential in an unparseable body and keeps the rest', () => {
        const sanitized = service.sanitizeBody('{"token":"aaa","note":"keep me","client_secret":"bbb" ,') as string;

        expect(sanitized).not.toMatch(/aaa|bbb/);
        expect(sanitized).toContain('keep me');
      });

      it('scans a large unparseable body with many escaped quotes in linear time', () => {
        const body = '["' + '\\"a'.repeat(120_000) + '", {"password":"hunter2"} ';
        const start = Date.now();

        const sanitized = service.sanitizeBody(body) as string;

        expect(Date.now() - start).toBeLessThan(1000);
        expect(sanitized).not.toContain('hunter2');
      });

      it('redacts a credential value cut off by truncation', () => {
        const sanitized = service.sanitizeBody('{"a":"b","password":"hunter2-trunc') as string;

        expect(sanitized).not.toContain('hunter2');
      });

      it('redacts in linear time when a non-pair string is full of escaped quotes', () => {
        const embedded = '{\\"x\\":1,'.repeat(20000);
        const body = `["${embedded}","q"] {"token":"live-token","tail":"trunc`;

        const start = Date.now();
        const sanitized = service.sanitizeBody(body) as string;

        expect(Date.now() - start).toBeLessThan(1000);
        expect(sanitized).not.toContain('live-token');
      });

      it('redacts an unparseable body in linear time even with a long key-heavy string', () => {
        const long = '{"note":"' + 'monkey '.repeat(40000) + '","token":"live-token","tail":"trunc';

        const start = Date.now();
        const sanitized = service.sanitizeBody(long) as string;

        expect(Date.now() - start).toBeLessThan(1000);
        expect(sanitized).not.toContain('live-token');
      });
    });

    describe('multipart/form-data string bodies (#288)', () => {
      type Part = [name: string, value: string, filename?: string];

      const multipart = (parts: Part[], { eol = '\r\n', boundary = 'XBOUNDARYX', close = true } = {}): string =>
        parts
          .map(([name, value, filename]) =>
            `--${boundary}${eol}Content-Disposition: form-data; name="${name}"${filename ? `; filename="${filename}"` : ''}${eol}${eol}${value}${eol}`
          )
          .join('') + (close ? `--${boundary}--${eol}` : '');

      it('redacts the value of a credential-named part and keeps the rest verbatim', () => {
        const body = multipart([['model', 'whisper-1'], ['api_key', 'sk-SECRET123'], ['file', 'audio-bytes', 'a.wav']]);

        const sanitized = service.sanitizeBody(body) as string;

        expect(sanitized).toBe(multipart([['model', 'whisper-1'], ['api_key', '[REDACTED]'], ['file', 'audio-bytes', 'a.wav']]));
      });

      it('handles LF-only line endings', () => {
        const sanitized = service.sanitizeBody(multipart([['password', 'hunter2'], ['note', 'ok']], { eol: '\n' })) as string;

        expect(sanitized).toBe(multipart([['password', '[REDACTED]'], ['note', 'ok']], { eol: '\n' }));
      });

      it('redacts unquoted, bracketed and bare-token part names', () => {
        const body = [
          '--B', 'Content-Disposition: form-data; name=client_secret', '', 'cs-live',
          '--B', 'Content-Disposition: form-data; name="user[password]"', '', 'hunter2',
          '--B', 'Content-Disposition: form-data; name="token"', '', 'tk-live',
          '--B', 'Content-Disposition: form-data; name="scope"', '', 'read',
          '--B--', ''
        ].join('\r\n');

        const sanitized = service.sanitizeBody(body) as string;

        expect(sanitized).not.toMatch(/cs-live|hunter2|tk-live/);
        expect(sanitized).toContain('read');
        expect(sanitized.match(/\[REDACTED\]/g)).toHaveLength(3);
      });

      it('does not mistake a credential-looking filename for the part name, but redacts a credential-named file part', () => {
        const sanitized = service.sanitizeBody(
          multipart([['upload', 'file-body', 'api_key.txt'], ['secret_key', 'file-secret', 'k.pem']])
        ) as string;

        expect(sanitized).toContain('file-body');
        expect(sanitized).not.toContain('file-secret');
      });

      it('does not read a name= inside a quoted filename as the part name', () => {
        const body = '--B\r\nContent-Disposition: form-data; filename="x;name=foo"; name="password"\r\n\r\nSECRET\r\n--B--\r\n';

        expect(service.sanitizeBody(body) as string).not.toContain('SECRET');
      });

      it('redacts a credential value cut off by truncation, and survives a body cut inside the headers', () => {
        const truncated = multipart([['model', 'm'], ['api_key', 'sk-SECRET123']], { close: false }).slice(0, -4);
        const sanitized = service.sanitizeBody(truncated) as string;
        expect(sanitized).not.toContain('sk-SECRET');

        const cutInHeaders = multipart([['model', 'm']]).replace('--XBOUNDARYX--\r\n', '--XBOUNDARYX\r\nContent-Disposition: form-data; name="api_k');
        expect(() => service.sanitizeBody(cutInHeaders)).not.toThrow();
      });

      it('redacts every credential part when the delimiter line has trailing padding', () => {
        const body = '--B  \r\nContent-Disposition: form-data; name="api_key"\r\n\r\nSECRET1\r\n'
          + '--B\r\nContent-Disposition: form-data; name="model"\r\n\r\nwhisper-1\r\n--B--\r\n';

        const sanitized = service.sanitizeBody(body) as string;

        expect(sanitized).not.toContain('SECRET1');
        expect(sanitized).toContain('whisper-1');
      });

      it('does not split part content on a short boundary found mid-line', () => {
        const body = '--B\r\nContent-Disposition: form-data; name="api_key"\r\n\r\nSE--BCRET7\r\n--B--\r\n';

        expect(service.sanitizeBody(body) as string).not.toContain('CRET7');
      });

      it('redacts a body with a preamble before the first delimiter and an RFC 5987 encoded part name', () => {
        const body = 'preamble text\r\n--B\r\nContent-Disposition: form-data; name*=UTF-8\'\'api_key\r\n\r\nSECRET\r\n--B--';

        const sanitized = service.sanitizeBody(body) as string;

        expect(sanitized).not.toContain('SECRET');
        expect(sanitized).toContain('preamble text');
      });

      it('redacts a credential part that follows a filename ending in a backslash', () => {
        const body = '--B\r\nContent-Disposition: form-data; filename="C:\\dir\\"; name="api_key"\r\n\r\nSECRET\r\n--B--';

        expect(service.sanitizeBody(body)).not.toContain('SECRET');
      });

      it('redacts credential fields of a form-urlencoded value inside a non-credential part', () => {
        const sanitized = service.sanitizeBody(multipart([['note', 'x&password=hunter2'], ['model', 'whisper-1']])) as string;

        expect(sanitized).not.toContain('hunter2');
        expect(sanitized).toContain('whisper-1');
      });

      it('returns a multipart body without credential parts unchanged', () => {
        const body = multipart([['model', 'whisper-1'], ['file', 'a=1&b=2', 'a.txt']]);

        expect(service.sanitizeBody(body)).toBe(body);
      });

      it('redacts a credential name* even when a decoy name precedes it', () => {
        const body = '--B\r\nContent-Disposition: form-data; name="decoy"; name*=UTF-8\'\'api_key\r\n\r\nSECRET\r\n--B--\r\n';

        expect(service.sanitizeBody(body) as string).not.toContain('SECRET');
      });

      it('stays fast on a large whitespace-heavy part', () => {
        const body = multipart([['api_key', 'sk-SECRET'], ['file', ' \n'.repeat(100_000), 'a.txt']]);

        const started = Date.now();
        const sanitized = service.sanitizeBody(body) as string;

        expect(Date.now() - started).toBeLessThan(1000);
        expect(sanitized).not.toContain('sk-SECRET');
      });

      it('still scrubs a credential inside a JSON part', () => {
        const sanitized = service.sanitizeBody(multipart([['metadata', '{"password":"hunter2"}']])) as string;

        expect(sanitized).not.toContain('hunter2');
      });

      it('redacts a single-quoted part name', () => {
        const body = "--B\r\nContent-Disposition: form-data; name='api_key'\r\n\r\nSECRET\r\n--B--\r\n";

        expect(service.sanitizeBody(body) as string).not.toContain('SECRET');
      });

      it('does not treat a content line starting with the closing delimiter text as the end of the body', () => {
        const body = '--B\r\nContent-Disposition: form-data; name="api_key"\r\n\r\nSEC\r\n--B--RET9\r\n--B--\r\n';

        expect(service.sanitizeBody(body) as string).not.toContain('RET9');
      });

      it('leaves a non-multipart string that starts with -- alone', () => {
        expect(service.sanitizeBody('--flag=x\npassword=notaform')).toBe('--flag=x\npassword=notaform');
      });
    });

    it('keeps a JSON __proto__ key in the sanitized body', () => {
      const body = JSON.parse('{"__proto__": {"x": 1}, "a": 2}');

      const sanitized = service.sanitizeBody(body) as Record<string, any>;

      expect(Object.keys(sanitized)).toContain('__proto__');
      expect(Object.getPrototypeOf(sanitized)).toBe(Object.prototype);
    });

    it('replaces subtrees nested past the depth limit instead of failing the whole body', () => {
      let deep: any = { leaf: 'value' };
      for (let i = 0; i < 200; i++) { deep = { child: deep }; }

      const sanitized = JSON.stringify(service.sanitizeBody({ top: 'ok', deep }));

      expect(sanitized).toContain('"top":"ok"');
      expect(sanitized).toContain('[REDACTED: nested too deeply]');
      expect(sanitized).not.toContain('"leaf"');
    });

    it('does not mutate the original body object', () => {
      const body = { data_sources: [{ parameters: { key: 'secret' } }] };
      const original = JSON.parse(JSON.stringify(body));

      service.sanitizeBody(body);

      expect(body).toEqual(original);
    });
  });
});