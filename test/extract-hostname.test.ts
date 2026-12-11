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
