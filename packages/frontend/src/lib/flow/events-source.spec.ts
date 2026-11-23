import { beforeEach, describe, expect, it, vi } from 'vitest';

const { capacityEventsStatus, capacityEventOperations, getRayfinClient } = vi.hoisted(() => {
  const capacityEventsStatus = { invoke: vi.fn() };
  const capacityEventOperations = { invoke: vi.fn() };
  return {
    capacityEventsStatus,
    capacityEventOperations,
    getRayfinClient: vi.fn(async () => ({ functions: { capacityEventsStatus, capacityEventOperations } })),
  };
});

vi.mock('@/lib/rayfin-client', () => ({ getRayfinClient }));

// The setup file replaces the network calls of this module for every spec; this one tests the real ones.
const load = async () => vi.importActual<typeof import('./events-source')>('./events-source');

const MODEL = 'a0000000-0000-0000-0000-00000000000a';
const FROM = '2026-11-17T21:21:00.000Z';
const TO = '2026-11-17T21:41:00.000Z';
const named = (name: string, message = '') => Object.assign(new Error(message), { name });

beforeEach(() => {
  vi.resetModules();
  capacityEventsStatus.invoke.mockReset();
  capacityEventOperations.invoke.mockReset();
  getRayfinClient.mockReset();
  getRayfinClient.mockImplementation(async () => ({ functions: { capacityEventsStatus, capacityEventOperations } }));
});

describe('fetchEventsConnection', () => {
  it('says the app is connected, and to which database', async () => {
    capacityEventsStatus.invoke.mockResolvedValue({ configured: true, database: 'Capacity Utilization', message: '' });
    const { fetchEventsConnection } = await load();
    await expect(fetchEventsConnection()).resolves.toEqual({ kind: 'connected', database: 'Capacity Utilization' });
    expect(capacityEventsStatus.invoke).toHaveBeenCalledWith(undefined, { timeoutMs: 30_000 });
  });

  it('says the app is not connected, with what is wrong with the setting when something is', async () => {
    const { fetchEventsConnection } = await load();
    capacityEventsStatus.invoke.mockResolvedValueOnce({ configured: false, database: '', message: '' });
    await expect(fetchEventsConnection()).resolves.toEqual({ kind: 'not-connected', message: '' });
    capacityEventsStatus.invoke.mockResolvedValueOnce({ configured: false, database: '', message: 'Set both of them.' });
    await expect(fetchEventsConnection()).resolves.toEqual({ kind: 'not-connected', message: 'Set both of them.' });
  });

  it('is unavailable, not “not connected”, when the app cannot ask: no backend, no network, an answer it cannot read', async () => {
    const { fetchEventsConnection } = await load();
    getRayfinClient.mockRejectedValueOnce(named('MissingRayfinConfigError'));
    await expect(fetchEventsConnection()).resolves.toEqual({ kind: 'unavailable' });
    capacityEventsStatus.invoke.mockRejectedValueOnce(named('NetworkError', 'offline'));
    await expect(fetchEventsConnection()).resolves.toEqual({ kind: 'unavailable' });
    capacityEventsStatus.invoke.mockResolvedValueOnce('nope');
    await expect(fetchEventsConnection()).resolves.toEqual({ kind: 'unavailable' });
    // “Configured” with no database is not a connection.
    capacityEventsStatus.invoke.mockResolvedValueOnce({ configured: true, database: '', message: '' });
    await expect(fetchEventsConnection()).resolves.toMatchObject({ kind: 'not-connected' });
  });
});

