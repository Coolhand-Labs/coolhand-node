import { Coolhand } from '../src/index';
import { LoggingService } from '../src/services/LoggingService';
import { FeedbackService } from '../src/services/FeedbackService';
import { ClientFileService } from '../src/services/ClientFileService';
import { CoolhandCallData } from '../src/types';
import { _resetGlobalState } from '../src/global-monitor';

const fakeCallData: CoolhandCallData = {
  id: 1,
  timestamp: new Date().toISOString(),
  method: 'POST',
  url: 'https://api.openai.com/v1/chat/completions',
  headers: {},
  request_body: null,
  response_body: null,
  response_headers: null,
  status_code: 200,
  protocol: 'https'
};

describe('baseUrl validation errors never echo credentials', () => {
  it.each([
    ['user:SECRETPW@host.com', 'scheme forgotten'],
    ['  https://user:SECRETPW@', 'leading whitespace'],
    ['https://user:p@SECRETPW@', 'password containing @'],
    ['https://host.com?apikey=SECRETPW', 'query string'],
    ['https://host.com#SECRETPW', 'fragment'],
    ['http://user:SECRETPW@example.com', 'non-https with userinfo'],
  ])('%s (%s)', (baseUrl) => {
    let message = '';
    try { new Coolhand({ apiKey: 'test-key', baseUrl, silent: true }); } catch (err) { message = (err as Error).message; }
    expect(message).not.toBe('');
    expect(message).not.toContain('SECRETPW');
  });

  it('rejects a non-string baseUrl with a validation error rather than a TypeError from the message builder', () => {
    expect(() => new Coolhand({ apiKey: 'test-key', baseUrl: 123 as unknown as string, silent: true })).toThrow(/baseUrl/);
  });
});

