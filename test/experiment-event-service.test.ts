import {
  ExperimentEventService,
  ExperimentEventServiceConfig,
  MAX_EVENTS_PER_BATCH,
  MAX_QUEUED_BYTES,
  MAX_QUEUED_EVENTS,
  MAX_REGISTRATIONS_AND_ENDINGS_PER_BATCH
} from '../src/services/ExperimentEventService';
import { ExperimentEndedEvent, ExperimentExposureEvent, ExperimentRegisteredEvent } from '../src/types';

const originalFetch = (global as any).fetch;

function accepted(count: number): any {
  const results = Array.from({ length: count }, (_, index) => ({ index, type: 'experiment.exposure', status: 'accepted', errors: null }));
  return reply({ results }, 202);
}

function reply(body: unknown, status: number): any {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return { ok: status >= 200 && status < 300, status, text: jest.fn().mockResolvedValue(text), headers: new Headers() };
}

// Answers every request with one `accepted` result per event it carried.
function acceptAll(): jest.Mock {
  const fn = jest.fn().mockImplementation(async (_url: string, init: any) => accepted(JSON.parse(init.body).events.length));
  (global as any).fetch = fn;
  return fn;
}

function sentEvents(fetchMock: jest.Mock, call = 0): any[] {
  return JSON.parse(fetchMock.mock.calls[call][1].body).events;
}

function newService(overrides: Partial<ExperimentEventServiceConfig> = {}): ExperimentEventService {
  return new ExperimentEventService({ apiKey: 'public-key-123', silent: false, ...overrides }, { retryDelayMs: 0 });
}

function exposure(callId = 'call-1'): ExperimentExposureEvent {
  return {
    type: 'experiment.exposure',
    experiment_key: 'TicketTriage#call/haiku_is_enough',
    fingerprint: '3f9a1c2b4d5e',
    arm: 'challenger',
    unit_bucket: 1742,
    traffic_percent: 20,
    call_id: callId,
    occurred_at: '2026-12-02T10:00:00Z'
  };
}

const registered: ExperimentRegisteredEvent = {
  type: 'experiment.registered',
  experiment_key: 'TicketTriage#call/haiku_is_enough',
  fingerprint: '3f9a1c2b4d5e',
  hypothesis: { text: 'Haiku is enough', lowers: ['cost'] },
  window: { starts_at: null, ends_at: '2026-12-21T00:00:00Z' },
  traffic_percent: 20,
  challenger: { changed: ['model'], settings: { model: 'claude-haiku-4-5' } },
  sent_at: '2026-12-02T09:00:00Z'
};

const ended: ExperimentEndedEvent = {
  type: 'experiment.ended',
  experiment_key: 'TicketTriage#call/haiku_is_enough',
  fingerprint: '3f9a1c2b4d5e',
  ended_at: '2026-12-21T00:00:00Z'
};

let warn: jest.SpyInstance;
let error: jest.SpyInstance;

beforeEach(() => {
  // setup.ts makes console.warn/error shared jest.fns, so spying on them returns those mocks with their old calls.
  warn = jest.spyOn(console, 'warn').mockImplementation();
  warn.mockClear();
  error = jest.spyOn(console, 'error').mockImplementation();
  error.mockClear();
});

afterEach(() => {
  (global as any).fetch = originalFetch;
  jest.restoreAllMocks();
});