describe('measureClockOffsetMs', () => {
  /** A ping whose browser-side times are `sent` and `received`, answered with the function's clock reading `server`. */
  const ping = (sent: number, received: number, server: unknown) => {
    const now = vi.spyOn(Date, 'now');
    now.mockReturnValueOnce(sent).mockReturnValueOnce(received);
    capacityEventsStatus.invoke.mockResolvedValueOnce({ configured: true, database: 'x', message: '', serverTimeMs: server });
  };

  it('is how far the browser’s clock is ahead of the function’s, taken from the middle of the shortest round trip', async () => {
    const { measureClockOffsetMs } = await load();
    // The browser is 1,000 ms ahead. A slow first call (cold start), then quick ones: only the quickest counts.
    ping(10_000, 14_000, 10_000 + 2_000 - 1_000);
    ping(20_000, 20_300, 20_150 - 1_000);
    ping(30_000, 30_200, 30_100 - 1_000 + 20);
    ping(40_000, 40_600, 40_300 - 1_000);
    await expect(measureClockOffsetMs(4)).resolves.toBe(1_000 - 20);
    vi.restoreAllMocks();
  });

  it('is negative when the browser is behind, and zero when the clocks agree', async () => {
    const { measureClockOffsetMs } = await load();
    ping(1_000, 1_200, 1_100 + 2_500);
    await expect(measureClockOffsetMs(1)).resolves.toBe(-2_500);
    ping(1_000, 1_200, 1_100);
    await expect(measureClockOffsetMs(1)).resolves.toBe(0);
    vi.restoreAllMocks();
  });

  it('is null when no sample can be used: no clock in the answer, a trip that took more than 5 s, a failed call, no backend', async () => {
    const { measureClockOffsetMs } = await load();
    capacityEventsStatus.invoke.mockResolvedValueOnce({ configured: true, database: 'x', message: '' });
    await expect(measureClockOffsetMs(1)).resolves.toBeNull();
    ping(0, 6_000, 3_000);
    await expect(measureClockOffsetMs(1)).resolves.toBeNull();
    capacityEventsStatus.invoke.mockRejectedValueOnce(named('NetworkError', 'offline'));
    await expect(measureClockOffsetMs(1)).resolves.toBeNull();
    getRayfinClient.mockRejectedValueOnce(named('MissingRayfinConfigError'));
    await expect(measureClockOffsetMs(1)).resolves.toBeNull();
    vi.restoreAllMocks();
  });

  it('keeps what the earlier pings gave when a later one fails', async () => {
    const { measureClockOffsetMs } = await load();
    ping(5_000, 5_100, 5_050 - 700);
    capacityEventsStatus.invoke.mockRejectedValueOnce(named('NetworkError', 'offline'));
    await expect(measureClockOffsetMs(2)).resolves.toBe(700);
    vi.restoreAllMocks();
  });
});

