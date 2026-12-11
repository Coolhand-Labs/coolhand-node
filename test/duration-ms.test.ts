import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { AddressInfo } from 'net';
import { Coolhand } from '../src/index';
import { startTimer } from '../src/utils/duration';
import { _resetActiveOwner } from '../src/services/RequestMonitoringService';
import { _resetGlobalState, initializeGlobalMonitoring } from '../src/global-monitor';

// End-to-end over real sockets (same harness as stream-incomplete.test.ts): a local "provider" with
// deliberate delays, the SDK monitoring it through the real patched fetch/http, and a local
// "Coolhand backend" recording what is POSTed. Both interception layers are covered: the Coolhand
// class (RequestMonitoringService) and global monitoring (global-monitor.ts).
const nodeHttp = require('http');
const nodeHttps = require('https');

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const DELAY_MS = 250;
const CHUNK_GAP_MS = 120;
const STREAM_CHUNKS = 3;
// Timers can fire a few ms early; the upper bound only guards against a wildly wrong clock unit.
const EARLY_SLACK_MS = 10;
const MAX_OVERHEAD_MS = 3_000;

describe('startTimer', () => {
  it('measures elapsed milliseconds from when it was started', async () => {
    const elapsedMs = startTimer();
    await pause(60);
    const first = elapsedMs();
    expect(first).toBeGreaterThanOrEqual(60 - EARLY_SLACK_MS);
    expect(first).toBeLessThan(60 + MAX_OVERHEAD_MS);
    await pause(30);
    expect(elapsedMs()).toBeGreaterThan(first);
  });
});

