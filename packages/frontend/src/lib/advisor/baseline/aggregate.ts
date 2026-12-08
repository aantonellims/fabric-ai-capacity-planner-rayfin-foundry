import type { CapacityBaseline } from '@/lib/advisor/contracts';
import { TIMEPOINT_SECONDS, TIMEPOINTS_PER_DAY, TIMEPOINTS_PER_HOUR, type Sku } from '@/lib/planner/constants';
import { quantileSorted } from '@/lib/planner/rng';

import { TIMEPOINT_MS } from './parse';
import { utcDayOf, type UtcDay } from './queries';
import type { BaselineSourceId, Timepoint } from './types';

/** A reading older than this is history, not the current load. */
export const STALE_AFTER_HOURS = 48;
/**
 * Timepoints above this utilization are the settlement of a pause: Microsoft bills the consumption a capacity still held
 * (its smoothed use and overages) when it is paused, and the Capacity Metrics app books it at one timepoint, which then
 * reads far above 100%. It is real consumption, used earlier. It is left out of the hourly figures, counted, and kept
 * apart per hour (`hourlyCells.spikes`) so that its share can be stated and a baseline can keep it.
 */
export const OUTLIER_PCT = 500;
/** Below this share of the window with readings, the curve is a guess. */
export const SPARSE_BELOW_PCT = 50;
/** An hour with readings for at least this share of its 120 timepoints is an hour the capacity was running: the others are paused hours, not load. */
export const SEEN_HOUR_COVERAGE = 0.5;
export const MIN_DAYS = 1;
export const MAX_DAYS = 28;

const HOUR_MS = 3_600_000;
const HOURS_PER_DAY = 24;
const THROTTLE_PCT = 100;

const round = (value: number, digits: number): number => {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
};

/** A local-hour aligned span of `days` x 24 hours. Every hour of the day appears exactly `days` times in it. */
export interface ReadingWindow {
  startMs: number;
  endMs: number;
  /** Local time = UTC + offset. */
  offsetMs: number;
  days: number;
}

/** Offsets are kept to whole minutes, inside what the contract allows. */
export function normalizeOffsetHours(hours: number): number {
  const finite = Number.isFinite(hours) ? hours : 0;
  return Math.round(Math.min(Math.max(finite, -12), 14) * 60) / 60;
}

export function normalizeDays(days: number): number {
  const finite = Number.isFinite(days) ? Math.round(days) : MAX_DAYS / 2;
  return Math.min(Math.max(finite, MIN_DAYS), MAX_DAYS);
}

/**
 * The `days` x 24 whole local hours before the anchor. The hour the anchor falls in is left out because
 * it is still filling, so a day is never half read.
 */
export function windowAt(anchorMs: number, days: number, utcOffsetHours: number): ReadingWindow {
  const offsetMs = Math.round(normalizeOffsetHours(utcOffsetHours) * 60) * 60_000;
  const wholeDays = normalizeDays(days);
  const endLocal = Math.floor((anchorMs + offsetMs) / HOUR_MS) * HOUR_MS;
  const startLocal = endLocal - wholeDays * HOURS_PER_DAY * HOUR_MS;
  return { startMs: startLocal - offsetMs, endMs: endLocal - offsetMs, offsetMs, days: wholeDays };
}

/** The UTC days a window touches, oldest first. Models are queried one UTC day at a time. */
export function utcDaysOf(window: ReadingWindow): UtcDay[] {
  const start = utcDayOf(window.startMs);
  const days: UtcDay[] = [];
  for (let ms = Date.UTC(start.year, start.month - 1, start.day); ms < window.endMs; ms += 24 * HOUR_MS) {
    days.push(utcDayOf(ms));
  }
  return days;
}

/**
 * Where to end the window: at the newest reading when it is older than 48 hours (the capacity has been
 * idle or the source stopped loading), otherwise now.
 */
export function chooseAnchor(nowMs: number, newestMs: number | null): number {
  if (newestMs !== null && (nowMs - newestMs) / HOUR_MS > STALE_AFTER_HOURS) return newestMs + TIMEPOINT_MS;
  return nowMs;
}

function mean(values: number[]): number {
  return values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length;
}

/** Median of the sampled SKU sizes, weighted by how many timepoints each covered. */
function medianSku(counts: Map<number, number>): number | null {
  const entries = [...counts.entries()].sort((a, b) => a[0] - b[0]);
  const total = entries.reduce((sum, [, count]) => sum + count, 0);
  if (total === 0) return null;
  let seen = 0;
  for (const [value, count] of entries) {
    seen += count;
    if (seen * 2 >= total) return value;
  }
  return entries[entries.length - 1][0];
}

export interface AggregateInput {
  timepoints: Timepoint[];
  window: ReadingWindow;
  source: BaselineSourceId;
  capacityId: string | null;
  capacityName: string | null;
  /** The size the percentages are converted to. */
  sku: Sku;
  now: Date;
  /** Newest reading the source holds for the capacity, as UTC milliseconds. */
  newestMs: number | null;
}

/**
 * Hourly utilization of the current SKU from 30-second readings.
 *
 * Each reading is a share of the SKU the capacity had when it was sampled, so it is first turned into
 * absolute CU seconds and then divided by what the current SKU holds in a timepoint. A paused capacity writes no
 * timepoints: an hour with readings for less than half of its timepoints is an hour it did not run, so it is left
 * out of the average and of the busy-day percentile (counting it as zero would make the load of the hours it did run
 * look lighter than it was). An hour it ran only in part is its mean over the readings it has. Readings above 500%
 * are settlements of a pause (see `OUTLIER_PCT`): they are left out of the hour and counted, and each hour records
 * what they would add to it.
 */
