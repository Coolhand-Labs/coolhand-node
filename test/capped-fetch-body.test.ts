import { readCappedResponseText, readCappedRequestText, teeResponseForCapture, CAPTURE_IDLE_TIMEOUT_MS } from '../src/utils/capped-fetch-body';

describe('readCappedResponseText', () => {
  it('cuts captured text between characters while leaving the host stream intact', async () => {
    const body = 'é界!';
    expect(await readCappedResponseText(new Response(body), 4)).toBe('é');
    const { response, captured } = teeResponseForCapture(new Response(body), 4);
    expect(await response.text()).toBe(body);
    expect(await captured).toBe('é');
  });

  it('reads a streamed body up to the cap and reports truncation', async () => {
    const onTruncate = jest.fn();
    const text = await readCappedResponseText(new Response('a'.repeat(100)), 10, onTruncate);

    expect(text).toBe('a'.repeat(10));
    expect(onTruncate).toHaveBeenCalledTimes(1);
  });

  it('skips reading a polyfilled body whose Content-Length exceeds the cap (#254)', async () => {
    const onTruncate = jest.fn();
    const text = jest.fn(() => Promise.resolve('c'.repeat(100)));
    const responseLike = { body: {}, headers: new Headers({ 'content-length': '100' }), text } as unknown as Response;

    expect(await readCappedResponseText(responseLike, 10, onTruncate)).toBe('');
    expect(text).not.toHaveBeenCalled();
    expect(onTruncate).toHaveBeenCalledTimes(1);
  });

  it('does not flag truncation for a bodyless response (HEAD/204) that carries a large Content-Length (#254)', async () => {
    const onTruncate = jest.fn();
    const responseLike = { body: null, headers: new Headers({ 'content-length': '100' }), text: () => Promise.resolve('') } as unknown as Response;

    expect(await readCappedResponseText(responseLike, 10, onTruncate)).toBe('');
    expect(onTruncate).not.toHaveBeenCalled();
  });

  it('still reads a polyfilled body whose Content-Length is within the cap (#254)', async () => {
    const text = jest.fn(() => Promise.resolve('short'));
    const responseLike = { body: {}, headers: new Headers({ 'content-length': '5' }), text } as unknown as Response;

    expect(await readCappedResponseText(responseLike, 10)).toBe('short');
    expect(text).toHaveBeenCalledTimes(1);
  });

  it('truncates the .text() fallback when the body is not a readable stream (polyfilled fetch)', async () => {
    const onTruncate = jest.fn();
    const responseLike = { body: null, text: () => Promise.resolve('b'.repeat(100)) } as unknown as Response;

    const text = await readCappedResponseText(responseLike, 10, onTruncate);

    expect(text).toBe('b'.repeat(10));
    expect(onTruncate).toHaveBeenCalledTimes(1);
  });

  it('leaves a body under the cap untouched in the fallback path', async () => {
    const onTruncate = jest.fn();
    const responseLike = { body: null, text: () => Promise.resolve('short') } as unknown as Response;

    expect(await readCappedResponseText(responseLike, 10, onTruncate)).toBe('short');
    expect(onTruncate).not.toHaveBeenCalled();
  });
});


// A source we can observe: counts pulls and records cancellation. `total` chunks of `chunkSize`
// bytes, or endless when `total` is Infinity (an SSE-style stream).
function makeSource(total: number, chunkSize = 1024) {
  const stats = { pulls: 0, cancelled: false, cancelReason: undefined as unknown };
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (stats.pulls >= total) {
          controller.close();
          return;
        }
        stats.pulls++;
        controller.enqueue(new Uint8Array(chunkSize).fill(97));
      },
      cancel(reason) {
        stats.cancelled = true;
        stats.cancelReason = reason;
      }
    },
    { highWaterMark: 0 }
  );
  return { stream, stats };
}

const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

