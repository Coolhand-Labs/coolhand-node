import type { ClientRequest, IncomingMessage } from 'http';
import type { PassThrough } from 'stream';
import { MAX_DECOMPRESSED_BYTES } from './decompress.js';

/**
 * `IncomingMessage` fields forwarded to the tee (`req` and `aborted` are delegated separately in
 * {@link delegateIncomingMessageFields}, as they aren't plain reads of the same name). Each is
 * delegated to the real response through a getter rather than copied once, because several change
 * over time (`complete` is `false` until the body has fully arrived, `trailers`/`rawTrailers` are
 * only populated at the end, and `req`/`socket` can be (re)assigned after construction) and a
 * snapshot taken at construction would go stale.
 * `req` and `connection` are included because host libraries commonly read `res.req` (the
 * `ClientRequest` that produced the response) and `res.connection` / `res.socket`.
 */
const DELEGATED_FIELDS = [
  'statusCode', 'statusMessage', 'headers', 'headersDistinct', 'rawHeaders',
  'httpVersion', 'httpVersionMajor', 'httpVersionMinor',
  'method', 'url', 'socket', 'connection',
  'trailers', 'trailersDistinct', 'rawTrailers', 'complete',
] as const satisfies readonly (keyof IncomingMessage)[];

/** Duck-typed stand-in for `IncomingMessage` returned by {@link createResponseTee}. */
export type ResponseTee = PassThrough & Pick<IncomingMessage, (typeof DELEGATED_FIELDS)[number] | 'aborted'> & {
  /** The `ClientRequest` that produced this response (set by Node on client responses). */
  req?: ClientRequest;
  setTimeout?: (msecs: number, callback?: () => void) => ResponseTee;
};

/**
 * Defines `name` on `target` as a live accessor reading `source()`. A host that assigns to the
 * property gets an ordinary own data property from then on (matching how it could overwrite the
 * field on a real `IncomingMessage`) rather than a silently ignored or throwing write.
 */
function defineDelegated(target: object, name: string, source: () => unknown): void {
  // Reflect.defineProperty rather than Object.defineProperty: the latter is a commonly stubbed
  // global in host test suites (a stub that copies `descriptor.value` would silently turn these
  // accessors into `undefined`), whereas Reflect's is not.
  Reflect.defineProperty(target, name, {
    configurable: true,
    enumerable: true,
    get: source,
    set(value: unknown) {
      Reflect.defineProperty(target, name, { configurable: true, enumerable: true, writable: true, value });
    },
  });
}

function delegateIncomingMessageFields(res: IncomingMessage, target: ResponseTee, isAborted: () => boolean): void {
  for (const field of DELEGATED_FIELDS) {
    defineDelegated(target, field, () => res[field]);
  }
  // `req` is assigned by Node's ClientRequest when it hands over the response; it isn't declared
  // on the IncomingMessage typings, hence the Reflect read.
  defineDelegated(target, 'req', () => Reflect.get(res, 'req'));
  // `aborted` also reflects the 'aborted' event we forward, so it stays accurate even when the
  // real response's own flag lags the event.
  defineDelegated(target, 'aborted', () => isAborted() || Boolean(res.aborted));
  // PassThrough has no setTimeout of its own (that's an IncomingMessage-specific method) —
  // shim it so host code calling `res.setTimeout(...)` still works. Wrapped rather than bound:
  // IncomingMessage#setTimeout returns `this` for chaining, and binding to `res` would leak the
  // real response back out of a chained call (`res.setTimeout(n).on('data', ...)`), bypassing
  // the tee entirely and reopening the race this module exists to close.
  if (typeof res.setTimeout === 'function') {
    target.setTimeout = (msecs: number, callback?: () => void) => {
      res.setTimeout(msecs, callback);
      return target;
    };
  }
}

function hostIsReading(hostStream: ResponseTee): boolean {
  return hostStream.readableFlowing !== null || hostStream.listenerCount('readable') > 0;
}

/**
 * Tees an intercepted http/https response into an independent stream for the host callback.
 *
 * A raw Node Readable can only have one "true" consumer — whoever attaches a 'data' listener
 * first switches it into flowing mode and wins the race. Handing the host the raw `res` (while
 * the interceptor also attaches its own capture listeners) would silently starve a host callback
 * that consumes the response asynchronously (e.g. after an `await`) or via a deferred `.pipe()`.
 * The returned stream is untouched until the host reads it, so it buffers correctly regardless
 * of when that happens — the race is eliminated by construction.
 *
 * The interceptor's own capture listeners (`res.on('data'/'end', ...)`) are attached separately
 * by the caller and are unaffected by this — both sets of listeners receive every chunk.
 *
 * Callers should only invoke this when there is actually a host callback to hand the result to
 * (see `hostIsReading` below for why an unread tee must never apply backpressure) — constructing
 * one that nobody will ever read is wasted work at best.
 *
 * `instanceof http.IncomingMessage` is `false` for the returned tee — it's a real `PassThrough`
 * with IncomingMessage-shaped fields (including `req`, `socket`, `connection`) delegated live to
 * the real response, not a real instance of it.
 *
 * The host-facing tee is capped at `maxBytes` independently of the interceptor's own capture
 * (which has its own, separate `CappedBuffer` cap) — a host that doesn't drain the tee promptly
 * must not be able to grow it unbounded, mirroring the #112 fix on the interceptor's own side.
 * Exceeding the cap destroys `hostStream` only; `res` and the interceptor's own listeners on it
 * are unaffected and continue to completion.
 */
