import { TIMEPOINT_MS } from '../parse';
import type { Timepoint } from '../types';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

export interface SyntheticOptions {
  /** First instant of the series, UTC milliseconds. */
  startMs: number;
  days: number;
  /** Decides which local hour a timepoint belongs to. */
  utcOffsetHours: number;
  /** Utilization by local hour of day, percent of the SKU that was sampled. Same every day. */
  hourlyPct: readonly number[];
  /** CU seconds per timepoint of the sampled SKU: CUs x 30. */
  skuCuSeconds: number;
  /** Scales one day (0 is the first). Used to make days differ so percentiles have something to show. */
  dayFactor?: (day: number) => number;
  /** Share of the utilization that is background; the rest is interactive. */
  backgroundShare?: number;
}

/**
 * Clean data with known hourly means: every 30-second timepoint of a local hour carries the same
 * utilization, so the expected hourly average, per-day values and percentiles can be computed by hand.
 */
export function syntheticTimepoints(options: SyntheticOptions): Timepoint[] {
  const offsetMs = options.utcOffsetHours * HOUR_MS;
  const backgroundShare = options.backgroundShare ?? 0.6;
  const points: Timepoint[] = [];
  const count = (options.days * DAY_MS) / TIMEPOINT_MS;
  for (let index = 0; index < count; index += 1) {
    const t = options.startMs + index * TIMEPOINT_MS;
    const hour = (((Math.floor((t + offsetMs) / HOUR_MS) % 24) + 24) % 24) as number;
    const day = Math.floor((t - options.startMs) / DAY_MS);
    const total = options.hourlyPct[hour] * (options.dayFactor?.(day) ?? 1);
    points.push({
      t,
      backgroundPct: total * backgroundShare,
      interactivePct: total * (1 - backgroundShare),
      skuCuSeconds: options.skuCuSeconds,
      throttlePct: 0,
      rejectionPct: 0,
    });
  }
  return points;
}
