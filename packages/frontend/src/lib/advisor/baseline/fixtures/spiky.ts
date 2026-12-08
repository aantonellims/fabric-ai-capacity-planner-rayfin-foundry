import type { CapacityBaseline } from '@/lib/advisor/contracts';
import { getSku } from '@/lib/planner/constants';

import { aggregateBaseline, windowAt } from '../aggregate';
import { syntheticTimepoints } from './synthetic';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** A Monday, 00:00 UTC: the first day of every reading made here. */
export const SPIKY_START = Date.UTC(2026, 0, 5);

/**
 * Two weeks of an F4, as the baseline module reads them: a flat `loadPct` every hour (60% of it background use) and, at
 * 23:30 on each day of `spikeDays`, one reading of `spikePct` of the capacity, what a capacity is billed when it is paused,
 * booked at one timepoint. With the defaults a day holds 27,638 CU-seconds in its own readings and 48,000 in its spike:
 * the spikes are 63.5% of the consumption, as on a capacity that is paused every night.
 */
export function spikyReading({
  loadPct = 8,
  spikePct = 40_000,
  spikeDays = Array.from({ length: 14 }, (_, day) => day),
}: { loadPct?: number; spikePct?: number; spikeDays?: number[] } = {}): CapacityBaseline {
  const spikeTimes = new Set(spikeDays.map((day) => SPIKY_START + day * DAY + 23 * HOUR + 30 * 60_000));
  const points = syntheticTimepoints({ startMs: SPIKY_START, days: 14, utcOffsetHours: 0, hourlyPct: Array<number>(24).fill(loadPct), skuCuSeconds: 120 }).map((point) =>
    spikeTimes.has(point.t) ? { ...point, backgroundPct: spikePct * 0.9, interactivePct: spikePct * 0.1 } : point
  );
  const now = new Date(SPIKY_START + 14 * DAY + 30 * 60_000);
  return aggregateBaseline({
    timepoints: points,
    window: windowAt(now.getTime(), 14, 0),
    source: 'fuam',
    capacityId: 'cap-1',
    capacityName: 'Capacity One',
    sku: getSku('F4'),
    now,
    newestMs: SPIKY_START + 14 * DAY - 30_000,
  });
}