describe('readOperationsFromAccelerator', () => {
  const read = async (signal?: AbortSignal) => (await load()).readOperationsFromAccelerator(MODEL, FROM, TO, signal);

  it('returns the operations the function read, one by one, with the time they started as milliseconds', async () => {
    capacityEventOperations.invoke.mockResolvedValue({
      ok: true,
      operations: [
        { startUtc: '2026-11-17T21:21:21.469Z', durationMs: 412, cuSeconds: 1.25, delayMs: 0 },
        { startUtc: '2026-11-17T21:21:30.000Z', durationMs: 9_000, cuSeconds: 8.256, delayMs: 1_500 },
      ],
      truncated: false,
      database: 'Capacity Utilization',
    });
    await expect(read()).resolves.toEqual({
      ok: true,
      operations: [
        { startMs: Date.parse('2026-11-17T21:21:21.469Z'), durationMs: 412, cuSeconds: 1.25, delayMs: 0 },
        { startMs: Date.parse('2026-11-17T21:21:30.000Z'), durationMs: 9_000, cuSeconds: 8.256, delayMs: 1_500 },
      ],
      truncated: false,
      database: 'Capacity Utilization',
    });
    expect(capacityEventOperations.invoke).toHaveBeenCalledWith({ request: { model: MODEL, fromUtc: FROM, toUtc: TO } }, { timeoutMs: 130_000 });
  });

  it('is a good answer when the window holds nothing yet, and says when it held more than one read returns', async () => {
    capacityEventOperations.invoke.mockResolvedValueOnce({ ok: true, operations: [], truncated: false, database: 'x' });
    await expect(read()).resolves.toMatchObject({ ok: true, operations: [], truncated: false });
    capacityEventOperations.invoke.mockResolvedValueOnce({ ok: true, operations: [{ startUtc: FROM, durationMs: 1, cuSeconds: 0.3, delayMs: 0 }], truncated: true, database: 'x' });
    await expect(read()).resolves.toMatchObject({ ok: true, truncated: true });
  });

  it('leaves out a row it cannot read, rather than a cost it would have to guess', async () => {
    capacityEventOperations.invoke.mockResolvedValue({
      ok: true,
      operations: [
        { startUtc: 'not a time', durationMs: 5, cuSeconds: 1, delayMs: 0 },
        { startUtc: FROM, durationMs: 5, cuSeconds: -1, delayMs: 0 },
        { startUtc: FROM, durationMs: 5, cuSeconds: 'x', delayMs: 0 },
        { startUtc: FROM, durationMs: 5, cuSeconds: 0.5, delayMs: 'late' },
        null,
      ],
      truncated: false,
      database: 'x',
    });
    await expect(read()).resolves.toMatchObject({ ok: true, operations: [{ startMs: Date.parse(FROM), durationMs: 5, cuSeconds: 0.5, delayMs: 0 }] });
  });

  it('passes on what the function says when it refuses, in its own words', async () => {
    capacityEventOperations.invoke.mockResolvedValue({ ok: false, code: 'no-permission', message: 'The app owner cannot read this KQL database.' });
    await expect(read()).resolves.toEqual({ ok: false, code: 'no-permission', message: 'The app owner cannot read this KQL database.' });
  });

  it('does not take an answer it cannot read for a result', async () => {
    capacityEventOperations.invoke.mockResolvedValueOnce(42);
    await expect(read()).resolves.toMatchObject({ ok: false, code: 'unreadable' });
    capacityEventOperations.invoke.mockResolvedValueOnce({ ok: false });
    await expect(read()).resolves.toMatchObject({ ok: false, code: 'unreadable' });
  });

  it('says in plain words what a transport failure was, and passes on what the platform said, trimmed and without any token', async () => {
    getRayfinClient.mockRejectedValueOnce(named('MissingRayfinConfigError', 'no config'));
    const noBackend = await read();
    expect(noBackend).toMatchObject({ ok: false, code: 'unavailable', message: expect.stringMatching(/no backend to call/) });
    expect(noBackend).not.toHaveProperty('detail');
    capacityEventOperations.invoke.mockRejectedValueOnce(named('TimeoutError', 'request timed out'));
    const timedOut = await read();
    expect(timedOut).toMatchObject({ ok: false, code: 'timeout' });
    expect(timedOut).not.toHaveProperty('detail');

    const jwt = 'eyJhbGciOiJSUzI1NiJ9.eyJhdWQiOiJrdXN0byJ9.c2lnbmF0dXJl';
    capacityEventOperations.invoke.mockRejectedValueOnce(Object.assign(named('FunctionsError', `Could not get a token for the audience.\n  Bearer ${jwt} was refused`), { code: 'TokenUnavailable' }));
    const failed = await read();
    expect(failed).toMatchObject({ ok: false, code: 'unavailable', message: expect.stringMatching(/could not reach its backend/) });
    expect(failed).toHaveProperty('detail', 'FunctionsError · TokenUnavailable: Could not get a token for the audience. Bearer [token] was refused');
    expect(JSON.stringify(failed)).not.toContain('eyJ');

    capacityEventOperations.invoke.mockRejectedValueOnce(named('FunctionsError', 'x'.repeat(1000)));
    const long = await read();
    expect((long as { detail: string }).detail).toHaveLength(301);

    // Something that is not an Error says nothing.
    capacityEventOperations.invoke.mockRejectedValueOnce('boom');
    expect(await read()).not.toHaveProperty('detail');
  });

  it('rejects with an AbortError when the signal is aborted before or during the call', async () => {
    const { readOperationsFromAccelerator, isAbortError } = await load();
    const before = new AbortController();
    before.abort();
    await expect(readOperationsFromAccelerator(MODEL, FROM, TO, before.signal)).rejects.toSatisfy(isAbortError);
    expect(capacityEventOperations.invoke).not.toHaveBeenCalled();

    capacityEventOperations.invoke.mockReturnValue(new Promise(() => undefined));
    const during = new AbortController();
    const pending = readOperationsFromAccelerator(MODEL, FROM, TO, during.signal);
    await vi.waitFor(() => expect(capacityEventOperations.invoke).toHaveBeenCalled());
    during.abort();
    await expect(pending).rejects.toSatisfy(isAbortError);
  });
});