describe('baseUrl configuration', () => {
  describe('Coolhand constructor', () => {
    it('uses the default endpoint when baseUrl is omitted', () => {
      const client = new Coolhand({ apiKey: 'test-key', silent: true });
      expect(client.getStats().apiEndpoint).toBe('https://coolhandlabs.com/api/v2/llm_request_logs');
    });

    it('uses a custom https baseUrl', () => {
      const client = new Coolhand({
        apiKey: 'test-key',
        silent: true,
        baseUrl: 'https://feedback.example.com'
      });
      expect(client.getStats().apiEndpoint).toBe('https://feedback.example.com/api/v2/llm_request_logs');
    });

    it('normalizes trailing slashes on baseUrl', () => {
      const client = new Coolhand({
        apiKey: 'test-key',
        silent: true,
        baseUrl: 'https://feedback.example.com/'
      });
      expect(client.getStats().apiEndpoint).toBe('https://feedback.example.com/api/v2/llm_request_logs');
    });

    it('normalizes multiple trailing slashes', () => {
      const client = new Coolhand({
        apiKey: 'test-key',
        silent: true,
        baseUrl: 'https://feedback.example.com///'
      });
      expect(client.getStats().apiEndpoint).toBe('https://feedback.example.com/api/v2/llm_request_logs');
    });

    it('accepts http://localhost for local dev', () => {
      expect(() => new Coolhand({
        apiKey: 'test-key',
        silent: true,
        baseUrl: 'http://localhost:3000'
      })).not.toThrow();
    });

    it('accepts http://127.0.0.1 for local dev', () => {
      expect(() => new Coolhand({
        apiKey: 'test-key',
        silent: true,
        baseUrl: 'http://127.0.0.1:8080'
      })).not.toThrow();
    });

    it('accepts http://[::1] (IPv6 loopback) for local dev', () => {
      expect(() => new Coolhand({
        apiKey: 'test-key',
        silent: true,
        baseUrl: 'http://[::1]:3000'
      })).not.toThrow();
    });

    it('rejects http://0.0.0.0 (unspecified address)', () => {
      expect(() => new Coolhand({
        apiKey: 'test-key',
        silent: true,
        baseUrl: 'http://0.0.0.0:3000'
      })).toThrow('baseUrl must use https://');
    });

    it('rejects http:// on a non-localhost host', () => {
      expect(() => new Coolhand({
        apiKey: 'test-key',
        silent: true,
        baseUrl: 'http://feedback.example.com'
      })).toThrow('baseUrl must use https://');
    });

    it('rejects a non-URL string', () => {
      expect(() => new Coolhand({
        apiKey: 'test-key',
        silent: true,
        baseUrl: 'not-a-url'
      })).toThrow('Invalid baseUrl');
    });

    it.each([
      ['a / in the password', 'https://user:pa/ss@host.com', 'pa/ss'],
      ['a ? in the password', 'https://user:abc?def@host.com', 'abc'],
      ['a # in the password', 'https://user:abc#def@host.com', 'abc'],
    ])('does not echo any part of a malformed password (%s) in the error', (_name, baseUrl, secret) => {
      let message = '';
      try {
        new Coolhand({ apiKey: 'test-key', silent: true, baseUrl });
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toContain('Invalid baseUrl');
      expect(message).not.toContain(secret);
      expect(message).not.toContain('user:');
    });

    it('rejects ftp:// (valid URL, wrong scheme)', () => {
      expect(() => new Coolhand({
        apiKey: 'test-key',
        silent: true,
        baseUrl: 'ftp://files.example.com'
      })).toThrow('baseUrl must use https://');
    });

    // Pin these so a future refactor to startsWith/includes can't accidentally allow them
    it('rejects http://localhost.attacker.com (prefix-bypass attempt)', () => {
      expect(() => new Coolhand({
        apiKey: 'test-key',
        silent: true,
        baseUrl: 'http://localhost.attacker.com'
      })).toThrow('baseUrl must use https://');
    });

    it('rejects http://127.0.0.1.evil.com (prefix-bypass attempt)', () => {
      expect(() => new Coolhand({
        apiKey: 'test-key',
        silent: true,
        baseUrl: 'http://127.0.0.1.evil.com'
      })).toThrow('baseUrl must use https://');
    });
  });

  describe('LoggingService', () => {
    it('builds the correct endpoint from a custom baseUrl', () => {
      const svc = new LoggingService({
        apiKey: 'k',
        silent: true,
        baseUrl: 'https://self-hosted.internal'
      });
      expect(svc.getApiEndpoint()).toBe('https://self-hosted.internal/api/v2/llm_request_logs');
    });

    it('POSTs to the custom baseUrl at the HTTP layer', async () => {
      const mockFetch = jest.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ id: 42 })
      });
      const originalFetch = globalThis.fetch;
      globalThis.fetch = mockFetch as any;
      try {
        const svc = new LoggingService({
          apiKey: 'k',
          silent: true,
          baseUrl: 'https://self-hosted.example.com'
        });
        await svc.logRequestToAPI(fakeCallData);
        expect(mockFetch).toHaveBeenCalledWith(
          'https://self-hosted.example.com/api/v2/llm_request_logs',
          expect.objectContaining({ method: 'POST' })
        );
      } finally {
        globalThis.fetch = originalFetch;
      }
    });
  });

  describe('FeedbackService', () => {
    it('builds the correct endpoint from a custom baseUrl', () => {
      const svc = new FeedbackService({
        apiKey: 'k',
        silent: true,
        baseUrl: 'https://self-hosted.internal'
      });
      expect(svc.getApiEndpoint()).toBe('https://self-hosted.internal/api/v2/llm_request_log_feedbacks');
    });

    it('POSTs to the custom baseUrl at the HTTP layer', async () => {
      const mockFetch = jest.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ id: 1, like: true })
      });
      const originalFetch = globalThis.fetch;
      globalThis.fetch = mockFetch as any;
      try {
        const svc = new FeedbackService({
          apiKey: 'k',
          silent: true,
          baseUrl: 'https://self-hosted.example.com'
        });
        await svc.createFeedback({ like: true });
        expect(mockFetch).toHaveBeenCalledWith(
          'https://self-hosted.example.com/api/v2/llm_request_log_feedbacks',
          expect.objectContaining({ method: 'POST' })
        );
      } finally {
        globalThis.fetch = originalFetch;
      }
    });
  });

  describe('baseUrl shape validation (#250)', () => {
    it('rejects userinfo without echoing the credentials in the error', () => {
      let message = '';
      try {
        new Coolhand({ apiKey: 'k', silent: true, baseUrl: 'https://admin:hunter2@feedback.example.com' });
      } catch (e) {
        message = (e as Error).message;
      }
      expect(message).toMatch(/credentials/);
      expect(message).not.toContain('hunter2');
      expect(message).not.toContain('admin');
    });

    it('does not echo userinfo from other validation errors either', () => {
      expect(() => new Coolhand({ apiKey: 'k', silent: true, baseUrl: 'ftp://admin:hunter2@feedback.example.com' }))
        .toThrow(expect.objectContaining({ message: expect.not.stringContaining('hunter2') }));
    });

    it.each(['https://feedback.example.com?x=1', 'https://feedback.example.com/base#frag', 'https://feedback.example.com?'])(
      'rejects a baseUrl with a query string or fragment: %s',
      (baseUrl) => {
        expect(() => new Coolhand({ apiKey: 'k', silent: true, baseUrl })).toThrow(/query string or fragment/);
      }
    );
  });

  describe('request timeout (#250)', () => {
    it.each([
      ['sendRequest', async () => new LoggingService({ apiKey: 'k', silent: true }).logRequestToAPI(fakeCallData)],
      ['sendMultipart', async () => new ClientFileService({ apiKey: 'k', silent: true })
        .createClientFile({ name: 't', filename: 't.txt', file: Buffer.from('hi') })],
      ['fetchWithHeaders', async () => new FeedbackService({ apiKey: 'k', silent: true }).getFeedback('1').catch(() => null)],
    ])('attaches an AbortSignal to the %s fetch', async (_name, run) => {
      const mockFetch = jest.fn().mockResolvedValue({
        ok: true,
        headers: new Headers(),
        json: () => Promise.resolve({ id: 1 }),
        text: () => Promise.resolve('{"id":1}')
      });
      const originalFetch = globalThis.fetch;
      globalThis.fetch = mockFetch as any;
      try {
        await run();
        expect(mockFetch).toHaveBeenCalledWith(
          expect.any(String),
          expect.objectContaining({ signal: expect.any(AbortSignal) })
        );
      } finally {
        globalThis.fetch = originalFetch;
      }
    });
  });

  describe('requestTimeoutMs option (#254)', () => {
    async function timeoutUsedBy(build: () => { run(): Promise<unknown> }): Promise<number[]> {
      const timeoutSpy = jest.spyOn(AbortSignal, 'timeout');
      const originalFetch = globalThis.fetch;
      globalThis.fetch = jest.fn().mockResolvedValue({
        ok: true, headers: new Headers(), json: () => Promise.resolve({ id: 1 }), text: () => Promise.resolve('{"id":1}')
      }) as any;
      try {
        await build().run();
        return timeoutSpy.mock.calls.map(([ms]) => ms);
      } finally {
        globalThis.fetch = originalFetch;
        timeoutSpy.mockRestore();
      }
    }

    it('defaults to 30s', async () => {
      const svc = new LoggingService({ apiKey: 'k', silent: true });
      expect(await timeoutUsedBy(() => ({ run: () => svc.logRequestToAPI(fakeCallData) }))).toEqual([30_000]);
    });

    it('applies a custom value to sendRequest and fetchWithHeaders calls', async () => {
      const svc = new LoggingService({ apiKey: 'k', silent: true, requestTimeoutMs: 90_000 });
      expect(await timeoutUsedBy(() => ({ run: () => svc.logRequestToAPI(fakeCallData) }))).toEqual([90_000]);
      const feedback = new FeedbackService({ apiKey: 'k', silent: true, requestTimeoutMs: 45_000 });
      expect(await timeoutUsedBy(() => ({ run: () => feedback.getFeedback('1').catch(() => null) }))).toEqual([45_000]);
    });

    it('does not shorten the separate file upload ceiling', async () => {
      const svc = new ClientFileService({ apiKey: 'k', silent: true, requestTimeoutMs: 1_000 });
      const used = await timeoutUsedBy(() => ({
        run: () => svc.createClientFile({ name: 't', filename: 't.txt', file: Buffer.from('hi') })
      }));
      expect(used).toEqual([10 * 60_000]);
    });

    it('is passed through from the Coolhand constructor', async () => {
      const coolhand = new Coolhand({ apiKey: 'k', silent: true, requestTimeoutMs: 12_000 });
      const used = await timeoutUsedBy(() => ({ run: () => coolhand.createFeedback({ llm_request_log_id: 1, like: true }) }));
      expect(used).toEqual([12_000]);
    });

    it.each([0, -5, NaN, Infinity, 0.5, 1e20, '30' as unknown as number])('rejects an invalid value: %p', (requestTimeoutMs) => {
      expect(() => new Coolhand({ apiKey: 'k', silent: true, requestTimeoutMs })).toThrow(/requestTimeoutMs/);
    });
  });

  describe('read-path response shape (#250)', () => {
    it.each(['null', '42', '"text"'])('rejects a non-object JSON body (%s) instead of returning it to callers', async (text) => {
      const originalFetch = globalThis.fetch;
      globalThis.fetch = jest.fn().mockResolvedValue({
        ok: true, status: 200, headers: new Headers(), text: () => Promise.resolve(text)
      }) as any;
      try {
        await expect(new FeedbackService({ apiKey: 'k', silent: true }).getFeedback('1'))
          .rejects.toThrow(/was not a JSON object/);
      } finally {
        globalThis.fetch = originalFetch;
      }
    });
  });

  describe('redirect handling', () => {
    it('sends redirect: "error" on the sendRequest (JSON POST) path', async () => {
      const mockFetch = jest.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ id: 42 })
      });
      const originalFetch = globalThis.fetch;
      globalThis.fetch = mockFetch as any;
      try {
        const svc = new LoggingService({
          apiKey: 'k',
          silent: true,
          baseUrl: 'https://self-hosted.example.com'
        });
        await svc.logRequestToAPI(fakeCallData);
        expect(mockFetch).toHaveBeenCalledWith(
          expect.any(String),
          expect.objectContaining({ redirect: 'error' })
        );
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    it('sends redirect: "error" on the sendMultipart (upload) path', async () => {
      const mockFetch = jest.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ id: 1 })
      });
      const originalFetch = globalThis.fetch;
      globalThis.fetch = mockFetch as any;
      try {
        const svc = new ClientFileService({
          apiKey: 'k',
          silent: true,
          baseUrl: 'https://self-hosted.example.com'
        });
        await svc.createClientFile({ name: 'test.txt', filename: 'test.txt', file: Buffer.from('hi') });
        expect(mockFetch).toHaveBeenCalledWith(
          expect.any(String),
          expect.objectContaining({ redirect: 'error' })
        );
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    it('sends redirect: "error" on the getJson (fetchWithHeaders) path', async () => {
      const mockFetch = jest.fn().mockResolvedValue({
        ok: true,
        status: 200,
        text: () => Promise.resolve('{}'),
        headers: new Headers()
      });
      const originalFetch = globalThis.fetch;
      globalThis.fetch = mockFetch as any;
      try {
        const svc = new FeedbackService({
          apiKey: 'k',
          silent: true,
          baseUrl: 'https://self-hosted.example.com'
        });
        await svc.getFeedback('123');
        expect(mockFetch).toHaveBeenCalledWith(
          expect.any(String),
          expect.objectContaining({ redirect: 'error' })
        );
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    it('a followed-redirect TypeError from fetch fails closed instead of leaking the request', async () => {
      const mockFetch = jest.fn().mockRejectedValue(
        new TypeError('fetch failed: unexpected redirect')
      );
      const originalFetch = globalThis.fetch;
      globalThis.fetch = mockFetch as any;
      const errorSpy = jest.spyOn(console, 'error').mockImplementation();
      try {
        const svc = new LoggingService({
          apiKey: 'k',
          silent: true,
          baseUrl: 'https://self-hosted.example.com'
        });
        const result = await svc.logRequestToAPI(fakeCallData);
        expect(result).toBeNull();
        expect(errorSpy).toHaveBeenCalled();
      } finally {
        globalThis.fetch = originalFetch;
        errorSpy.mockRestore();
      }
    });
  });

  describe('COOLHAND_BASE_URL environment variable', () => {
    const envKeys = ['COOLHAND_API_KEY', 'COOLHAND_BASE_URL', 'COOLHAND_SILENT'];
    const envBackup: Record<string, string | undefined> = {};

    beforeEach(() => {
      _resetGlobalState();
      jest.resetModules();
      jest.spyOn(console, 'log').mockImplementation();
      jest.spyOn(console, 'warn').mockImplementation();
      jest.spyOn(console, 'error').mockImplementation();
      for (const k of envKeys) { envBackup[k] = process.env[k]; }

      globalThis.fetch = jest.fn().mockResolvedValue({
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        clone: () => ({ text: () => Promise.resolve('{}') }),
      }) as any;
    });

    afterEach(() => {
      jest.restoreAllMocks();
      for (const k of envKeys) {
        if (envBackup[k] === undefined) { delete process.env[k]; }
        else { process.env[k] = envBackup[k]; }
      }
    });

    it('reads COOLHAND_BASE_URL and uses it as the API host', async () => {
      process.env.COOLHAND_API_KEY = 'env-key';
      process.env.COOLHAND_BASE_URL = 'https://self-hosted.example.com';

      await import('../src/auto-monitor');
      await new Promise(r => setTimeout(r, 50));

      const { getGlobalStats } = await import('../src/global-monitor');
      expect(getGlobalStats().apiEndpoint).toBe(
        'https://self-hosted.example.com/api/v2/llm_request_logs'
      );
    });

    it('uses the default host when COOLHAND_BASE_URL is not set', async () => {
      process.env.COOLHAND_API_KEY = 'env-key';
      delete process.env.COOLHAND_BASE_URL;

      await import('../src/auto-monitor');
      await new Promise(r => setTimeout(r, 50));

      const { getGlobalStats } = await import('../src/global-monitor');
      expect(getGlobalStats().apiEndpoint).toBe(
        'https://coolhandlabs.com/api/v2/llm_request_logs'
      );
    });
  });
});
