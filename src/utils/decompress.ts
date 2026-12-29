import { decodeCapturedText } from './capped-buffer.js';

// zlib is loaded lazily so this module is safe to import in Edge/fetch-only
// runtimes where Node core modules are unavailable at load time.
let _zlib: typeof import('zlib') | null | undefined;

async function loadZlib(): Promise<typeof import('zlib') | null> {
  if (_zlib !== undefined) { return _zlib; }
  try {
    _zlib = await import('zlib');
  } catch {
    _zlib = null;
  }
  return _zlib;
}

/**
 * Upper bound on decompressed/buffered response bodies, shared by zlib's
 * `maxOutputLength` here and by the raw response-chunk buffering in
 * global-monitor.ts / RequestMonitoringService.ts. Caps decompression-bomb
 * amplification and unbounded in-memory buffering to a single sane number.
 */
export const MAX_DECOMPRESSED_BYTES = 50 * 1024 * 1024; // 50 MB

// A throw here would otherwise escape the zlib callback as an uncaughtException
// (it runs after the wrapping Promise executor has already returned, so the
// Promise machinery can't catch it) — guard it and degrade gracefully instead.
function resolveDecompressed(
  result: Buffer,
  resolve: (value: string) => void,
  onWarn?: (msg: string) => void,
  truncated = false
): void {
  try {
    // A truncated compressed stream inflates to a prefix of the body, which can end mid-character too.
    resolve(decodeCapturedText(result, truncated));
  } catch (err: any) {
    onWarn?.(`⚠️ Decompressed output too large to convert to a string: ${err?.message}`);
    resolve('');
  }
}

/**
 * Decompresses a response buffer according to its Content-Encoding.
 * Handles gzip, x-gzip, deflate (RFC 1950 with raw RFC 1951 fallback), and br.
 * Unknown or absent encodings are returned as-is (UTF-8 string).
 * Falls back to the raw UTF-8 string when zlib is unavailable (Edge runtime).
 *
 * @param onWarn  Optional callback for decompression failure warnings.
 * @param partial  The buffer is a prefix of the body (an abandoned stream): decode as much as the
 *   bytes allow instead of failing on the missing end and logging the compressed bytes as text.
 * @param truncated  The byte cap cut off the raw buffer, so decoded text (raw, or inflated from the truncated
 *   stream) drops a trailing incomplete UTF-8 character.
 */
export async function decompressBuffer(
  buffer: Buffer,
  encoding: string | undefined,
  onWarn?: (msg: string) => void,
  partial = false,
  truncated = false
): Promise<string> {
  if (!encoding) { return decodeCapturedText(buffer, truncated); }

  const zlib = await loadZlib();
  if (!zlib) { return decodeCapturedText(buffer, truncated); }

  const enc = encoding.trim().toLowerCase();
  const zlibOptions = {
    maxOutputLength: MAX_DECOMPRESSED_BYTES,
    ...(partial && { finishFlush: zlib.constants.Z_SYNC_FLUSH })
  };
  const brotliOptions = {
    maxOutputLength: MAX_DECOMPRESSED_BYTES,
    ...(partial && { finishFlush: zlib.constants.BROTLI_OPERATION_FLUSH })
  };

  if (enc === 'gzip' || enc === 'x-gzip') {
    return new Promise((resolve) => {
      zlib.gunzip(buffer, zlibOptions, (err, result) => {
        if (err) {
          onWarn?.(`⚠️ Decompression failed for encoding '${enc}': ${err.message}`);
          resolve(decodeCapturedText(buffer, truncated));
        } else {
          resolveDecompressed(result, resolve, onWarn, truncated);
        }
      });
    });
  }

  if (enc === 'deflate') {
    // RFC 1950 (zlib-wrapped) first; fall back to RFC 1951 (raw deflate)
    // as some servers (older IIS, some load balancers) send raw deflate despite
    // the content-encoding header implying the zlib wrapper.
    return new Promise((resolve) => {
      zlib.inflate(buffer, zlibOptions, (err, result) => {
        if (!err) {
            resolveDecompressed(result, resolve, onWarn, truncated);
            return;
          }
        zlib.inflateRaw(buffer, zlibOptions, (rawErr, rawResult) => {
          if (rawErr) {
            onWarn?.(`⚠️ Decompression failed for encoding 'deflate': ${rawErr.message}`);
            resolve(decodeCapturedText(buffer, truncated));
          } else {
            resolveDecompressed(rawResult, resolve, onWarn, truncated);
          }
        });
      });
    });
  }

  if (enc === 'br') {
    return new Promise((resolve) => {
      zlib.brotliDecompress(buffer, brotliOptions, (err, result) => {
        if (err) {
          onWarn?.(`⚠️ Decompression failed for encoding '${enc}': ${err.message}`);
          resolve(decodeCapturedText(buffer, truncated));
        } else {
          resolveDecompressed(result, resolve, onWarn, truncated);
        }
      });
    });
  }

  return decodeCapturedText(buffer, truncated);
}
