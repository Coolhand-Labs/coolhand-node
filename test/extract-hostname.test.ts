import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { extractRequestHostname } from '../src/utils/extract-hostname';
import { _resetGlobalState, initializeGlobalMonitoring } from '../src/global-monitor';
import { _resetActiveOwner } from '../src/services/RequestMonitoringService';

// require() gives the mutable module object the interceptors patch (an `import *` namespace is read-only).
const http = require('http');

describe('extractRequestHostname', () => {
  it('reads the hostname from every shape debugRequest is called with', () => {
    expect(extractRequestHostname('https://api.example.com/v1?key=secret')).toBe('api.example.com');
    expect(extractRequestHostname(new URL('https://api.example.com/v1'))).toBe('api.example.com');
    expect(extractRequestHostname({ hostname: 'a.example.com' })).toBe('a.example.com');
    expect(extractRequestHostname({ host: 'b.example.com' })).toBe('b.example.com');
    expect(extractRequestHostname({ url: 'https://c.example.com/x?key=secret' })).toBe('c.example.com');
  });

  it.each([undefined, null, {}])('returns "unknown" instead of throwing for %j', (value) => {
    expect(extractRequestHostname(value)).toBe('unknown');
  });
});

describe('patched http.request with no options', () => {
  const originals = { request: http.request, get: http.get, fetch: globalThis.fetch };

  afterAll(() => {
    http.request = originals.request;
    http.get = originals.get;
    globalThis.fetch = originals.fetch;
    _resetActiveOwner();
    _resetGlobalState();
  });

  it('does not throw into the host where native http.request accepts undefined/null', async () => {
    _resetGlobalState();
    _resetActiveOwner();
    await initializeGlobalMonitoring({ apiKey: 'test-key', silent: true, dryRun: true });

    for (const options of [undefined, null]) {
      // Native http.request(undefined) targets localhost:80; destroy it before it connects.
      const req = http.request(options);
      req.on('error', () => undefined);
      req.destroy();
    }
  });
});

describe('patched http.request with non-string href/url options', () => {
  const originals = { request: http.request, get: http.get, fetch: globalThis.fetch };

  afterAll(() => {
    http.request = originals.request;
    http.get = originals.get;
    globalThis.fetch = originals.fetch;
    _resetActiveOwner();
    _resetGlobalState();
  });

  it.each([
    ['href as a URL object', { href: new URL('http://127.0.0.1:9/x') }],
    ['url as a URL object', { url: new URL('http://127.0.0.1:9/x') }],
    ['url as a number', { url: 5 }]
  ])('does not throw into the host for %s (native Node ignores both)', async (_label, extra) => {
    // The request has to match a pattern for the URL-building/exclusion code to run, so match 127.0.0.1.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coolhand-href-'));
    const patternsFile = path.join(dir, 'patterns.json');
    fs.writeFileSync(patternsFile, JSON.stringify({ patterns: [{ name: 'Local', domains: ['127.0.0.1'], headers: {} }] }));
    try {
      _resetGlobalState();
      _resetActiveOwner();
      await initializeGlobalMonitoring({ apiKey: 'test-key', silent: true, dryRun: true, patternsFile, excludeApiPatterns: ['never-matches.invalid'] });

      const req = http.request({ hostname: '127.0.0.1', port: 9, path: '/x', ...extra });
      req.on('error', () => undefined);
      req.destroy();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('getFetchMethod / buildRequestURL with unusual option types', () => {
  it('coerces a non-string fetch init.method like native fetch does', () => {
    const { getFetchMethod } = require('../src/utils/fetch-request-helpers');
    expect(getFetchMethod('https://a.test', { method: ['GET'] })).toBe('GET');
    expect(getFetchMethod('https://a.test', { method: { toString: () => 'POST' } })).toBe('POST');
    expect(getFetchMethod('https://a.test', {})).toBe('GET');
  });

  it('ignores a non-string href instead of returning it', () => {
    const { buildRequestURL } = require('../src/utils/build-url');
    expect(buildRequestURL({ hostname: 'a.test', path: '/x', href: new URL('http://other.test/') }, 'https')).toBe('https://a.test/x');
    expect(buildRequestURL({ href: 'https://b.test/y' }, 'https')).toBe('https://b.test/y');
  });
});
