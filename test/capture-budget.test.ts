import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { AddressInfo } from 'net';
import { Coolhand } from '../src/index';
import { _resetActiveOwner } from '../src/services/RequestMonitoringService';
import { _resetGlobalState, initializeGlobalMonitoring } from '../src/global-monitor';
import { CaptureBudget, MAX_GLOBAL_CAPTURE_BYTES, globalCaptureBudget } from '../src/utils/capture-budget';
import { CappedBuffer, truncationMessage } from '../src/utils/capped-buffer';
import { createDeferredBodyCapture } from '../src/utils/deferred-body-capture';
import { readCappedResponseText, teeResponseForCapture } from '../src/utils/capped-fetch-body';

const bytes = (n: number, fill = 0x61) => Buffer.alloc(n, fill);

describe('CaptureBudget', () => {
  it('keeps its counters out of own properties, so Jest soft-deleting globals cannot make writes recurse', () => {
    // The budget lives on globalThis. Jest replaces the own properties of objects left there with
    // accessors whose setter calls Reflect.set on itself, so a `this.used += n` property write would
    // recurse forever on Node 18/20 once a later test file reused the shared budget.
    const budget = new CaptureBudget(10);
    expect(Object.getOwnPropertyNames(budget)).toEqual([]);
    expect(Object.getOwnPropertySymbols(budget)).toEqual([]);

    // Simulate the soft delete: every own property becomes a self-referencing accessor.
    for (const key of Reflect.ownKeys(budget)) {
      const descriptor = Reflect.getOwnPropertyDescriptor(budget, key);
      if (!descriptor?.configurable) { continue; }
      Reflect.defineProperty(budget, key, { configurable: true, get: () => descriptor.value, set: (value) => { Reflect.set(budget, key, value); } });
    }

    expect(budget.reserve(4)).toBe(4);
    budget.release(1);
    expect(budget.usedBytes).toBe(3);
  });

  it('grants what is left, never more, and takes released bytes back', () => {
    const budget = new CaptureBudget(10);
    expect(budget.reserve(6)).toBe(6);
    expect(budget.reserve(6)).toBe(4);
    expect(budget.reserve(1)).toBe(0);
    expect(budget.usedBytes).toBe(10);
    budget.release(7);
    expect(budget.usedBytes).toBe(3);
    expect(budget.reserve(100)).toBe(7);
  });

  it('never goes negative on an over-release', () => {
    const budget = new CaptureBudget(10);
    budget.release(5);
    expect(budget.usedBytes).toBe(0);
  });

  it('defaults the process-wide pool to 256 MiB', () => {
    expect(MAX_GLOBAL_CAPTURE_BYTES).toBe(256 * 1024 * 1024);
    expect(globalCaptureBudget.limitBytes).toBe(MAX_GLOBAL_CAPTURE_BYTES);
  });

  it('a lease returns all it holds in one idempotent release', () => {
    const budget = new CaptureBudget(100);
    const lease = budget.lease({});
    lease.reserve(30);
    lease.reserve(20);
    expect(budget.usedBytes).toBe(50);
    lease.release();
    lease.release();
    expect(budget.usedBytes).toBe(0);
  });
});

