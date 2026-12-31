import type { CaptureBudget, CaptureLease } from './capture-budget.js';

/** Why a capture stopped growing: its own per-request cap, or the process-wide capture budget. */
export type TruncationReason = 'cap' | 'budget';

/**
 * Accumulates Buffer chunks up to a byte cap, silently dropping (or
 * partially truncating) anything beyond it instead of growing unbounded.
 * Shared by global-monitor.ts and RequestMonitoringService.ts to cap raw
 * response buffering independent of decompression (see issue #112).
 *
 * With a `budget`, every byte kept is also reserved from that process-wide pool, and the buffer is
 * truncated, like at its own cap, when the pool cannot cover the next chunk. Once truncated it
 * keeps nothing more (no gap in the middle of a body). Call `release()` when the contents have
 * been consumed to return the reservation; it is also returned if the buffer is garbage-collected.
 */
export class CappedBuffer {
  private chunks: Buffer[] = [];
  private bytes = 0;
  private truncated = false;
  private released = false;
  private readonly lease: CaptureLease | undefined;

  constructor(
    private readonly maxBytes: number,
    private readonly onTruncate?: (reason: TruncationReason) => void,
    budget?: CaptureBudget
  ) {
    this.lease = budget?.lease(this);
  }

  push(chunk: Buffer): void {
    // An empty chunk carries no data, so it can't overflow the cap (a stream may emit one after a
    // body that exactly fills it).
    if (chunk.length === 0 || this.released) { return; }
    if (this.truncated) { return; }
    const remaining = this.maxBytes - this.bytes;
    if (remaining <= 0) {
      this.markTruncated('cap');
      return;
    }
    const wanted = Math.min(chunk.length, remaining);
    const granted = this.lease ? this.lease.reserve(wanted) : wanted;
    if (granted > 0) {
      // A cut chunk is copied: a subarray would pin the whole chunk's memory while only `granted` bytes are counted.
      this.chunks.push(granted < chunk.length ? Buffer.from(chunk.subarray(0, granted)) : chunk);
      this.bytes += granted;
    }
    if (granted < wanted) {
      this.markTruncated('budget');
    } else if (wanted < chunk.length) {
      this.markTruncated('cap');
    }
  }

  /** True once a chunk has overflowed the cap or the capture budget (i.e. there was more data than fit). */
  get isTruncated(): boolean {
    return this.truncated;
  }

  concat(): Buffer {
    return Buffer.concat(this.chunks);
  }

  text(): string {
    return decodeCapturedText(this.concat(), this.truncated);
  }

  /**
   * Drops the contents and returns the budget reservation. Idempotent. Call once the captured
   * text has been taken: afterwards the buffer is empty and ignores further chunks.
   */
  release(): void {
    this.released = true;
    this.chunks = [];
    this.bytes = 0;
    this.lease?.release();
  }

  private markTruncated(reason: TruncationReason): void {
    if (this.truncated) { return; }
    this.truncated = true;
    this.onTruncate?.(reason);
  }
}

/** Debug-log line for a capture that was cut short, naming whichever limit cut it. */
export function truncationMessage(subject: string, callId: number, maxBytes: number, reason: TruncationReason = 'cap'): string {
  return reason === 'budget'
    ? `⚠️ ${subject} for call #${callId} dropped to stay within the process-wide capture budget; truncating capture`
    : `⚠️ ${subject} for call #${callId} exceeded ${maxBytes} bytes; truncating capture`;
}

export function decodeCapturedText(bytes: Buffer, truncated: boolean): string {
  if (!truncated) { return bytes.toString('utf-8'); }
  // Leave an incomplete final character pending. Keep any BOM, as Buffer.toString does.
  return new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes, { stream: true });
}