describe.each([
  ['Coolhand class (RequestMonitoringService)', 'class'],
  ['global monitoring (global-monitor)', 'global']
] as const)('duration_ms on captured requests: %s', (_label, mode) => {
  const originals = {
    httpRequest: nodeHttp.request, httpGet: nodeHttp.get, httpsRequest: nodeHttps.request, httpsGet: nodeHttps.get,
    fetch: globalThis.fetch
  };
  const sent: Array<{ llm_request_log: { raw_request: Record<string, any> } }> = [];
  let provider: import('http').Server;
  let backend: import('http').Server;
  let base: string;
  let tmpDir: string;
  const openSockets = new Set<import('net').Socket>();

  const rawRequests = () => sent.map((payload) => payload.llm_request_log.raw_request);
  async function waitForRecords(count: number): Promise<void> {
    for (let i = 0; i < 100 && sent.length < count; i++) { await pause(20); }
    await pause(100);
  }
  function expectDurationAtLeast(record: Record<string, any>, minMs: number): void {
    expect(typeof record.duration_ms).toBe('number');
    expect(record.duration_ms).toBeGreaterThanOrEqual(minMs - EARLY_SLACK_MS);
    expect(record.duration_ms).toBeLessThan(minMs + MAX_OVERHEAD_MS);
  }

  beforeAll(async () => {
    backend = nodeHttp.createServer((req: import('http').IncomingMessage, res: import('http').ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        sent.push(JSON.parse(Buffer.concat(chunks).toString('utf-8')));
        res.setHeader('content-type', 'application/json');
        res.end('{"id":1}');
      });
    });
    provider = nodeHttp.createServer((req: import('http').IncomingMessage, res: import('http').ServerResponse) => {
      const route = req.url ?? '';
      void (async () => {
        if (route === '/slow' || route === '/error') {
          await pause(DELAY_MS);
          res.writeHead(route === '/error' ? 500 : 200, { 'content-type': 'application/json' });
          res.end('{"ok":true}');
          return;
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        for (let i = 0; i < STREAM_CHUNKS && !res.destroyed; i++) {
          res.write(`data: {"i":${i}}\n\n`);
          await pause(CHUNK_GAP_MS);
        }
        if (route === '/stream') { res.end(); }
      })();
    });
    for (const server of [provider, backend]) {
      server.on('connection', (socket) => { openSockets.add(socket); socket.on('close', () => openSockets.delete(socket)); });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    }
    const providerPort = (provider.address() as AddressInfo).port;
    base = `http://127.0.0.1:${providerPort}`;

    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coolhand-duration-'));
    const patternsFile = path.join(tmpDir, 'patterns.json');
    fs.writeFileSync(patternsFile, JSON.stringify({ patterns: [{ name: 'Local LLM', domains: ['127.0.0.1'], ports: [providerPort], headers: {} }] }));

    _resetGlobalState();
    _resetActiveOwner();
    const config = {
      apiKey: 'test-key',
      silent: true,
      baseUrl: `http://127.0.0.1:${(backend.address() as AddressInfo).port}`,
      patternsFile
    };
    if (mode === 'class') {
      new Coolhand(config);
    } else {
      await initializeGlobalMonitoring(config);
    }
  });

  beforeEach(() => { sent.length = 0; });

  afterAll(async () => {
    nodeHttp.request = originals.httpRequest;
    nodeHttp.get = originals.httpGet;
    nodeHttps.request = originals.httpsRequest;
    nodeHttps.get = originals.httpsGet;
    globalThis.fetch = originals.fetch;
    _resetActiveOwner();
    _resetGlobalState();
    for (const socket of openSockets) { socket.destroy(); }
    await Promise.all([provider, backend].map((server) => new Promise((resolve) => server.close(resolve))));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('fetch', () => {
    it('sends the elapsed time of a delayed successful response', async () => {
      await (await fetch(`${base}/slow`)).text();
      await waitForRecords(1);

      expect(rawRequests()).toHaveLength(1);
      expectDurationAtLeast(rawRequests()[0], DELAY_MS);
    });

    it('sends the real elapsed time for an HTTP error status', async () => {
      const response = await fetch(`${base}/error`);
      await response.text();
      await waitForRecords(1);

      expect(rawRequests()[0].status_code).toBe(500);
      expectDurationAtLeast(rawRequests()[0], DELAY_MS);
    });

    it('measures to the end of a streamed body, not to the first byte', async () => {
      const response = await fetch(`${base}/stream`);
      await response.text();
      await waitForRecords(1);

      expect(rawRequests()[0]).not.toHaveProperty('stream_incomplete');
      expectDurationAtLeast(rawRequests()[0], STREAM_CHUNKS * CHUNK_GAP_MS);
    });

    it('sends the time until the stream was abandoned for a cut-off stream', async () => {
      const response = await fetch(`${base}/hold`);
      const reader = (response.body as ReadableStream<Uint8Array>).getReader();
      await reader.read();
      await pause(CHUNK_GAP_MS);
      await reader.cancel();
      await waitForRecords(1);

      expect(rawRequests()[0].stream_incomplete).toBe(true);
      expectDurationAtLeast(rawRequests()[0], CHUNK_GAP_MS);
      expect(rawRequests()[0].duration_ms).toBeLessThan(STREAM_CHUNKS * CHUNK_GAP_MS + MAX_OVERHEAD_MS);
    });
  });

  describe('http', () => {
    function get(url: string, onResponse: (res: import('http').IncomingMessage) => void) {
      const req = nodeHttp.get(url, onResponse);
      req.on('error', () => undefined);
      return req;
    }

    it('sends the elapsed time of a delayed successful response', async () => {
      get(`${base}/slow`, (res) => res.resume());
      await waitForRecords(1);

      expect(rawRequests()).toHaveLength(1);
      expectDurationAtLeast(rawRequests()[0], DELAY_MS);
    });

    it('sends the real elapsed time for an HTTP error status', async () => {
      get(`${base}/error`, (res) => res.resume());
      await waitForRecords(1);

      expect(rawRequests()[0].status_code).toBe(500);
      expectDurationAtLeast(rawRequests()[0], DELAY_MS);
    });

    it('measures to the end of a streamed body, not to the first byte', async () => {
      get(`${base}/stream`, (res) => res.resume());
      await waitForRecords(1);

      expect(rawRequests()[0]).not.toHaveProperty('stream_incomplete');
      expectDurationAtLeast(rawRequests()[0], STREAM_CHUNKS * CHUNK_GAP_MS);
    });

    it('sends the time until the response was destroyed for a cut-off stream', async () => {
      get(`${base}/hold`, (res) => {
        res.once('data', () => { setTimeout(() => res.destroy(), CHUNK_GAP_MS); });
      });
      await waitForRecords(1);

      expect(rawRequests()[0].stream_incomplete).toBe(true);
      expectDurationAtLeast(rawRequests()[0], CHUNK_GAP_MS);
      expect(rawRequests()[0].duration_ms).toBeLessThan(STREAM_CHUNKS * CHUNK_GAP_MS + MAX_OVERHEAD_MS);
    });
  });
});