describe('CappedBuffer with a capture budget', () => {
  it('truncates like the per-request cap when the budget runs out, reporting why', () => {
    const budget = new CaptureBudget(8);
    const onTruncate = jest.fn();
    const buffer = new CappedBuffer(1024, onTruncate, budget);

    buffer.push(Buffer.from('abcdef'));
    buffer.push(Buffer.from('ghijkl'));

    expect(buffer.text()).toBe('abcdefgh');
    expect(buffer.isTruncated).toBe(true);
    expect(onTruncate).toHaveBeenCalledTimes(1);
    expect(onTruncate).toHaveBeenCalledWith('budget');
    expect(budget.usedBytes).toBe(8);
  });

  it('reports the per-request cap as such even with a budget attached', () => {
    const onTruncate = jest.fn();
    const buffer = new CappedBuffer(4, onTruncate, new CaptureBudget(1000));
    buffer.push(Buffer.from('abcdefgh'));
    expect(buffer.text()).toBe('abcd');
    expect(onTruncate).toHaveBeenCalledWith('cap');
  });

  it('keeps nothing after truncation, even if budget frees up (no gap mid-body)', () => {
    const budget = new CaptureBudget(10);
    const other = new CappedBuffer(100, undefined, budget);
    other.push(bytes(6));
    const buffer = new CappedBuffer(100, undefined, budget);
    buffer.push(Buffer.from('1234567890'));
    expect(buffer.text()).toBe('1234');

    other.release();
    buffer.push(Buffer.from('LATER'));
    expect(buffer.text()).toBe('1234');
    expect(budget.usedBytes).toBe(4);
  });

  it('a full budget yields an empty, truncated capture and never throws', () => {
    const budget = new CaptureBudget(0);
    const buffer = new CappedBuffer(100, undefined, budget);
    expect(() => buffer.push(Buffer.from('abc'))).not.toThrow();
    expect(buffer.text()).toBe('');
    expect(buffer.isTruncated).toBe(true);
  });

  it('reserves only what it keeps when its own cap is hit first', () => {
    const budget = new CaptureBudget(1000);
    const buffer = new CappedBuffer(5, undefined, budget);
    buffer.push(bytes(20));
    expect(budget.usedBytes).toBe(5);
  });

  it('release() returns the reservation, empties the buffer, and ignores later chunks', () => {
    const budget = new CaptureBudget(100);
    const buffer = new CappedBuffer(100, undefined, budget);
    buffer.push(bytes(40));
    buffer.release();
    buffer.release();
    expect(budget.usedBytes).toBe(0);
    expect(buffer.text()).toBe('');
    buffer.push(bytes(40));
    expect(budget.usedBytes).toBe(0);
  });

  it('without a budget behaves as before', () => {
    const buffer = new CappedBuffer(4);
    buffer.push(Buffer.from('abcdef'));
    expect(buffer.text()).toBe('abcd');
    buffer.release();
    expect(buffer.text()).toBe('');
  });

  it('shares one pool fairly under concurrency: the total never passes the limit and all of it comes back', () => {
    const budget = new CaptureBudget(1000);
    const buffers = Array.from({ length: 50 }, () => new CappedBuffer(100, undefined, budget));
    for (let round = 0; round < 10; round++) {
      for (const buffer of buffers) { buffer.push(bytes(10)); }
      expect(budget.usedBytes).toBeLessThanOrEqual(1000);
    }
    expect(budget.usedBytes).toBe(1000);
    expect(buffers.filter((b) => b.isTruncated).length).toBeGreaterThan(0);
    buffers.forEach((b) => b.release());
    expect(budget.usedBytes).toBe(0);
  });

  it('describes which limit cut the capture', () => {
    expect(truncationMessage('Response body', 3, 100, 'cap')).toContain('exceeded 100 bytes');
    expect(truncationMessage('Response body', 3, 100, 'budget')).toContain('capture budget');
  });
});

describe('createDeferredBodyCapture and the budget', () => {
  it('returns the reservation after flush, and after discard without parsing', () => {
    const budget = new CaptureBudget(100);
    const make = () => {
      const buffer = new CappedBuffer(100, undefined, budget);
      buffer.push(Buffer.from('{"a":1}'));
      return buffer;
    };
    const assign = jest.fn();
    const sanitize = jest.fn((b: any) => b);

    createDeferredBodyCapture(make(), sanitize, assign, jest.fn()).flush();
    expect(assign).toHaveBeenCalledWith({ a: 1 });
    expect(budget.usedBytes).toBe(0);

    const discarded = createDeferredBodyCapture(make(), sanitize, assign, jest.fn());
    expect(budget.usedBytes).toBe(7);
    discarded.discard();
    discarded.flush();
    expect(budget.usedBytes).toBe(0);
    expect(assign).toHaveBeenCalledTimes(1);
  });
});

