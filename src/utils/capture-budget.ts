/**
 * Default ceiling, in bytes, on what all in-flight captures may hold at once (256 MiB). The
 * per-request cap (`MAX_DECOMPRESSED_BYTES`) bounds one body; this bounds a burst of them.
 */
export const MAX_GLOBAL_CAPTURE_BYTES = 256 * 1024 * 1024;

/**
 * A process-wide pool of bytes that capture buffers reserve from as they fill. When it runs dry a
 * capture is truncated exactly as if it had hit its own per-request cap (see `CappedBuffer`); it
 * never blocks, delays or fails the host's own request or response.
 */
export class CaptureBudget {
  // ES private fields, not `private` properties: this object is shared on `globalThis`, and Jest
  // "soft-deletes" the properties of objects left on the global between test files, after which any
  // write to one of them (`this.used += n`) recurses forever. A private field is not a property, so
  // it is immune, and a host that freezes or instruments globals cannot corrupt the pool either.
  #used = 0;
  #limit: number;

  constructor(limit: number) {
    this.#limit = limit;
  }

  /** Takes up to `bytes` from the pool and returns how many were granted (0 when it is exhausted). */
  reserve(bytes: number): number {
    const granted = Math.max(0, Math.min(bytes, this.#limit - this.#used));
    this.#used += granted;
    return granted;
  }

  release(bytes: number): void {
    this.#used = Math.max(0, this.#used - bytes);
  }

  /** Bytes currently reserved. */
  get usedBytes(): number {
    return this.#used;
  }

  get limitBytes(): number {
    return this.#limit;
  }

  /** @internal Changes the ceiling; bytes already reserved stay reserved. Test-only hook, not a supported setting. */
  setLimit(limit: number): void {
    this.#limit = limit;
  }

  /**
   * Starts a lease: a running tally of what one buffer has reserved, which it returns in a single
   * `release()`. If the owner is garbage-collected without releasing (a capture whose host never
   * finished), the lease is released then, so a missed cleanup path cannot leak budget for good.
   */
  lease(owner: object): CaptureLease {
    const lease = new CaptureLease(this);
    leaseFinalizer?.register(owner, lease, lease);
    return lease;
  }
}

export class CaptureLease {
  private reserved = 0;

  constructor(private readonly budget: CaptureBudget) {}

  /** Reserves up to `bytes` more; returns how many were granted. */
  reserve(bytes: number): number {
    const granted = this.budget.reserve(bytes);
    this.reserved += granted;
    return granted;
  }

  /** Returns everything this lease holds to the pool. Safe to call repeatedly. */
  release(): void {
    this.budget.release(this.reserved);
    this.reserved = 0;
    // Nothing left to return on GC; don't keep a registry cell for the owner until then.
    leaseFinalizer?.unregister(this);
  }
}

// Holds only the lease (never the owner), so it cannot keep a buffer alive. FinalizationRegistry is
// ES2021 and this package targets ES2020, hence the structural type; absent on runtimes without it,
// where explicit release() is the only path.
interface LeaseFinalizer {
  register(owner: object, lease: CaptureLease, unregisterToken: CaptureLease): void;
  unregister(unregisterToken: CaptureLease): boolean;
}
const FinalizationRegistryCtor = (globalThis as { FinalizationRegistry?: new (cleanup: (lease: CaptureLease) => void) => LeaseFinalizer })
  .FinalizationRegistry;
const leaseFinalizer = FinalizationRegistryCtor ? new FinalizationRegistryCtor((lease) => lease.release()) : undefined;

// Shared on globalThis, like the rest of the SDK's state, so the CJS and ESM builds loaded into
// one process draw on a single pool rather than one each.
const CAPTURE_BUDGET_KEY = '__coolhand_node_capture_budget_v1__';

// Duck-typed: a copy of this module from the other build format has its own, distinct class.
function isCaptureBudget(value: unknown): value is CaptureBudget {
  if (typeof value !== 'object' || value === null) { return false; }
  const candidate = value as { lease?: unknown; reserve?: unknown; release?: unknown };
  return typeof candidate.lease === 'function' && typeof candidate.reserve === 'function' && typeof candidate.release === 'function';
}

function sharedBudget(): CaptureBudget {
  const g = globalThis as Record<string, unknown>;
  const existing = g[CAPTURE_BUDGET_KEY];
  if (isCaptureBudget(existing)) { return existing; }
  const created = new CaptureBudget(MAX_GLOBAL_CAPTURE_BYTES);
  g[CAPTURE_BUDGET_KEY] = created;
  return created;
}

/** The pool every production capture buffer draws on. */
export const globalCaptureBudget: CaptureBudget = sharedBudget();
