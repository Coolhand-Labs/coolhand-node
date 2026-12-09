/**
 * Starts a monotonic wall-clock timer. The returned function gives the milliseconds elapsed since
 * the call (rounded to 0.01 ms), unaffected by system clock changes. Sent as `raw_request.duration_ms`.
 */
export function startTimer(): () => number {
  const startedAt = performance.now();
  return () => Math.round((performance.now() - startedAt) * 100) / 100;
}