export function createResponseTee(
  res: IncomingMessage,
  PassThroughCtor: new () => PassThrough,
  maxBytes: number = MAX_DECOMPRESSED_BYTES,
  onCapExceeded?: () => void
): ResponseTee {
  const hostStream = new PassThroughCtor() as ResponseTee;
  let capTripped = false;

  // Prevents an uncaught 'error' throw if `res` errors before the host has attached its own
  // 'error' listener (e.g. during an awaited gap) — degrades to a silent stall instead of
  // crashing the process. A host that *has* attached its own listener by the time the error is
  // forwarded (below) still receives it — multiple listeners on the same event both fire. The
  // byte-cap destroy below is one more source of this same 'error' — a host without its own
  // listener silently never sees 'end' once the cap trips, same as any other tee-ending error.
  hostStream.on('error', () => { /* see comment above */ });

  let aborted = false;
  delegateIncomingMessageFields(res, hostStream, () => aborted);

  res.on('data', (chunk: any) => {
    // The host may have destroyed its stream (e.g. to abandon a download early) since the last
    // chunk — writing to an already-destroyed Writable throws/emits a spurious error instead of
    // silently no-op'ing.
    if (hostStream.destroyed) { return; }

    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);

    // Bounds the tee's *currently buffered* bytes regardless of read state — a host that never
    // reads (or reads too slowly to keep up) can't grow it past `maxBytes`, whether that's during
    // an async gap before the first listener attaches or an indefinitely-slow drain afterward.
    // Deliberately not cumulative: a host that drains promptly may legitimately stream a body far
    // larger than `maxBytes` (a batch/file download, long audio) without the tee ever holding more
    // than a few chunks. A PassThrough buffers on both its writable and readable sides.
    if (hostStream.writableLength + hostStream.readableLength + buf.length > maxBytes) {
      capTripped = true;
      onCapExceeded?.();
      hostStream.destroy(new Error(`Host response stream exceeded ${maxBytes} bytes; destroying to bound memory growth`));
      return;
    }

    // Respect backpressure — but only once the host has demonstrably started reading. `res` is
    // the interceptor's own single source of truth (its own capture listener is on this same
    // `res`, not on the tee), so pausing it when nobody is draining the tee would silently stall
    // the interceptor's own logging too — a callback that never touches the response body (or
    // isn't provided at all) must not be able to deadlock the request.
    if (hostStream.write(buf)) { return; }

    if (hostIsReading(hostStream)) {
      res.pause();
      hostStream.once('drain', () => res.resume());
    }
    // else: nobody has attached a 'data'/'readable' listener yet (e.g. still inside an `await`
    // before the host reads) — intentionally not pausing `res` here, for the reason above. The
    // byte cap above already bounds worst-case growth during this window independently of `res`.
  });

  res.on('end', () => {
    hostStream.end();
  });

  res.on('error', (err: Error) => {
    hostStream.destroy(err);
  });

  // 'aborted'/'timeout' fire on `res` itself, not through 'data'/'end'/'error' — without
  // forwarding them, a host relying on either (e.g. `res.on('aborted', cleanup)` to detect a
  // truncated response) would silently stop working once handed the tee instead of the real `res`.
  res.on('aborted', () => {
    aborted = true;
    hostStream.emit('aborted');
  });

  res.on('timeout', () => {
    hostStream.emit('timeout');
  });

  // If the host abandons/destroys its stream before the response finished arriving, don't leave
  // the real response (and its socket) dangling — this restores the abort behavior hosts get by
  // calling `.destroy()` on a real `res`, which the tee would otherwise silently swallow.
  // `hostStream` also auto-destroys (emitting 'close') after a *normal* `.end()`, so this fires
  // on every response, not just aborted ones — that's fine: `IncomingMessage.prototype._destroy`
  // only actually tears down the socket when the response didn't finish normally (`aborted`),
  // so calling `.destroy()` here on an already-fully-consumed `res` is a safe no-op.
  // Excludes the cap-driven destroy above: that one fires on a still-in-flight `res` (more data
  // yet to arrive), so propagating it here would abort `res` mid-response — cutting off the
  // interceptor's own capture (`res.on('data'/'end', ...)`, attached separately by the caller)
  // before it ever sees 'end', silently dropping the log entry. Only a host-initiated destroy
  // (or one following the response's own normal/aborted completion) should reach `res`.
  hostStream.on('close', () => {
    // A cap-triggered destroy only abandons the host's copy — `res` and the interceptor's own
    // (independently capped) capture listeners on it must keep running to completion.
    if (capTripped) {
      return;
    }
    if (!res.destroyed) {
      res.destroy();
    }
  });

  return hostStream;
}