describe('readCappedRequestText on a cloned stream Request (#277)', () => {
  const streamRequest = (stream: ReadableStream<Uint8Array>) =>
    new Request('https://api.example.com/upload', { method: 'POST', body: stream, duplex: 'half' } as RequestInit);

  it('bounds what the host branch queues when the host is not reading', async () => {
    const { stream, stats } = makeSource(200, 100);
    const request = streamRequest(stream);

    const onTruncate = jest.fn();
    const text = await readCappedRequestText(request.clone(), 1000, onTruncate);
    await tick();

    expect(text).toHaveLength(1000);
    expect(onTruncate).toHaveBeenCalledTimes(1);
    // Cap (10 chunks) plus the overflowing chunk and tee read-ahead slack — not all 200.
    expect(stats.pulls).toBeLessThan(20);
  });

  it('finishes on an endless stream instead of draining it forever', async () => {
    const { stream, stats } = makeSource(Infinity, 100);
    const request = streamRequest(stream);

    const text = await readCappedRequestText(request.clone(), 1000);
    await tick();

    expect(text).toHaveLength(1000);
    expect(stats.pulls).toBeLessThan(20);
  });

  it('leaves the host body intact and pulled on demand after the capture stops', async () => {
    const { stream, stats } = makeSource(30, 100);
    const request = streamRequest(stream);

    await readCappedRequestText(request.clone(), 1000);
    await tick();
    const pullsAfterCapture = stats.pulls;

    expect((await request.arrayBuffer()).byteLength).toBe(3000);
    expect(stats.pulls).toBe(30);
    expect(pullsAfterCapture).toBeLessThan(30);
  });

  // Node 18's Request.clone() never forwards a cancel from either branch to the underlying source
  // (verified without any Coolhand code involved: cancelling both the clone and the original Request
  // leaves the source uncancelled and the cancel() promise pending), so the host-cancel assertion
  // can only hold on Node 20+. The capture branch itself is still cancelled on 18 (see the bounded
  // pull-count tests above).
  const itPropagatesCancel = Number(process.versions.node.split('.')[0]) >= 20 ? it : it.skip;
  itPropagatesCancel('cancels the source when the host cancels after the capture branch stopped', async () => {
    const { stream, stats } = makeSource(Infinity, 100);
    const request = streamRequest(stream);

    await readCappedRequestText(request.clone(), 1000);
    await request.body?.cancel('host abort');
    await tick();

    expect(stats.cancelled).toBe(true);
    expect(stats.cancelReason).toContain('host abort'); // a tee reports both branches' reasons
  });

  it('does not flag truncation for a body of exactly the cap', async () => {
    const { stream } = makeSource(10, 100);
    const onTruncate = jest.fn();

    const text = await readCappedRequestText(streamRequest(stream).clone(), 1000, onTruncate);

    expect(text).toHaveLength(1000);
    expect(onTruncate).not.toHaveBeenCalled();
  });

  it('does not flag truncation when an empty chunk follows a body of exactly the cap', async () => {
    let step = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (step === 0) { controller.enqueue(new Uint8Array(1000).fill(97)); }
        else if (step === 1) { controller.enqueue(new Uint8Array(0)); }
        else { controller.close(); }
        step++;
      }
    }, { highWaterMark: 0 });
    const onTruncate = jest.fn();

    const text = await readCappedRequestText(streamRequest(stream).clone(), 1000, onTruncate);

    expect(text).toHaveLength(1000);
    expect(onTruncate).not.toHaveBeenCalled();
  });
});

