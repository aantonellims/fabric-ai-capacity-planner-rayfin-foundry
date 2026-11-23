import {
  aggregateBaseline,
  chooseAnchor,
  normalizeDays,
  normalizeOffsetHours,
  utcDaysOf,
  windowAt,
  type ReadingWindow,
} from './aggregate';
import { classifyError, failure, isAbortError } from './errors';
import { connectorExecutor } from './executor';
import {
  parseCalendarEnd,
  parseCapacities,
  parseModelOffset,
  parseNewestTimepoint,
  parseTimepoints,
} from './parse';
import {
  capacitiesQuery,
  dayKey,
  dayQuery,
  isCapacityId,
  modelCalendarQuery,
  modelOffsetQuery,
  newestTimepointQuery,
  type UtcDay,
} from './queries';
import { toFabricSku } from './sources';
import type {
  BaselineFailure,
  BaselineFetchOptions,
  BaselineFetchResult,
  BaselineSourceId,
  DaxExecutor,
  MetricsCapacity,
  Timepoint,
} from './types';

/** Day queries in flight at once: enough to be quick, few enough not to crowd the model. */
const MAX_PARALLEL = 3;
const DAY_MS = 86_400_000;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function cancelled(): Error {
  return new DOMException('The read was cancelled.', 'AbortError');
}

function formatDay(isoDate: string): string {
  const [year, month, day] = isoDate.split('-').map(Number);
  return `${day} ${MONTHS[month - 1]} ${year}`;
}

/** The capacities a model knows. Works even when the model's live data cannot be read. */
export async function listMetricsCapacities(
  execute: DaxExecutor,
  source: BaselineSourceId,
  signal?: AbortSignal
): Promise<{ ok: true; capacities: MetricsCapacity[] } | BaselineFailure> {
  try {
    return { ok: true, capacities: parseCapacities(await execute(capacitiesQuery(source), signal)) };
  } catch (error) {
    return classifyError(error, source);
  }
}

/**
 * How far the Capacity Metrics model's clock runs ahead of UTC: the `UTC_offset` it was set up with, since
 * its times are written on that clock. It is kept in an Import table, so it can be read even when the live
 * data cannot. Null when it cannot be read (an app version without that table, or an unreadable answer).
 */
export async function readModelOffset(execute: DaxExecutor, signal?: AbortSignal): Promise<number | null> {
  try {
    return parseModelOffset(await execute(modelOffsetQuery(), signal));
  } catch (error) {
    if (isAbortError(error) || signal?.aborted) throw error;
    return null;
  }
}

async function explainNoData(
  source: BaselineSourceId,
  days: number,
  now: Date,
  execute: DaxExecutor,
  signal: AbortSignal
): Promise<BaselineFailure> {
  if (source === 'fuam') {
    return failure(
      'no-data',
      'FUAM has no capacity readings for this capacity yet.',
      'Refresh FUAM (run its Load_Capacity_Metrics_E2E pipeline), then read again, or pick another capacity.'
    );
  }

  let calendarEnd: string | null = null;
  try {
    calendarEnd = parseCalendarEnd(await execute(modelCalendarQuery(), signal));
  } catch {
    // Only used to explain the gap. Without it the answer is the same, just less specific.
  }
  if (calendarEnd !== null && now.getTime() - Date.parse(`${calendarEnd}T00:00:00Z`) > 2 * DAY_MS) {
    return failure(
      'no-data',
      `The Capacity Metrics model has no readings for the last ${days} days. Its calendar ends on ${formatDay(calendarEnd)}, so it has probably not been refreshed since.`,
      'Refresh the semantic model in Fabric, then try again.'
    );
  }
  return failure(
    'no-data',
    `The Capacity Metrics model has no readings for this capacity in the last ${days} days.`,
    'The capacity may have been paused all that time. The app keeps about 14 days, so try another capacity.'
  );
}

