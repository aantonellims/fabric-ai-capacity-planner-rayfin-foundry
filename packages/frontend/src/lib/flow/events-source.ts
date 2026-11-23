/**
 * Talks to the app's own function that reads the Capacity Events accelerator: whether the app is connected to it (and the
 * clock of the function's host), and the operations of a model between two moments, which is what the test queries cost.
 * The function runs the query against the accelerator's KQL database as a service principal that can only read it (see
 * `packages/functions/src/capacity-events.ts`).
 *
 * Nothing here throws for a failure the admin can act on: it comes back as a message. A transport problem (no backend
 * to call, no network, a platform error) is told apart from "not connected"; when the platform said why, that goes
 * along as a technical detail.
 */
import type { AppFunctionsSchema } from '@rayfin-app/functions/types';

import type { AppClient } from '@/lib/rayfin-client';

type StatusOutput = AppFunctionsSchema['capacityEventsStatus']['output'];
type OperationsOutput = AppFunctionsSchema['capacityEventOperations']['output'];

/** Whether the app can read the accelerator. */
export type EventsConnection =
  /** The app knows which KQL database to read. */
  | { kind: 'connected'; database: string }
  /** The app has not been connected to one, or its setting is wrong (then `message` says what). */
  | { kind: 'not-connected'; message: string }
  /** The app could not even ask (no backend to call, no network). */
  | { kind: 'unavailable' };

const STATUS_TIMEOUT_MS = 30_000;
/** The function waits up to 100 s for the database (an idle Eventhouse takes a while to start). */
const READ_TIMEOUT_MS = 130_000;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

export const abortError = (): Error => Object.assign(new Error('The read was cancelled.'), { name: 'AbortError' });
export const isAbortError = (error: unknown): boolean => error instanceof Error && error.name === 'AbortError';

/** The call, or an AbortError as soon as the signal aborts (the function itself cannot be stopped; its answer is dropped). */
function raceAbort<T>(call: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return call;
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError());
    signal.addEventListener('abort', onAbort, { once: true });
    call.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    );
  });
}

let loading: Promise<AppClient> | null = null;
// Loaded on the first call, so rendering the app never touches the Rayfin client. Calls that start together share the
// one load, and a load that failed is tried again by the next call.
const client = (): Promise<AppClient> =>
  (loading ??= import('@/lib/rayfin-client')
    .then((module) => module.getRayfinClient())
    .catch((error: unknown) => {
      loading = null;
      throw error;
    }));

const MAX_DETAIL = 300;

/**
 * What the SDK or the platform said about a call that failed: the error's name and code, then the start of its message.
 * The function never returns a token, so none is expected here; anything shaped like one is masked all the same.
 */
export function describeError(error: unknown): string | undefined {
  if (!(error instanceof Error)) return undefined;
  const code = (error as Error & { code?: unknown }).code;
  const head = [error.name, typeof code === 'string' ? code : ''].filter((part) => part !== '').join(' · ');
  const body = error.message
    .replace(/eyJ[\w-]{8,}\.[\w-]{8,}\.?[\w-]*/g, '[token]')
    .replace(/\s+/g, ' ')
    .trim();
  const text = [head, body].filter((part) => part !== '').join(': ');
  if (text === '') return undefined;
  return text.length > MAX_DETAIL ? `${text.slice(0, MAX_DETAIL)}…` : text;
}

/** A plain failure for anything the client or the function host threw; what it said goes in `detail` when the plain words cannot explain it. */
function transportFailure(error: unknown): { ok: false; code: string; message: string; detail?: string } {
  const name = error instanceof Error ? error.name : '';
  const text = error instanceof Error ? error.message : '';
  if (name === 'MissingRayfinConfigError') {
    return { ok: false, code: 'unavailable', message: 'This copy of the app has no backend to call, so it cannot read the accelerator.' };
  }
  if (/timeout|timed out/i.test(`${name} ${text}`)) {
    return { ok: false, code: 'timeout', message: 'The read took too long. If the Eventhouse was idle it may still be starting: try again.' };
  }
  const detail = describeError(error);
  return {
    ok: false,
    code: 'unavailable',
    message: 'The app could not reach its backend to read the accelerator. Check the connection and try again.',
    ...(detail ? { detail } : {}),
  };
}

/** Asks the app whether it is connected to an accelerator. Never throws. */
export async function fetchEventsConnection(signal?: AbortSignal): Promise<EventsConnection> {
  try {
    const result: unknown = await raceAbort((await client()).functions.capacityEventsStatus.invoke(undefined, { timeoutMs: STATUS_TIMEOUT_MS }), signal);
    if (!isRecord(result)) return { kind: 'unavailable' };
    const status = result as Partial<StatusOutput>;
    if (status.configured === true && typeof status.database === 'string' && status.database !== '') {
      return { kind: 'connected', database: status.database };
    }
    return { kind: 'not-connected', message: typeof status.message === 'string' ? status.message : '' };
  } catch {
    return { kind: 'unavailable' };
  }
}