describe('fetch capture and the global budget', () => {
  const originalLimit = globalCaptureBudget.limitBytes;
  afterEach(() => {
    globalCaptureBudget.setLimit(originalLimit);
    expect(globalCaptureBudget.usedBytes).toBe(0);
  });

  const stream = (chunks: Uint8Array[], failAfter?: number) => {
    let i = 0;
    return new ReadableStream<Uint8Array>({
      pull(controller) {
        if (failAfter !== undefined && i >= failAfter) { controller.error(new Error('source failed')); return; }
        if (i >= chunks.length) { controller.close(); return; }
        controller.enqueue(chunks[i++]);
      }
    }, { highWaterMark: 0 }); // pull on demand, so an error cannot discard a queued chunk
  };
  const chunks = ['aaaa', 'bbbb', 'cccc'].map((s) => new TextEncoder().encode(s));

  it('truncates the capture but hands the host the whole body, then releases', async () => {
    globalCaptureBudget.setLimit(6);
    const onTruncate = jest.fn();
    const { response, captured } = teeResponseForCapture(new Response(stream(chunks)), 1000, onTruncate);

    expect(await response.text()).toBe('aaaabbbbcccc');
    expect(await captured).toBe('aaaabb');
    expect(onTruncate).toHaveBeenCalledWith('budget');
    expect(globalCaptureBudget.usedBytes).toBe(0);
  });

  it('releases when the host cancels the body', async () => {
    const { response, captured } = teeResponseForCapture(new Response(stream(chunks)), 1000);
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    await reader.read();
    expect(globalCaptureBudget.usedBytes).toBe(4);
    await reader.cancel();
    await captured;
    expect(globalCaptureBudget.usedBytes).toBe(0);
  });

  it('releases when the source errors mid-body', async () => {
    const { response, captured, takeOutcome } = teeResponseForCapture(new Response(stream(chunks, 1)), 1000);
    await expect(response.text()).rejects.toThrow('source failed');
    await expect(captured).rejects.toThrow('source failed');
    expect(takeOutcome().text).toBe('aaaa');
    expect(globalCaptureBudget.usedBytes).toBe(0);
  });

  it('releases when the host never reads and the idle timeout finalizes the capture', async () => {
    const { response, captured } = teeResponseForCapture(new Response(stream(chunks)), 1000, undefined, 20);
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    await reader.read();
    await captured;
    expect(globalCaptureBudget.usedBytes).toBe(0);
    await reader.cancel();
  });

  it('releases the clone read of a response, including when the body errors', async () => {
    globalCaptureBudget.setLimit(5);
    await expect(readCappedResponseText(new Response(stream(chunks)))).resolves.toBe('aaaab');
    expect(globalCaptureBudget.usedBytes).toBe(0);
    await expect(readCappedResponseText(new Response(stream(chunks, 1)))).rejects.toThrow('source failed');
    expect(globalCaptureBudget.usedBytes).toBe(0);
  });
});

// End to end over real sockets, through both interceptors: the instance-based monitor
// (`new Coolhand()`) and global monitoring.
const nodeHttp = require('http');
const nodeHttps = require('https');
const FRAMES = ['data: {"delta":"a"}\n\n', 'data: {"delta":"b"}\n\n', 'data: [DONE]\n\n'];
const FULL = FRAMES.join('');
const pause = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));