export function aggregateBaseline(input: AggregateInput): CapacityBaseline {
  const { timepoints, window, sku, now, newestMs } = input;
  const cells = window.days * HOURS_PER_DAY;
  const currentCuSeconds = sku.cus * TIMEPOINT_SECONDS;
  const startLocalHour = Math.floor((window.startMs + window.offsetMs) / HOUR_MS);

  const hourShareSums = new Float64Array(cells);
  const hourBackgroundSums = new Float64Array(cells);
  const hourReadings = new Float64Array(cells);
  const hourSpikeSums = new Float64Array(cells);
  const hourSpikeCounts = new Float64Array(cells);
  const seen = new Set<number>();
  const sampled = new Map<number, number>();
  let present = 0;
  let outliers = 0;
  let throttled = 0;
  let rejected = 0;

  for (const point of timepoints) {
    if (point.t < window.startMs || point.t >= window.endMs || seen.has(point.t)) continue;
    seen.add(point.t);
    present += 1;

    const utilization = point.backgroundPct + point.interactivePct;
    const toCurrent = (point.skuCuSeconds ?? currentCuSeconds) / currentCuSeconds;
    const cell = Math.floor((point.t - window.startMs) / HOUR_MS);
    if (utilization > OUTLIER_PCT) {
      outliers += 1;
      hourSpikeSums[cell] += utilization * toCurrent;
      hourSpikeCounts[cell] += 1;
      continue;
    }
    if (point.throttlePct >= THROTTLE_PCT) throttled += 1;
    if (point.rejectionPct >= THROTTLE_PCT) rejected += 1;

    if (point.skuCuSeconds !== null) {
      sampled.set(point.skuCuSeconds, (sampled.get(point.skuCuSeconds) ?? 0) + 1);
    }
    hourShareSums[cell] += (utilization / 100) * toCurrent * 100;
    hourBackgroundSums[cell] += (point.backgroundPct / 100) * toCurrent * 100;
    hourReadings[cell] += 1;
  }

  const samplesByHour: number[][] = Array.from({ length: HOURS_PER_DAY }, () => []);
  const hourlyValues: number[] = [];
  const backgroundValues: number[] = [];
  const coverageValues: number[] = [];
  const spikeValues: number[] = [];
  for (let cell = 0; cell < cells; cell += 1) {
    const hour = (((startLocalHour + cell) % HOURS_PER_DAY) + HOURS_PER_DAY) % HOURS_PER_DAY;
    const coverage = hourReadings[cell] / TIMEPOINTS_PER_HOUR;
    hourlyValues.push(round(hourShareSums[cell] / TIMEPOINTS_PER_HOUR, 3));
    backgroundValues.push(round(hourBackgroundSums[cell] / TIMEPOINTS_PER_HOUR, 3));
    coverageValues.push(round(coverage, 3));
    spikeValues.push(round(hourSpikeSums[cell] / TIMEPOINTS_PER_HOUR, 3));
    if (coverage >= SEEN_HOUR_COVERAGE) samplesByHour[hour].push(hourShareSums[cell] / hourReadings[cell]);
  }
  const avg = samplesByHour.map(mean);
  const p95 = samplesByHour.map((samples) => (samples.length === 0 ? 0 : quantileSorted([...samples].sort((a, b) => a - b), 0.95)));

  const ageHours = newestMs === null ? null : Math.max(0, (now.getTime() - newestMs) / HOUR_MS);
  const stale = ageHours !== null && ageHours > STALE_AFTER_HOURS;
  const coveragePct = Math.min(100, (present / (window.days * TIMEPOINTS_PER_DAY)) * 100);
  const sampledCu = medianSku(sampled);
  const flags = [
    stale ? 'stale' : null,
    present > 0 && coveragePct < SPARSE_BELOW_PCT ? 'sparse' : null,
    sampled.size > 1 ? 'sku-changed' : null,
    outliers > 0 ? 'outliers' : null,
    throttled > 0 ? 'throttled' : null,
    present === 0 ? 'no-data' : null,
  ].filter((flag): flag is string => flag !== null);

  return {
    version: 1,
    source: input.source,
    capacityId: input.capacityId,
    capacityName: input.capacityName,
    window: {
      from: new Date(window.startMs).toISOString(),
      to: new Date(window.endMs).toISOString(),
      days: window.days,
    },
    utcOffsetHours: window.offsetMs / 3_600_000,
    currentSku: sku.name,
    hourlyAvgPct: avg.map((value) => round(value, 2)),
    hourlyP95Pct: p95.map((value) => round(value, 2)),
    summary: { avgPct: round(mean(avg), 2), peakPct: round(Math.max(...p95), 2) },
    hourlyCells: {
      startMs: window.startMs,
      values: hourlyValues,
      background: backgroundValues,
      coverage: coverageValues,
      spikes: spikeValues,
      spikeCount: Array.from(hourSpikeCounts),
    },
    quality: {
      newestTimepoint: newestMs === null ? null : new Date(newestMs).toISOString(),
      ageHours: ageHours === null ? null : round(ageHours, 1),
      stale,
      coveragePct: round(coveragePct, 1),
      outliersExcluded: outliers,
      throttledMinutes: (throttled * TIMEPOINT_SECONDS) / 60,
      rejectedMinutes: (rejected * TIMEPOINT_SECONDS) / 60,
      samplingSkuCu: sampledCu === null ? null : sampledCu / TIMEPOINT_SECONDS,
      flags,
    },
  };
}