/** The longest round trip whose clock sample is used: a slower one says little about the offset. */
const MAX_PING_RTT_MS = 5_000;

/**
 * How far the clock of this browser is ahead of Azure's, in milliseconds (negative when it is behind), found by asking the
 * app's own function for its clock a few times and keeping the sample with the shortest round trip: the function took its
 * reading about halfway through the trip, so the browser's clock at that moment is the middle of the call. The error is
 * half the difference between the two legs, which a short round trip keeps to a fraction of a second. Null when no sample
 * was usable (no backend, an older function that does not send its clock, trips too slow). Never throws.
 */
export async function measureClockOffsetMs(samples = 4): Promise<number | null> {
  let best: { rtt: number; offset: number } | null = null;
  try {
    const { functions } = await client();
    for (let i = 0; i < samples; i += 1) {
      const sent = Date.now();
      const result: unknown = await functions.capacityEventsStatus.invoke(undefined, { timeoutMs: STATUS_TIMEOUT_MS });
      const received = Date.now();
      const server = isRecord(result) ? (result as Partial<StatusOutput>).serverTimeMs : undefined;
      const rtt = received - sent;
      if (typeof server !== 'number' || !Number.isFinite(server) || rtt < 0 || rtt > MAX_PING_RTT_MS) continue;
      if (best === null || rtt < best.rtt) best = { rtt, offset: Math.round((sent + received) / 2 - server) };
    }
  } catch {
    // A ping that failed leaves what the earlier ones gave.
  }
  return best === null ? null : best.offset;
}

/** One query the capacity ran, as the accelerator recorded it. */
export interface EventOperation {
  /** When it started, in milliseconds since 1970 (UTC). */
  startMs: number;
  durationMs: number;
  /** What it cost, in CU seconds. */
  cuSeconds: number;
  /** How long throttling delayed it. */
  delayMs: number;
}

export type EventOperationsRead =
  | {
      ok: true;
      /** Oldest first. Empty when the accelerator holds nothing for the window yet. */
      operations: EventOperation[];
      /** The window held more operations than one read returns: the oldest are here. */
      truncated: boolean;
      database: string;
    }
  | { ok: false; code: string; message: string; detail?: string };

/**
 * Reads the operations of one model between two moments (ISO 8601 UTC) from the accelerator, through the app's own
 * function: what the test queries cost, one by one. A window with nothing in it is a good answer, with none listed.
 * A failure comes back as `{ ok: false }` with a message to show; a signal aborted before or during the call rejects
 * with an AbortError.
 */
export async function readOperationsFromAccelerator(model: string, fromUtc: string, toUtc: string, signal?: AbortSignal): Promise<EventOperationsRead> {
  if (signal?.aborted) throw abortError();
  let result: unknown;
  try {
    result = await raceAbort((await client()).functions.capacityEventOperations.invoke({ request: { model, fromUtc, toUtc } }, { timeoutMs: READ_TIMEOUT_MS }), signal);
  } catch (error) {
    if (isAbortError(error)) throw error;
    return transportFailure(error);
  }
  if (!isRecord(result)) return { ok: false, code: 'unreadable', message: 'The app sent an answer it could not read.' };
  const answer = result as Partial<OperationsOutput>;
  if (answer.ok === true && Array.isArray(answer.operations)) {
    const operations: EventOperation[] = [];
    for (const row of answer.operations as unknown[]) {
      if (!isRecord(row)) continue;
      const startMs = typeof row.startUtc === 'string' ? Date.parse(row.startUtc) : Number.NaN;
      const { durationMs, cuSeconds, delayMs } = row;
      if (!Number.isFinite(startMs) || typeof durationMs !== 'number' || typeof cuSeconds !== 'number' || !(cuSeconds >= 0) || !Number.isFinite(cuSeconds)) continue;
      operations.push({ startMs, durationMs: Number.isFinite(durationMs) ? Math.max(0, durationMs) : 0, cuSeconds, delayMs: typeof delayMs === 'number' && delayMs > 0 ? delayMs : 0 });
    }
    return { ok: true, operations, truncated: answer.truncated === true, database: typeof answer.database === 'string' ? answer.database : '' };
  }
  const code = typeof answer.code === 'string' && answer.code.trim() !== '' ? answer.code.trim() : 'unreadable';
  const message = typeof answer.message === 'string' && answer.message.trim() !== '' ? answer.message.trim() : 'The read failed.';
  return { ok: false, code, message };
}