describe.each(['instance', 'global'] as const)('global capture budget end to end (%s monitoring)', (mode) => {
  const originals = {
    httpRequest: nodeHttp.request, httpGet: nodeHttp.get, httpsRequest: nodeHttps.request, httpsGet: nodeHttps.get,
    fetch: globalThis.fetch
  };
  const originalLimit = globalCaptureBudget.limitBytes;
  const sent: Array<{ llm_request_log: { raw_request: Record<string, any> } }> = [];
  let provider: import('http').Server;
  let backend: import('http').Server;
  let base: string;
  let tmpDir: string;
  const openSockets = new Set<import('net').Socket>();

  const rawRequests = () => sent.map((payload) => payload.llm_request_log.raw_request);
  async function waitForRecords(count: number): Promise<void> {
    for (let i = 0; i < 150 && sent.length < count; i++) { await pause(20); }
    await pause(100);
  }
  async function waitForBudgetEmpty(): Promise<void> {
    for (let i = 0; i < 100 && globalCaptureBudget.usedBytes > 0; i++) { await pause(20); }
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
      const hold = (req.url ?? '').startsWith('/hold');
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      req.resume();
      void (async () => {
        for (const frame of FRAMES) {
          if (res.destroyed) { return; }
          res.write(frame);
          await pause();
        }
        if (!hold) { res.end(); }
      })();
    });
    for (const server of [provider, backend]) {
      server.on('connection', (socket) => { openSockets.add(socket); socket.on('close', () => openSockets.delete(socket)); });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    }
    const providerPort = (provider.address() as AddressInfo).port;
    base = `http://127.0.0.1:${providerPort}`;

    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coolhand-capture-budget-'));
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
    if (mode === 'instance') {
      new Coolhand(config);
    } else {
      await initializeGlobalMonitoring(config);
    }
  });

  beforeEach(() => { sent.length = 0; });

  afterEach(async () => {
    // Whatever the test did to the host call, the capture must have returned every byte it reserved.
    await waitForBudgetEmpty();
    const leaked = globalCaptureBudget.usedBytes;
    globalCaptureBudget.setLimit(originalLimit);
    expect(leaked).toBe(0);
  });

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

  function httpGet(url: string, onResponse: (res: import('http').IncomingMessage, req: import('http').ClientRequest) => void) {
    const req = nodeHttp.get(url, (res: import('http').IncomingMessage) => onResponse(res, req));
    req.on('error', () => undefined);
    return req;
  }
  const readAll = (url: string) => new Promise<string>((resolve, reject) => {
    httpGet(url, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
      res.on('error', reject);
    });
  });

  it('http: with an exhausted budget the host still gets the whole body and the record carries the truncated capture', async () => {
    globalCaptureBudget.setLimit(30);

    expect(await readAll(`${base}/finish`)).toBe(FULL);
    await waitForRecords(1);

    expect(rawRequests()).toHaveLength(1);
    const body = String(rawRequests()[0].response_body);
    expect(body.length).toBeLessThan(FULL.length);
    expect(body.length).toBeGreaterThan(0);
    expect(FULL.startsWith(body)).toBe(true);
  });

  it('http: a budget that is already full captures nothing but never disturbs the host', async () => {
    globalCaptureBudget.setLimit(0);

    expect(await readAll(`${base}/finish`)).toBe(FULL);
    await waitForRecords(1);

    expect(rawRequests()).toHaveLength(1);
    expect(rawRequests()[0].response_body ?? null).toBeNull();
  });

  it('http: releases on normal completion', async () => {
    expect(await readAll(`${base}/finish`)).toBe(FULL);
    await waitForRecords(1);
    expect(rawRequests()[0].response_body).toBe(FULL);
    expect(globalCaptureBudget.usedBytes).toBe(0);
  });

  it('http: releases when the host destroys the response early', async () => {
    httpGet(`${base}/hold`, (res) => { res.once('data', () => res.destroy()); });
    await waitForRecords(1);
    expect(rawRequests()[0].stream_incomplete).toBe(true);
    expect(globalCaptureBudget.usedBytes).toBe(0);
  });

  it('http: releases when the host aborts the request mid-stream', async () => {
    httpGet(`${base}/hold`, (res, req) => { res.once('data', () => req.destroy()); });
    await waitForRecords(1);
    expect(rawRequests()[0].stream_incomplete).toBe(true);
    expect(globalCaptureBudget.usedBytes).toBe(0);
  });

  it('http: releases the request body of a call that fails before any response', async () => {
    const req = nodeHttp.request({ host: '127.0.0.1', port: (provider.address() as AddressInfo).port, method: 'POST', path: '/hold' });
    req.on('error', () => undefined);
    req.write(JSON.stringify({ prompt: 'x'.repeat(200) }));
    // Destroyed before the response arrives: the request body must not keep its reservation.
    req.destroy();
    await pause(100);
    expect(globalCaptureBudget.usedBytes).toBe(0);
  });

  it('http: a request body that fits is still captured, and returned', async () => {
    const payload = JSON.stringify({ prompt: 'hello' });
    await new Promise<void>((resolve) => {
      const req = nodeHttp.request({ host: '127.0.0.1', port: (provider.address() as AddressInfo).port, method: 'POST', path: '/finish', headers: { 'content-type': 'application/json' } }, (res: import('http').IncomingMessage) => {
        res.on('end', () => resolve());
        res.resume();
      });
      req.end(payload);
    });
    await waitForRecords(1);
    expect(rawRequests()[0].request_body).toEqual({ prompt: 'hello' });
    expect(globalCaptureBudget.usedBytes).toBe(0);
  });

  it('http: truncates a request body the budget cannot hold, and still sends all of it', async () => {
    globalCaptureBudget.setLimit(10);
    const payload = JSON.stringify({ prompt: 'x'.repeat(200) });
    let received = 0;
    provider.once('request', (req) => { req.on('data', (c: Buffer) => { received += c.length; }); });
    await new Promise<void>((resolve) => {
      const req = nodeHttp.request({ host: '127.0.0.1', port: (provider.address() as AddressInfo).port, method: 'POST', path: '/finish' }, (res: import('http').IncomingMessage) => {
        res.on('end', () => resolve());
        res.resume();
      });
      req.end(payload);
    });
    await waitForRecords(1);
    expect(received).toBe(Buffer.byteLength(payload));
    expect(String(rawRequests()[0].request_body ?? '').length).toBeLessThanOrEqual(10);
  });

  it('http: many concurrent responses never reserve past the limit, and every host gets its full body', async () => {
    globalCaptureBudget.setLimit(100);
    let peak = 0;
    const reserve = globalCaptureBudget.reserve.bind(globalCaptureBudget);
    const spy = jest.spyOn(globalCaptureBudget, 'reserve').mockImplementation((n: number) => {
      const granted = reserve(n);
      peak = Math.max(peak, globalCaptureBudget.usedBytes);
      return granted;
    });
    try {
      const bodies = await Promise.all(Array.from({ length: 20 }, (_, i) => readAll(`${base}/finish?n=${i}`)));
      expect(bodies.every((b) => b === FULL)).toBe(true);
      await waitForRecords(20);
    } finally {
      spy.mockRestore();
    }

    expect(peak).toBeGreaterThan(0);
    expect(peak).toBeLessThanOrEqual(100);
    expect(rawRequests()).toHaveLength(20);
    const truncated = rawRequests().filter((r) => String(r.response_body ?? '').length < FULL.length);
    expect(truncated.length).toBeGreaterThan(0);
  });

  it('fetch: with an exhausted budget the host still gets the whole body and the record is truncated', async () => {
    globalCaptureBudget.setLimit(30);

    expect(await (await fetch(`${base}/finish`)).text()).toBe(FULL);
    await waitForRecords(1);

    const body = String(rawRequests()[0].response_body);
    expect(body.length).toBeGreaterThan(0);
    expect(body.length).toBeLessThan(FULL.length);
    expect(FULL.startsWith(body)).toBe(true);
  });

  it('fetch: releases when the host cancels, and when it aborts', async () => {
    const response = await fetch(`${base}/hold`);
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    await reader.read();
    await reader.cancel();
    await waitForRecords(1);
    expect(globalCaptureBudget.usedBytes).toBe(0);

    sent.length = 0;
    const controller = new AbortController();
    const aborted = await fetch(`${base}/hold?abort`, { signal: controller.signal });
    const abortReader = (aborted.body as ReadableStream<Uint8Array>).getReader();
    await abortReader.read();
    const pending = abortReader.read().catch((err: Error) => err);
    controller.abort();
    await pending;
    await waitForRecords(1);
    expect(globalCaptureBudget.usedBytes).toBe(0);
  });

  it('fetch: a failing request releases the request body capture', async () => {
    const closed = nodeHttp.createServer();
    await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
    const port = (closed.address() as AddressInfo).port;
    await new Promise((resolve) => closed.close(resolve));
    await expect(fetch(`http://127.0.0.1:${port}/x`, { method: 'POST', body: JSON.stringify({ a: 'b'.repeat(100) }) })).rejects.toThrow();
    expect(globalCaptureBudget.usedBytes).toBe(0);
  });
});