async function readBaseline(
  options: BaselineFetchOptions,
  execute: DaxExecutor,
  controller: AbortController
): Promise<BaselineFetchResult> {
  const { source } = options;
  const { signal } = controller;
  const sku = toFabricSku(options.currentSku);
  if (!sku) {
    return failure(
      'error',
      `"${options.currentSku}" is not a capacity size the planner models.`,
      'Pick a size from F2 to F2048.'
    );
  }
  if (!isCapacityId(options.capacityId)) {
    return failure('error', 'That is not a valid capacity id.', 'Pick the capacity from the list.');
  }

  const now = options.now ?? new Date();
  const days = normalizeDays(options.days);
  const offset = normalizeOffsetHours(options.utcOffsetHours);

  // The Capacity Metrics model writes times on its own clock. Without its offset they are taken as UTC.
  // It is read once, after the first progress report, so a reader of that report is never left waiting blind.
  let modelOffset = 0;
  let offsetAssumed = false;
  let offsetRead: Promise<void> | undefined;
  const readOffset = (): Promise<void> => {
    offsetRead ??= (async () => {
      if (source !== 'capacity-metrics') return;
      const read = await readModelOffset(execute, signal);
      if (read === null) offsetAssumed = true;
      else modelOffset = read;
    })();
    return offsetRead;
  };

  const cache = new Map<string, Timepoint[]>();
  let done = 0;
  let total = 0;

  const readDays = async (wanted: UtcDay[]) => {
    const missing = wanted.filter((day) => !cache.has(dayKey(day)));
    total += missing.length;
    options.onProgress?.(done, total);
    await readOffset();

    let next = 0;
    let failed = false;
    let firstError: unknown;
    const worker = async () => {
      while (!failed && next < missing.length) {
        const day = missing[next];
        next += 1;
        try {
          const table = await execute(dayQuery(source, options.capacityId, day, modelOffset), signal);
          if (signal.aborted) throw cancelled();
          cache.set(dayKey(day), parseTimepoints(table, modelOffset));
          done += 1;
          options.onProgress?.(done, total);
        } catch (error) {
          if (!failed) {
            failed = true;
            firstError = error;
          }
          // The others stop as well: one failed day makes the whole window unusable.
          controller.abort();
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(MAX_PARALLEL, missing.length) }, worker));
    if (failed) throw firstError;
  };

  const readIn = (window: ReadingWindow): Timepoint[] =>
    utcDaysOf(window).flatMap((day) => cache.get(dayKey(day)) ?? []);

  let newestMs: number | null = null;
  if (source === 'fuam') {
    newestMs = parseNewestTimepoint(await execute(newestTimepointQuery(options.capacityId), signal));
    if (newestMs === null) return explainNoData(source, days, now, execute, signal);
  }

  let window = windowAt(chooseAnchor(now.getTime(), newestMs), days, offset);
  await readDays(utcDaysOf(window));

  if (source === 'capacity-metrics') {
    // This model has no cheap way to ask for the newest timepoint, so it is found in what was read. Its
    // calendar runs days ahead of the data, and a timepoint that has not happened yet is not a reading.
    for (const points of cache.values()) {
      for (const point of points) {
        if (point.t <= now.getTime() && (newestMs === null || point.t > newestMs)) newestMs = point.t;
      }
    }
    if (newestMs === null) return explainNoData(source, days, now, execute, signal);
    const anchored = windowAt(chooseAnchor(now.getTime(), newestMs), days, offset);
    if (anchored.endMs !== window.endMs) {
      window = anchored;
      await readDays(utcDaysOf(window));
    }
  }

  const baseline = aggregateBaseline({
    timepoints: readIn(window),
    window,
    source,
    capacityId: options.capacityId,
    capacityName: options.capacityName ?? null,
    sku,
    now,
    newestMs,
  });
  if (baseline.quality.flags.includes('no-data')) return explainNoData(source, days, now, execute, signal);
  if (offsetAssumed) {
    return { ok: true, baseline: { ...baseline, quality: { ...baseline.quality, flags: [...baseline.quality.flags, 'offset-assumed'] } } };
  }
  return { ok: true, baseline };
}

/**
 * Reads the existing load of a capacity from FUAM or the Capacity Metrics model (not supported by Microsoft) and
 * turns it into hourly
 * utilization of `currentSku`. Never throws: every failure is returned with a plain message and, when there
 * is one, what to do about it. A cancelled read comes back as an 'error' that says so.
 *
 * When the newest reading is older than 48 hours the window ends there instead of now and the result says
 * `stale`, so history is not mistaken for the current load.
 */
export async function fetchCapacityBaseline(
  options: BaselineFetchOptions,
  execute?: DaxExecutor
): Promise<BaselineFetchResult> {
  const controller = new AbortController();
  const forward = () => controller.abort();
  if (options.signal?.aborted) controller.abort();
  else options.signal?.addEventListener('abort', forward, { once: true });

  try {
    if (controller.signal.aborted) throw cancelled();
    return await readBaseline(options, execute ?? connectorExecutor(options.source), controller);
  } catch (error) {
    if (isAbortError(error)) return failure('error', 'The read was cancelled.');
    return classifyError(error, options.source);
  } finally {
    controller.abort();
    options.signal?.removeEventListener('abort', forward);
  }
}