describe('ExperimentEventService', () => {
  it('targets /api/v2/experiment_events', () => {
    expect(newService().getApiEndpoint()).toBe('https://coolhandlabs.com/api/v2/experiment_events');
  });

  it('returns at once and sends the events of one turn as one batch, unchanged and in order', async () => {
    const fetchMock = acceptAll();
    const service = newService();

    expect(service.register(registered)).toBeUndefined();
    service.expose(exposure());
    service.ended(ended);
    expect(fetchMock).not.toHaveBeenCalled();

    await service.flush();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://coolhandlabs.com/api/v2/experiment_events');
    expect(init.method).toBe('POST');
    expect(init.headers['X-API-Key']).toBe('public-key-123');
    expect(init.headers['Content-Type']).toBe('application/json');
    expect(JSON.parse(init.body)).toEqual({ events: [registered, exposure(), ended] });
  });

  it('sends on its own on the next turn, without a flush', async () => {
    const fetchMock = acceptAll();
    newService().expose(exposure());

    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it(`splits a backlog into requests of at most ${MAX_EVENTS_PER_BATCH} events, one at a time`, async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const fetchMock = jest.fn().mockImplementation(async (_url: string, init: any) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setImmediate(resolve));
      inFlight -= 1;
      return accepted(JSON.parse(init.body).events.length);
    });
    (global as any).fetch = fetchMock;
    const service = newService();

    for (let i = 0; i < 1001; i += 1) { service.expose(exposure(`call-${i}`)); }
    await service.flush();

    expect(fetchMock.mock.calls.map((_, i) => sentEvents(fetchMock, i).length)).toEqual([500, 500, 1]);
    expect(sentEvents(fetchMock, 2)[0].call_id).toBe('call-1000');
    expect(maxInFlight).toBe(1);
  });

  it(`sends at most ${MAX_REGISTRATIONS_AND_ENDINGS_PER_BATCH} registrations and endings per request, holding the rest`, async () => {
    const fetchMock = acceptAll();
    const service = newService();

    for (let i = 0; i < 40; i += 1) { service.register({ ...registered, fingerprint: `a${i}` }); }
    for (let i = 0; i < 30; i += 1) { service.ended({ ...ended, fingerprint: `b${i}` }); }
    for (let i = 0; i < 100; i += 1) { service.expose(exposure(`call-${i}`)); }
    await service.flush();

    const batches = fetchMock.mock.calls.map((_, i) => sentEvents(fetchMock, i));
    const counted = batches.map((events) => events.filter((e) => e.type !== 'experiment.exposure').length);
    expect(counted).toEqual([50, 20]);
    expect(batches[0]).toHaveLength(150);
    expect(batches[0].filter((e) => e.type === 'experiment.ended').map((e) => e.fingerprint)).toEqual(
      Array.from({ length: 10 }, (_, i) => `b${i}`)
    );
    expect(batches[1].map((e) => e.fingerprint)).toEqual(Array.from({ length: 20 }, (_, i) => `b${i + 10}`));
  });

  it('drops an event that does not serialize to JSON without sinking its batch', async () => {
    const fetchMock = acceptAll();
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const service = newService();

    service.expose({ ...exposure('bad'), toJSON: () => undefined } as unknown as ExperimentExposureEvent);
    service.expose(exposure('good'));
    await service.flush();

    expect(sentEvents(fetchMock).map((e) => e.call_id)).toEqual(['good']);
    expect(warn.mock.calls[0][0]).toContain('did not serialize to JSON');
    warn.mockRestore();
  });

  it('keeps each request under the 10MB body limit', async () => {
    const fetchMock = acceptAll();
    const service = newService();
    const facts = { blob: 'x'.repeat(100 * 1024) };

    for (let i = 0; i < 120; i += 1) { service.expose({ ...exposure(`call-${i}`), facts }); }
    await service.flush();

    expect(fetchMock.mock.calls).toHaveLength(2);
    for (const [, init] of fetchMock.mock.calls) {
      expect(Buffer.byteLength(init.body)).toBeLessThan(10 * 1024 * 1024);
    }
  });

  it('drops, with a warning, an event over the 128KB per-event limit', async () => {
    const fetchMock = acceptAll();
    const service = newService();

    service.expose({ ...exposure(), facts: { blob: 'x'.repeat(128 * 1024) } });
    service.expose(exposure('call-2'));
    await service.flush();

    expect(sentEvents(fetchMock).map((e) => e.call_id)).toEqual(['call-2']);
    expect(warn.mock.calls[0][0]).toContain('larger than the 128KB per-event limit');
  });

  it('sends what was queued, not what the caller changed afterwards', async () => {
    const fetchMock = acceptAll();
    const service = newService();
    const event = exposure();

    service.expose(event);
    event.arm = 'champion';
    await service.flush();

    expect(sentEvents(fetchMock)[0].arm).toBe('challenger');
  });

  describe('never throws into the caller', () => {
    it('drops an event whose type does not match the method, and warns', async () => {
      const fetchMock = acceptAll();
      const service = newService();

      service.register(exposure() as any);
      service.expose({ ...exposure(), type: undefined } as any);
      service.ended(null as any);
      service.expose('nope' as any);
      await service.flush();

      expect(fetchMock).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledTimes(4);
      expect(warn.mock.calls[0][0]).toContain('expected type "experiment.registered", got "experiment.exposure"');
    });

    it('drops an unserializable event without sinking the rest of the batch', async () => {
      const fetchMock = acceptAll();
      const service = newService();
      const circular: any = exposure('loop');
      circular.facts = { self: circular };

      expect(() => service.expose(circular)).not.toThrow();
      service.expose(exposure('ok'));
      await service.flush();

      expect(sentEvents(fetchMock).map((e) => e.call_id)).toEqual(['ok']);
      expect(warn.mock.calls[0][0]).toContain('dropped a experiment.exposure event');
    });

    it('does not keep counting the bytes of an event that fails after serializing', async () => {
      const fetchMock = acceptAll();
      const service = newService();
      // Serializes fine, but its key cannot be turned into a string for the drop/retry log label.
      const unlabelable: any = { ...exposure('bad'), experiment_key: Object.create(null) };
      const fits = Math.floor(MAX_QUEUED_BYTES / (120 * 1024 + 300));

      for (let i = 0; i < fits + 50; i += 1) {
        expect(() => service.expose({ ...unlabelable, call_id: `bad-${i}-${'x'.repeat(120 * 1024)}` })).not.toThrow();
      }
      service.expose(exposure('ok'));
      await service.flush();

      expect(sentEvents(fetchMock).map((e) => e.call_id)).toEqual(['ok']);
      expect(warn.mock.calls.some(([message]) => String(message).includes('queue is full'))).toBe(false);
    });

    it(`drops new events once ${MAX_QUEUED_EVENTS} are queued, warning once until the queue drains`, async () => {
      const fetchMock = acceptAll();
      const service = newService();

      for (let i = 0; i < MAX_QUEUED_EVENTS + 5; i += 1) { service.expose(exposure(`call-${i}`)); }
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toContain('queue is full');

      await service.flush();
      const sent = fetchMock.mock.calls.reduce((n, _call, i) => n + sentEvents(fetchMock, i).length, 0);
      expect(sent).toBe(MAX_QUEUED_EVENTS);

      for (let i = 0; i < MAX_QUEUED_EVENTS + 1; i += 1) { service.expose(exposure(`again-${i}`)); }
      expect(warn).toHaveBeenCalledTimes(2);
      await service.flush();
    });

    it(`drops new events once ${MAX_QUEUED_BYTES} bytes are queued, even though the count is far below ${MAX_QUEUED_EVENTS}`, async () => {
      const fetchMock = acceptAll();
      const service = newService();
      // Just under the 128KB per-event limit.
      const bulky = (i: number): ExperimentExposureEvent => ({ ...exposure(`bulky-${i}`), call_id: `bulky-${i}-${'x'.repeat(120 * 1024)}` });
      const fits = Math.floor(MAX_QUEUED_BYTES / (120 * 1024 + 300));

      for (let i = 0; i < fits + 50; i += 1) { service.expose(bulky(i)); }
      expect(warn.mock.calls.filter(([message]) => String(message).includes('queue is full'))).toHaveLength(1);

      await service.flush();
      const sent = fetchMock.mock.calls.reduce((n, _call, i) => n + sentEvents(fetchMock, i).length, 0);
      expect(sent).toBeGreaterThan(fits - 5);
      expect(sent).toBeLessThan(fits + 50);

      // Once drained the byte budget is free again.
      fetchMock.mockClear();
      service.expose(bulky(9999));
      await service.flush();
      expect(sentEvents(fetchMock)).toHaveLength(1);
    });

    it('does not repeat the full-queue warning each time a batch frees room', async () => {
      const service = newService();
      let n = 0;
      // The first three sends each find the queue full again: room for 500 freed, 501 offered.
      const fetchMock = jest.fn().mockImplementation(async (_url: string, init: any) => {
        if (fetchMock.mock.calls.length <= 3) {
          for (let i = 0; i < MAX_EVENTS_PER_BATCH + 1; i += 1) { service.expose(exposure(`refill-${n++}`)); }
        }
        return accepted(JSON.parse(init.body).events.length);
      });
      (global as any).fetch = fetchMock;

      for (let i = 0; i < MAX_QUEUED_EVENTS + 1; i += 1) { service.expose(exposure(`call-${i}`)); }
      await service.flush();

      expect(warn.mock.calls.filter(([message]) => String(message).includes('queue is full'))).toHaveLength(1);
    });

    it('resolves flush when sending fails', async () => {
      (global as any).fetch = jest.fn().mockRejectedValue(new Error('ECONNREFUSED'));
      const service = newService();
      service.expose(exposure());
      await expect(service.flush()).resolves.toBeUndefined();
    });

    it('resolves flush and warns when delivery throws unexpectedly', async () => {
      const service = newService();
      jest.spyOn(service as any, 'send').mockRejectedValue(new Error('unexpected'));
      service.expose(exposure());

      await expect(service.flush()).resolves.toBeUndefined();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('experiment event delivery stopped: unexpected'));
    });
  });

  describe('retries', () => {
    it.each([
      ['a network error', () => Promise.reject(new Error('ECONNRESET'))],
      ['a 500', () => Promise.resolve(reply('down', 500))],
      ['a 503', () => Promise.resolve(reply('down', 503))],
      ['a 429', () => Promise.resolve(reply('slow down', 429))]
    ])('retries the whole batch once after %s', async (_label, failure) => {
      const fetchMock = jest.fn().mockImplementationOnce(failure).mockImplementation(async () => accepted(2));
      (global as any).fetch = fetchMock;
      const service = newService();

      service.expose(exposure('a'));
      service.expose(exposure('b'));
      await service.flush();

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(fetchMock.mock.calls[1][1].body).toBe(fetchMock.mock.calls[0][1].body);
      expect(warn).not.toHaveBeenCalled();
    });

    it('waits the retry delay before resending', async () => {
      jest.useFakeTimers();
      try {
        const fetchMock = jest.fn().mockResolvedValueOnce(reply('down', 500)).mockResolvedValue(accepted(1));
        (global as any).fetch = fetchMock;
        const service = new ExperimentEventService({ apiKey: 'k', silent: true });

        service.expose(exposure());
        const flushed = service.flush();
        await jest.advanceTimersByTimeAsync(999);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        await jest.advanceTimersByTimeAsync(1);
        await flushed;
        expect(fetchMock).toHaveBeenCalledTimes(2);
      } finally {
        jest.useRealTimers();
      }
    });

    it('drops the batch with an error, even when silent, when the retry fails too', async () => {
      const fetchMock = jest.fn().mockResolvedValue(reply('down', 502));
      (global as any).fetch = fetchMock;
      const service = newService({ silent: true });

      service.expose(exposure());
      await service.flush();

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(error).toHaveBeenCalledTimes(1);
      expect(error.mock.calls[0][0]).toContain('Dropped 1 experiment event(s)');
      expect(error.mock.calls[0][1]).toContain('502');
    });

    it.each([400, 401, 413, 422])('does not retry a %i', async (status) => {
      const fetchMock = jest.fn().mockResolvedValue(reply({ errors: { events: ['bad'] } }, status));
      (global as any).fetch = fetchMock;
      const service = newService();

      service.expose(exposure());
      await service.flush();

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(error.mock.calls[0][1]).toContain(`(${status})`);
    });
  });

  describe('results', () => {
    it('warns once per rejected event with its index, type and errors', async () => {
      (global as any).fetch = jest.fn().mockResolvedValue(reply({
        results: [
          { index: 0, type: 'experiment.exposure', status: 'accepted', errors: null },
          { index: 1, type: 'experiment.exposure', status: 'duplicate', errors: null },
          { index: 2, type: null, status: 'rejected', errors: { type: ['is not a known event type'] } },
          { index: 3, type: 'experiment.ended', status: 'rejected', errors: { ended_at: ["can't be blank"] } }
        ]
      }, 202));
      const service = newService();

      service.expose(exposure('a'));
      service.expose(exposure('b'));
      service.expose(exposure('c'));
      service.ended(ended);
      await service.flush();

      expect(warn).toHaveBeenCalledTimes(2);
      expect(warn.mock.calls[0][0]).toContain(
        'experiment.exposure for "TicketTriage#call/haiku_is_enough" (call_id c) was rejected: {"type":["is not a known event type"]}'
      );
      expect(warn.mock.calls[1][0]).toContain('experiment.ended for "TicketTriage#call/haiku_is_enough" (fingerprint 3f9a1c2b4d5e) was rejected');
    });

    it('warns, without throwing, when the results are unreadable', async () => {
      (global as any).fetch = jest.fn().mockResolvedValue(reply('<html>', 202));
      const service = newService();

      service.expose(exposure());
      await expect(service.flush()).resolves.toBeUndefined();

      expect(warn.mock.calls[0][0]).toContain('sent 1 experiment event(s) but could not read the results');
    });

    it('stays quiet when silent', async () => {
      (global as any).fetch = jest.fn().mockResolvedValue(reply({
        results: [{ index: 0, type: null, status: 'rejected', errors: { type: ['bad'] } }]
      }, 202));
      const service = newService({ silent: true });

      service.expose(exposure());
      service.register(exposure() as any);
      await service.flush();

      expect(warn).not.toHaveBeenCalled();
    });
  });

  it('falls back to a timer where setImmediate is missing', async () => {
    const fetchMock = acceptAll();
    const original = global.setImmediate;
    (global as any).setImmediate = undefined;
    try {
      newService().expose(exposure());
      await new Promise((resolve) => setTimeout(resolve, 5));
    } finally {
      global.setImmediate = original;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('sends nothing on a dry run', async () => {
    const fetchMock = acceptAll();
    const service = newService({ dryRun: true });

    service.expose(exposure());
    await service.flush();

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('names a result index past the batch by its index', async () => {
    (global as any).fetch = jest.fn().mockResolvedValue(reply({
      results: [{ index: 7, type: null, status: 'rejected', errors: null }]
    }, 202));
    const service = newService();

    service.expose(exposure());
    await service.flush();

    expect(warn.mock.calls[0][0]).toContain('experiment event 7 was rejected');
  });

  it('keeps sending after a drain that found the queue already empty', async () => {
    const fetchMock = acceptAll();
    const service = newService();

    service.expose(exposure('first'));
    await service.flush();
    // The setImmediate scheduled by the first expose now runs against an empty queue.
    await new Promise((resolve) => setImmediate(resolve));
    service.expose(exposure('second'));
    await service.flush();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(sentEvents(fetchMock, 1)[0].call_id).toBe('second');
  });

  it('keeps sending on a dry run after an empty drain, and flush still returns', async () => {
    const service = newService({ dryRun: true, silent: true });
    service.expose(exposure());
    await service.flush();
    await new Promise((resolve) => setImmediate(resolve));
    service.expose(exposure());
    await expect(service.flush()).resolves.toBeUndefined();
  });

  it('resolves flush immediately with nothing queued', async () => {
    const fetchMock = acceptAll();
    await expect(newService().flush()).resolves.toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('includes events queued while a batch is in flight in the same flush', async () => {
    const service = newService();
    const fetchMock = jest.fn().mockImplementation(async (_url: string, init: any) => {
      if (fetchMock.mock.calls.length === 1) { service.expose(exposure('late')); }
      return accepted(JSON.parse(init.body).events.length);
    });
    (global as any).fetch = fetchMock;

    service.expose(exposure('early'));
    await service.flush();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(sentEvents(fetchMock, 1)[0].call_id).toBe('late');
  });
});