describe('teeResponseForCapture', () => {
  it('passes the body through to the host and resolves the capture with the same text', async () => {
    const response = new Response('{"hello":"world"}', { status: 201, statusText: 'Created', headers: { 'x-a': 'b' } });

    const { response: host, captured } = teeResponseForCapture(response);

    expect(host.status).toBe(201);
    expect(host.statusText).toBe('Created');
    expect(host.headers.get('x-a')).toBe('b');
    expect(await host.json()).toEqual({ hello: 'world' });
    expect(await captured).toBe('{"hello":"world"}');
  });

  it('mirrors url, redirected and type from the original response', () => {
    const response = new Response('x');
    Object.defineProperty(response, 'url', { value: 'https://api.example.com/v1' });
    Object.defineProperty(response, 'redirected', { value: true });

    const { response: host } = teeResponseForCapture(response);

    expect(host).toBeInstanceOf(Response);
    expect(host.url).toBe('https://api.example.com/v1');
    expect(host.redirected).toBe(true);
    expect(host.type).toBe(response.type);
  });

  it('caps what is captured without truncating what the host receives', async () => {
    const onTruncate = jest.fn();
    const { stream } = makeSource(10, 100);

    const { response: host, captured } = teeResponseForCapture(new Response(stream), 250, onTruncate);
    const hostBytes = (await host.arrayBuffer()).byteLength;

    expect(hostBytes).toBe(1000);
    expect(await captured).toHaveLength(250);
    expect(onTruncate).toHaveBeenCalledTimes(1);
  });

  it('does not pull from the source until the host reads (bounded retention for a slow host)', async () => {
    const { stream, stats } = makeSource(Infinity);

    const { response: host } = teeResponseForCapture(new Response(stream));
    await tick();
    expect(stats.pulls).toBe(0);

    const reader = (host.body as ReadableStream<Uint8Array>).getReader();
    await reader.read();
    await tick();

    // One chunk read by the host; nothing queued ahead of it.
    expect(stats.pulls).toBe(1);
    await reader.cancel();
  });

  it('cancels the underlying source when the host cancels, and resolves the capture with the partial body', async () => {
    const { stream, stats } = makeSource(Infinity, 10);

    const { response: host, captured } = teeResponseForCapture(new Response(stream));
    const reader = (host.body as ReadableStream<Uint8Array>).getReader();
    await reader.read();
    await reader.read();

    await Promise.race([
      reader.cancel('host done'),
      tick(1000).then(() => { throw new Error('host cancel hung'); })
    ]);

    expect(stats.cancelled).toBe(true);
    expect(stats.cancelReason).toBe('host done');
    expect(await captured).toHaveLength(20);
  });

  it('resolves (does not reject) the capture when the host cancels while a read is pending', async () => {
    // SSE-style: one chunk, then the source idles until the host aborts.
    const stream = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode('hello')); }
    });

    const { response: host, captured } = teeResponseForCapture(new Response(stream));
    const reader = (host.body as ReadableStream<Uint8Array>).getReader();
    await reader.read();
    const pending = reader.read();
    await tick();
    await reader.cancel('abort');

    expect((await pending).done).toBe(true);
    expect(await captured).toBe('hello');
  });

  it('stops an endless stream once the host cancels via response.body.cancel()', async () => {
    const { stream, stats } = makeSource(Infinity);

    const { response: host, captured } = teeResponseForCapture(new Response(stream));
    const reader = (host.body as ReadableStream<Uint8Array>).getReader();
    for (let i = 0; i < 5; i++) { await reader.read(); }
    reader.releaseLock();
    await (host.body as ReadableStream<Uint8Array>).cancel();
    const pullsAtCancel = stats.pulls;
    await tick();

    expect(stats.cancelled).toBe(true);
    expect(stats.pulls).toBe(pullsAtCancel);
    expect(await captured).toHaveLength(5 * 1024);
  });

  it('errors the host stream and rejects the capture when the source errors', async () => {
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) { controller.error(new Error('socket reset')); }
    });

    const { response: host, captured } = teeResponseForCapture(new Response(stream));
    captured.catch(() => undefined);

    await expect(host.text()).rejects.toThrow('socket reset');
    await expect(captured).rejects.toThrow('socket reset');
  });

  it('falls back to clone() for responses without a readable stream body', async () => {
    const fake = {
      status: 200,
      body: null,
      clone: () => ({ body: null, text: () => Promise.resolve('cloned') })
    } as unknown as Response;

    const { response, captured } = teeResponseForCapture(fake);

    expect(response).toBe(fake);
    expect(await captured).toBe('cloned');
  });

  it('falls back to clone() when the body stream is already locked', async () => {
    const response = new Response('abc');
    (response.body as ReadableStream<Uint8Array>).getReader();
    const cloneSpy = jest.spyOn(response, 'clone').mockReturnValue({ body: null, text: () => Promise.resolve('locked') } as unknown as Response);

    const result = teeResponseForCapture(response);

    expect(cloneSpy).toHaveBeenCalled();
    expect(result.response).toBe(response);
    expect(await result.captured).toBe('locked');
  });

  describe('idle fallback', () => {
    afterEach(() => {
      jest.useRealTimers();
    });

    it('finalizes the capture when the host never reads the body (status-only check)', async () => {
      jest.useFakeTimers();
      const { stream, stats } = makeSource(Infinity);

      const { captured } = teeResponseForCapture(new Response(stream));
      let settled = false;
      captured.then(() => { settled = true; });

      await jest.advanceTimersByTimeAsync(CAPTURE_IDLE_TIMEOUT_MS - 1);
      expect(settled).toBe(false);
      await jest.advanceTimersByTimeAsync(1);

      expect(settled).toBe(true);
      expect(await captured).toBe('');
      expect(stats.pulls).toBe(0);
    });

    it('keeps the host stream usable after the idle finalize, without extending the capture', async () => {
      const { stream } = makeSource(3, 4);

      const { response: host, captured } = teeResponseForCapture(new Response(stream), undefined, undefined, 10);
      const reader = (host.body as ReadableStream<Uint8Array>).getReader();
      await reader.read();
      await tick(50);
      expect(await captured).toBe('aaaa');

      const rest: number[] = [];
      for (;;) {
        const { done, value } = await reader.read();
        if (done) { break; }
        rest.push(value.length);
      }
      expect(rest).toEqual([4, 4]);
      expect(await captured).toBe('aaaa');
    });

    it('does not fire while the host is waiting on a slow source read', async () => {
      const source = new ReadableStream<Uint8Array>({
        async pull(controller) {
          await tick(60);
          controller.enqueue(new Uint8Array(2).fill(97));
          controller.close();
        }
      });

      const { response: host, captured } = teeResponseForCapture(new Response(source), undefined, undefined, 20);

      expect(await host.text()).toBe('aa');
      expect(await captured).toBe('aa');
    });
  });
});

