import { ClientFileService } from '../src/services/ClientFileService';
import { WorkloadService } from '../src/services/WorkloadService';
import { HttpError } from '../src/services/BaseService';

// Real `Response` objects (with streaming bodies), unlike the plain-object doubles most service
// tests use, so the capped reader's stream path is what runs.
const originalFetch = (global as any).fetch;
const MB = 1024 * 1024;
const CAP = 50 * MB;

// A body that yields `chunks` chunks of 1MB, counting how many were pulled so a test can tell the
// read stopped early instead of draining the whole thing.
function streamOfMegabytes(chunks: number): { body: ReadableStream<Uint8Array>; pulled: () => number; cancelled: () => boolean } {
  let pulled = 0;
  let cancelled = false;
  const chunk = new Uint8Array(MB).fill(0x61);
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (pulled >= chunks) { controller.close(); return; }
      pulled += 1;
      controller.enqueue(chunk);
    },
    cancel() { cancelled = true; }
  });
  return { body, pulled: () => pulled, cancelled: () => cancelled };
}

function workloads(): WorkloadService {
  return new WorkloadService({ apiKey: 'test-key', silent: true });
}

function files(): ClientFileService {
  return new ClientFileService({ apiKey: 'test-key', silent: true });
}

afterEach(() => { (global as any).fetch = originalFetch; });

describe('Coolhand read-path response bodies are capped', () => {
  it('reads a normal JSON body through the streaming path, including a UTF-8 BOM', async () => {
    const json = JSON.stringify({ id: 'j35494sql6yd', name: 'Ünïcode ✓' });
    (global as any).fetch = jest.fn().mockResolvedValue(new Response('﻿' + json, { status: 200 }));

    await expect(workloads().getWorkload('j35494sql6yd')).resolves.toMatchObject({ name: 'Ünïcode ✓' });
  });

  it('stops reading and cancels the download once a JSON body passes the cap', async () => {
    const stream = streamOfMegabytes(200);
    (global as any).fetch = jest.fn().mockResolvedValue(new Response(stream.body, { status: 200 }));

    await expect(workloads().getWorkload('j35494sql6yd')).rejects.toThrow(/larger than/);
    expect(stream.pulled()).toBeLessThan(60);
    expect(stream.cancelled()).toBe(true);
  });

  it('refuses a body whose Content-Length is already over the cap without reading it', async () => {
    const stream = streamOfMegabytes(1);
    (global as any).fetch = jest.fn().mockResolvedValue(
      new Response(stream.body, { status: 200, headers: { 'Content-Length': String(CAP + 1) } })
    );

    await expect(workloads().getWorkload('j35494sql6yd')).rejects.toThrow(/larger than/);
    // A ReadableStream prefetches one chunk on construction; nothing past that is read, and it is cancelled.
    expect(stream.pulled()).toBeLessThanOrEqual(1);
    expect(stream.cancelled()).toBe(true);
  });

  it('caps a file download, and still returns one just under the cap', async () => {
    const tooBig = streamOfMegabytes(200);
    (global as any).fetch = jest.fn().mockResolvedValue(new Response(tooBig.body, { status: 200 }));
    await expect(files().downloadClientFile('cf_1')).rejects.toThrow(/larger than/);
    expect(tooBig.pulled()).toBeLessThan(60);

    (global as any).fetch = jest.fn().mockResolvedValue(
      new Response(new Uint8Array(20 * MB), { status: 200, headers: { 'Content-Type': 'application/pdf' } })
    );
    const file = await files().downloadClientFile('cf_1');
    expect(file.content).toHaveLength(20 * MB);
    expect(file.contentType).toBe('application/pdf');
  });

  it('keeps the HTTP status when an error response has an oversized body', async () => {
    const stream = streamOfMegabytes(200);
    (global as any).fetch = jest.fn().mockResolvedValue(new Response(stream.body, { status: 502 }));

    const error = await workloads().getWorkload('j35494sql6yd').catch((e) => e);
    expect(error).toBeInstanceOf(HttpError);
    expect((error as HttpError).status).toBe(502);
    expect(stream.pulled()).toBeLessThan(60);
  });
});