describe('teeResponseForCapture beforeExit finalization', () => {
  it('finalizes pending captures when the event loop drains', async () => {
    const { teeResponseForCapture: tee } = await import('../src/utils/capped-fetch-body');
    const { captured } = tee(new Response('partial body'), 1024, undefined, 60_000);
    process.emit('beforeExit', 0);
    await expect(captured).resolves.toBe('');
  });
});

describe('teeResponseForCapture outcome (stream_incomplete)', () => {
  const enc = new TextEncoder();
  // Pull-driven SSE-style source: one chunk per pull, then either close or (if `endless`) idle forever.
  const sseSource = (chunks: string[], { endless = false } = {}) => {
    const stats = { cancelled: false };
    let i = 0;
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (i < chunks.length) { controller.enqueue(enc.encode(chunks[i++])); }
          else if (!endless) { controller.close(); }
          else { return new Promise<void>(() => undefined); }
        },
        cancel() { stats.cancelled = true; }
      },
      { highWaterMark: 0 }
    );
    return { stream, stats };
  };

  it('is complete when the host reads the body to its end', async () => {
    const { stream } = sseSource(['data: {"a":1}\n\n', 'data: {"b":2}\n\n', 'data: [DONE]\n\n']);
    const capture = teeResponseForCapture(new Response(stream));

    await capture.response.text();

    expect(await capture.captured).toBe('data: {"a":1}\n\ndata: {"b":2}\n\ndata: [DONE]\n\n');
    expect(capture.takeOutcome().incomplete).toBe(false);
  });

  it('is incomplete, with the partial body, when the host breaks out of a for-await mid-stream', async () => {
    const { stream, stats } = sseSource(['data: 1\n\n', 'data: 2\n\n', 'data: 3\n\n']);
    const capture = teeResponseForCapture(new Response(stream));

    for await (const chunk of capture.response.body as unknown as AsyncIterable<Uint8Array>) {
      expect(chunk.length).toBeGreaterThan(0);
      break;
    }

    expect(await capture.captured).toBe('data: 1\n\n');
    expect(stats.cancelled).toBe(true);
    expect(capture.takeOutcome()).toEqual({ text: 'data: 1\n\n', incomplete: true });
  });

  it('is incomplete when the host stops at the terminator without pulling the final done', async () => {
    const { stream } = sseSource(['data: {"a":1}\n\n', 'data: [DONE]\n\n']);
    const capture = teeResponseForCapture(new Response(stream));
    const reader = (capture.response.body as ReadableStream<Uint8Array>).getReader();
    await reader.read();
    await reader.read();
    await reader.cancel();

    expect(await capture.captured).toBe('data: {"a":1}\n\ndata: [DONE]\n\n');
    expect(capture.takeOutcome().incomplete).toBe(true);
  });

  it('rejects the capture on a source abort but keeps the partial body and flags it incomplete', async () => {
    let i = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (i++ === 0) { controller.enqueue(enc.encode('data: 1\n\n')); }
        else { controller.error(new DOMException('This operation was aborted', 'AbortError')); }
      }
    }, { highWaterMark: 0 });
    const capture = teeResponseForCapture(new Response(stream));
    capture.captured.catch(() => undefined);

    await expect(capture.response.text()).rejects.toThrow('aborted');
    await expect(capture.captured).rejects.toThrow('aborted');

    expect(capture.takeOutcome()).toEqual({ text: 'data: 1\n\n', incomplete: true });
  });

  it('settles promptly when the source aborts between the host reads, without waiting for the idle timeout', async () => {
    let controllerRef: ReadableStreamDefaultController<Uint8Array> | undefined;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controllerRef = controller;
        controller.enqueue(enc.encode('data: 1\n\n'));
      }
    });
    const capture = teeResponseForCapture(new Response(stream));
    capture.captured.catch(() => undefined);
    const reader = (capture.response.body as ReadableStream<Uint8Array>).getReader();
    await reader.read();

    controllerRef?.error(new Error('socket hang up'));

    await expect(capture.captured).rejects.toThrow('socket hang up');
    expect(capture.takeOutcome()).toEqual({ text: 'data: 1\n\n', incomplete: true });
  });

  it('flags an idle finalize incomplete, and keeps it incomplete when the host later finishes reading', async () => {
    const { stream } = sseSource(['data: 1\n\n', 'data: 2\n\n']);
    const capture = teeResponseForCapture(new Response(stream), undefined, undefined, 10);
    const reader = (capture.response.body as ReadableStream<Uint8Array>).getReader();
    await reader.read();
    await tick(50);
    expect(await capture.captured).toBe('data: 1\n\n');

    while (!(await reader.read()).done) { /* drain */ }

    expect(capture.takeOutcome()).toEqual({ text: 'data: 1\n\n', incomplete: true });
  });

  it('flags a beforeExit finalize incomplete', async () => {
    const { stream } = sseSource(['data: 1\n\n'], { endless: true });
    const capture = teeResponseForCapture(new Response(stream), 1024, undefined, 60_000);

    process.emit('beforeExit', 0);

    await capture.captured;
    expect(capture.takeOutcome().incomplete).toBe(true);
  });

  it('does not treat hitting the size cap as incomplete when the body is read to its end', async () => {
    const onTruncate = jest.fn();
    const { stream } = sseSource(['aaaaaaaaaa', 'bbbbbbbbbb', 'cccccccccc']);
    const capture = teeResponseForCapture(new Response(stream), 15, onTruncate);

    await capture.response.text();

    expect(await capture.captured).toBe('aaaaaaaaaabbbbb');
    expect(onTruncate).toHaveBeenCalledTimes(1);
    expect(capture.takeOutcome().incomplete).toBe(false);
  });

  it('flags a capped body incomplete when the host also abandons it', async () => {
    const { stream } = sseSource(['aaaaaaaaaa', 'bbbbbbbbbb', 'cccccccccc']);
    const capture = teeResponseForCapture(new Response(stream), 15);
    const reader = (capture.response.body as ReadableStream<Uint8Array>).getReader();
    await reader.read();
    await reader.read();
    await reader.cancel();

    expect(capture.takeOutcome()).toEqual({ text: 'aaaaaaaaaabbbbb', incomplete: true });
  });

  it('hands the text over once', async () => {
    const { stream } = sseSource(['data: 1\n\n'], { endless: true });
    const capture = teeResponseForCapture(new Response(stream), 1024, undefined, 60_000);
    await (capture.response.body as ReadableStream<Uint8Array>).getReader().read();
    process.emit('beforeExit', 0);
    await capture.captured;

    expect(capture.takeOutcome()).toEqual({ text: 'data: 1\n\n', incomplete: true });
    expect(capture.takeOutcome()).toEqual({ text: null, incomplete: true });
  });

  it('reports a clone() fallback capture as complete with no partial text', async () => {
    const fake = { status: 200, body: null, clone: () => ({ body: null, text: () => Promise.resolve('cloned') }) } as unknown as Response;
    const capture = teeResponseForCapture(fake);

    await capture.captured;

    expect(capture.takeOutcome()).toEqual({ text: null, incomplete: false });
  });
});
