import { describe, expect, it } from 'vitest';

import { CapacityBaselineSchema } from '@/lib/advisor/contracts';
import { getSku } from '@/lib/planner/constants';

import {
  aggregateBaseline,
  chooseAnchor,
  normalizeDays,
  normalizeOffsetHours,
  utcDaysOf,
  windowAt,
  type ReadingWindow,
} from './aggregate';
import { syntheticTimepoints } from './fixtures/synthetic';
import type { Timepoint } from './types';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const START = Date.UTC(2026, 0, 5, 0, 0, 0);
const F4_CU_SECONDS = 120;
const F8_CU_SECONDS = 240;

const ramp = Array.from({ length: 24 }, (_, hour) => 10 + hour);
const flat = (value: number) => Array<number>(24).fill(value);

interface Options {
  days?: number;
  offset?: number;
  sku?: string;
  now?: Date;
  newestMs?: number | null;
  window?: ReadingWindow;
}

function aggregate(timepoints: Timepoint[], options: Options = {}) {
  const days = options.days ?? 14;
  const offset = options.offset ?? 0;
  // 30 minutes into the next hour: the window is then exactly the days that were generated.
  const now = options.now ?? new Date(START + days * DAY + 30 * 60_000);
  return aggregateBaseline({
    timepoints,
    window: options.window ?? windowAt(now.getTime(), days, offset),
    source: 'fuam',
    capacityId: 'cap-1',
    capacityName: 'Capacity One',
    sku: getSku(options.sku ?? 'F4'),
    now,
    newestMs:
      options.newestMs !== undefined
        ? options.newestMs
        : timepoints.length > 0
          ? Math.max(...timepoints.map((p) => p.t))
          : null,
  });
}

describe('window', () => {
  it('spans whole local hours and leaves out the hour that is still filling', () => {
    const window = windowAt(Date.UTC(2026, 0, 19, 0, 30), 14, 0);
    expect(new Date(window.endMs).toISOString()).toBe('2026-01-19T00:00:00.000Z');
    expect(new Date(window.startMs).toISOString()).toBe('2026-01-05T00:00:00.000Z');
  });

  it('aligns to local hours, also for offsets that are not whole hours', () => {
    const plusTwo = windowAt(Date.UTC(2026, 0, 19, 5, 20), 7, 2);
    expect(new Date(plusTwo.endMs).toISOString()).toBe('2026-01-19T05:00:00.000Z');

    const india = windowAt(Date.UTC(2026, 0, 19, 5, 20), 7, 5.5);
    expect(new Date(india.endMs).toISOString()).toBe('2026-01-19T04:30:00.000Z');
    expect(india.endMs - india.startMs).toBe(7 * DAY);
  });

  it('lists the UTC days it touches, oldest first', () => {
    const days = utcDaysOf(windowAt(Date.UTC(2026, 0, 19, 5, 20), 7, 2));
    expect(days).toHaveLength(8);
    expect(days[0]).toEqual({ year: 2026, month: 1, day: 12 });
    expect(days[7]).toEqual({ year: 2026, month: 1, day: 19 });

    expect(utcDaysOf(windowAt(Date.UTC(2026, 0, 19, 0, 0), 7, 0))).toHaveLength(7);
  });

  it('crosses month and year ends', () => {
    const days = utcDaysOf(windowAt(Date.UTC(2026, 0, 2, 12, 0), 3, 0));
    expect(days.map((d) => `${d.year}-${d.month}-${d.day}`)).toEqual(['2025-12-30', '2025-12-31', '2026-1-1', '2026-1-2']);
  });

  it('keeps days and offsets inside what the contract allows', () => {
    expect(normalizeDays(0)).toBe(1);
    expect(normalizeDays(99)).toBe(28);
    expect(normalizeDays(Number.NaN)).toBe(14);
    expect(normalizeOffsetHours(20)).toBe(14);
    expect(normalizeOffsetHours(-30)).toBe(-12);
    expect(normalizeOffsetHours(5.7499)).toBeCloseTo(5.75, 6);
  });

  it('ends at the newest reading only when it is older than 48 hours', () => {
    const now = Date.UTC(2026, 0, 20, 12, 0);
    expect(chooseAnchor(now, now - 47 * HOUR)).toBe(now);
    expect(chooseAnchor(now, now - 49 * HOUR)).toBe(now - 49 * HOUR + 30_000);
    expect(chooseAnchor(now, null)).toBe(now);
    expect(chooseAnchor(now, now + HOUR)).toBe(now);
  });
});

describe('hourly utilization', () => {
  it('gives the known hourly mean of clean data', () => {
    const baseline = aggregate(
      syntheticTimepoints({ startMs: START, days: 14, utcOffsetHours: 0, hourlyPct: ramp, skuCuSeconds: F4_CU_SECONDS })
    );
    expect(baseline.hourlyAvgPct).toEqual(ramp);
    expect(baseline.hourlyP95Pct).toEqual(ramp);
    expect(baseline.summary.avgPct).toBe(21.5);
    expect(baseline.summary.peakPct).toBe(33);
    expect(baseline.quality.coveragePct).toBe(100);
    expect(baseline.quality.flags).toEqual([]);
    expect(baseline.window).toEqual({ from: '2026-01-05T00:00:00.000Z', to: '2026-01-19T00:00:00.000Z', days: 14 });
    expect(CapacityBaselineSchema.safeParse(baseline).success).toBe(true);
  });

  it('adds background and interactive utilization', () => {
    const baseline = aggregate(
      syntheticTimepoints({
        startMs: START,
        days: 7,
        utcOffsetHours: 0,
        hourlyPct: flat(30),
        skuCuSeconds: F4_CU_SECONDS,
        backgroundShare: 0.25,
      }),
      { days: 7 }
    );
    expect(baseline.hourlyAvgPct).toEqual(flat(30));
  });

  it('converts data sampled on an F4 to the share of an F8', () => {
    const points = syntheticTimepoints({
      startMs: START,
      days: 14,
      utcOffsetHours: 0,
      hourlyPct: ramp,
      skuCuSeconds: F4_CU_SECONDS,
    });
    const onF8 = aggregate(points, { sku: 'F8' });
    expect(onF8.currentSku).toBe('F8');
    expect(onF8.hourlyAvgPct).toEqual(ramp.map((value) => value / 2));
    expect(onF8.quality.samplingSkuCu).toBe(4);

    // Absolute CU seconds are unchanged: 50% of 8 CUs equals 100% of 4 CUs.
    const onF2 = aggregate(points, { sku: 'F2' });
    expect(onF2.hourlyAvgPct).toEqual(ramp.map((value) => value * 2));
  });

  it('converts each timepoint with the SKU it was sampled on', () => {
    const early = syntheticTimepoints({ startMs: START, days: 7, utcOffsetHours: 0, hourlyPct: flat(40), skuCuSeconds: F4_CU_SECONDS });
    const late = syntheticTimepoints({
      startMs: START + 7 * DAY,
      days: 7,
      utcOffsetHours: 0,
      hourlyPct: flat(20),
      skuCuSeconds: F8_CU_SECONDS,
    });
    const baseline = aggregate([...early, ...late], { sku: 'F8' });
    // 7 days at 40% of an F4 (20% of an F8) and 7 days at 20% of an F8.
    expect(baseline.hourlyAvgPct).toEqual(flat(20));
    expect(baseline.quality.flags).toContain('sku-changed');
  });

  it('assumes the current SKU when a reading does not say what it was sampled on', () => {
    const points = syntheticTimepoints({ startMs: START, days: 14, utcOffsetHours: 0, hourlyPct: flat(12), skuCuSeconds: F4_CU_SECONDS }).map(
      (point) => ({ ...point, skuCuSeconds: null })
    );
    const baseline = aggregate(points, { sku: 'F8' });
    expect(baseline.hourlyAvgPct).toEqual(flat(12));
    expect(baseline.quality.samplingSkuCu).toBeNull();
    expect(baseline.quality.flags).toEqual([]);
  });

  it('shifts hours by the UTC offset', () => {
    const points = syntheticTimepoints({ startMs: START, days: 14, utcOffsetHours: 2, hourlyPct: ramp, skuCuSeconds: F4_CU_SECONDS });
    const local = aggregate(points, { offset: 2 });
    expect(local.hourlyAvgPct).toEqual(ramp);
    expect(local.utcOffsetHours).toBe(2);

    // Read in UTC, local hour h is UTC hour h - 2: UTC 00:00 shows what the local clock calls 02:00.
    const utc = aggregate(points, { offset: 0 });
    expect(utc.hourlyAvgPct).toEqual(ramp.map((_, hour) => ramp[(hour + 2) % 24]));

    const west = aggregate(points, { offset: -5 });
    expect(west.hourlyAvgPct).toEqual(ramp.map((_, hour) => ramp[(hour + 7) % 24]));
  });

  it('leaves a paused hour out of the average, and takes an hour the capacity ran in part by the readings it has', () => {
    const points = syntheticTimepoints({ startMs: START, days: 14, utcOffsetHours: 0, hourlyPct: flat(20), skuCuSeconds: F4_CU_SECONDS });
    // The capacity was paused for all of 10:00 on day 3, and for the second half of 11:00 on day 4.
    const gap = START + 3 * DAY + 10 * HOUR;
    const half = START + 4 * DAY + 11 * HOUR + HOUR / 2;
    const kept = points.filter((point) => (point.t < gap || point.t >= gap + HOUR) && (point.t < half || point.t >= half + HOUR / 2));
    const baseline = aggregate(kept);
    // A paused hour is not an idle one: the other 13 days give the average, not 13 of 14 of it.
    expect(baseline.hourlyAvgPct[10]).toBe(20);
    expect(baseline.hourlyP95Pct[10]).toBe(20);
    // Half of an hour has readings: that is an hour it ran, and its load is what the readings say.
    expect(baseline.hourlyAvgPct[11]).toBe(20);
    expect(baseline.quality.coveragePct).toBe(Math.round((1 - 1.5 / (24 * 14)) * 1000) / 10);
    // The reading still holds the hours as they were, with how much of each has readings, so a day can be shown as it was.
    const cells = baseline.hourlyCells;
    expect(cells?.coverage?.[3 * 24 + 10]).toBe(0);
    expect(cells?.values[3 * 24 + 10]).toBe(0);
    expect(cells?.coverage?.[4 * 24 + 11]).toBe(0.5);
    expect(cells?.values[4 * 24 + 11]).toBe(10);
    expect(CapacityBaselineSchema.safeParse(baseline).success).toBe(true);
  });

  it('does not take an hour with readings for less than half of it as one the capacity ran', () => {
    const points = syntheticTimepoints({ startMs: START, days: 14, utcOffsetHours: 0, hourlyPct: flat(20), skuCuSeconds: F4_CU_SECONDS });
    // Day 2, 06:00: only the first 20 minutes have readings (40 of 120 timepoints).
    const from = START + 2 * DAY + 6 * HOUR + 20 * 60_000;
    const baseline = aggregate(points.filter((point) => point.t < from || point.t >= from + 40 * 60_000));
    expect(baseline.hourlyAvgPct[6]).toBe(20);
    expect(baseline.hourlyCells?.coverage?.[2 * 24 + 6]).toBeCloseTo(1 / 3, 3);
    // An hour of the day that no day ran has nothing to average: it is 0, not a guess.
    const none = points.filter((point) => new Date(point.t).getUTCHours() !== 4);
    expect(aggregate(none).hourlyAvgPct[4]).toBe(0);
    expect(aggregate(none).hourlyP95Pct[4]).toBe(0);
  });

  it('keeps the background part of each hour, and says how much of the period was rejecting interactive requests', () => {
    const points = syntheticTimepoints({ startMs: START, days: 14, utcOffsetHours: 0, hourlyPct: flat(40), skuCuSeconds: F4_CU_SECONDS, backgroundShare: 0.75 });
    const marked = points.map((point, index) => (index >= 100 && index < 110 ? { ...point, throttlePct: 150, rejectionPct: 100 } : index >= 110 && index < 120 ? { ...point, throttlePct: 120 } : point));
    const baseline = aggregate(marked);
    expect(baseline.hourlyCells?.background?.[0]).toBe(30);
    expect(baseline.hourlyCells?.values[0]).toBe(40);
    expect(baseline.quality.throttledMinutes).toBe(10);
    expect(baseline.quality.rejectedMinutes).toBe(5);
  });

  it('leaves out readings above 500% and counts them', () => {
    const points = syntheticTimepoints({ startMs: START, days: 14, utcOffsetHours: 0, hourlyPct: flat(15), skuCuSeconds: F4_CU_SECONDS });
    const spike = START + 2 * DAY + 5 * HOUR;
    const withSpike = points.map((point) => (point.t === spike ? { ...point, backgroundPct: 450, interactivePct: 60 } : point));
    const baseline = aggregate(withSpike);
    // 510% is excluded, so that timepoint adds nothing rather than 510, and the hour is the mean of its other 119.
    expect(baseline.hourlyAvgPct[5]).toBe(15);
    expect(baseline.quality.outliersExcluded).toBe(1);
    expect(baseline.quality.flags).toEqual(['outliers']);

    const atLimit = points.map((point) => (point.t === spike ? { ...point, backgroundPct: 400, interactivePct: 100 } : point));
    expect(aggregate(atLimit).quality.outliersExcluded).toBe(0);
  });

  it('takes the hourly 95th percentile across days', () => {
    const baseline = aggregate(
      syntheticTimepoints({
        startMs: START,
        days: 14,
        utcOffsetHours: 0,
        hourlyPct: flat(10),
        skuCuSeconds: F4_CU_SECONDS,
        dayFactor: (day) => 1 + day / 10,
      })
    );
    // Days run from 10% to 23%. The mean is 16.5; the 95th percentile sits 0.35 of the way from 22 to 23.
    expect(baseline.hourlyAvgPct).toEqual(flat(16.5));
    expect(baseline.hourlyP95Pct).toEqual(flat(22.35));
    expect(baseline.summary).toEqual({ avgPct: 16.5, peakPct: 22.35 });
  });

  it('has one day to take the percentile of when asked for one day', () => {
    const baseline = aggregate(
      syntheticTimepoints({ startMs: START, days: 1, utcOffsetHours: 0, hourlyPct: ramp, skuCuSeconds: F4_CU_SECONDS }),
      { days: 1 }
    );
    expect(baseline.hourlyP95Pct).toEqual(ramp);
  });

  it('counts a timepoint once however often it was read', () => {
    const points = syntheticTimepoints({ startMs: START, days: 7, utcOffsetHours: 0, hourlyPct: flat(20), skuCuSeconds: F4_CU_SECONDS });
    const baseline = aggregate([...points, ...points], { days: 7 });
    expect(baseline.hourlyAvgPct).toEqual(flat(20));
    expect(baseline.quality.coveragePct).toBe(100);
  });

  it('ignores readings outside the window', () => {
    const points = syntheticTimepoints({ startMs: START - 2 * DAY, days: 18, utcOffsetHours: 0, hourlyPct: flat(20), skuCuSeconds: F4_CU_SECONDS });
    const baseline = aggregate(
      points.map((point) => (point.t < START || point.t >= START + 14 * DAY ? { ...point, backgroundPct: 90, interactivePct: 0 } : point))
    );
    expect(baseline.hourlyAvgPct).toEqual(flat(20));
  });
});

describe('quality', () => {
  const clean = () =>
    syntheticTimepoints({ startMs: START, days: 14, utcOffsetHours: 0, hourlyPct: flat(20), skuCuSeconds: F4_CU_SECONDS });

  it('marks a reading older than 48 hours as stale and says how old it is', () => {
    const now = new Date(START + 14 * DAY + 60 * HOUR);
    const baseline = aggregate(clean(), { now, newestMs: START + 14 * DAY - 30_000, window: windowAt(START + 14 * DAY, 14, 0) });
    expect(baseline.quality.stale).toBe(true);
    expect(baseline.quality.ageHours).toBe(60);
    expect(baseline.quality.newestTimepoint).toBe('2026-01-18T23:59:30.000Z');
    expect(baseline.quality.flags).toEqual(['stale']);

    const fresh = aggregate(clean(), { now: new Date(START + 14 * DAY + 47 * HOUR), newestMs: START + 14 * DAY });
    expect(fresh.quality.stale).toBe(false);
  });

  it('flags a window that is mostly empty as sparse', () => {
    const fresh = START + 14 * DAY - 30_000;
    const points = clean().filter((point) => point.t < START + 6 * DAY);
    const baseline = aggregate(points, { newestMs: fresh });
    expect(baseline.quality.coveragePct).toBe(42.9);
    expect(baseline.quality.flags).toEqual(['sparse']);

    const half = clean().filter((point) => point.t < START + 7 * DAY);
    expect(aggregate(half, { newestMs: fresh }).quality.flags).toEqual([]);
  });

  it('flags a change of capacity size and reports the size most readings come from', () => {
    const points = clean().map((point) => (point.t < START + 4 * DAY ? { ...point, skuCuSeconds: F8_CU_SECONDS } : point));
    const baseline = aggregate(points);
    expect(baseline.quality.flags).toEqual(['sku-changed']);
    expect(baseline.quality.samplingSkuCu).toBe(4);
  });

  it('counts the minutes in which requests were delayed', () => {
    const points = clean().map((point, index) => (index >= 100 && index < 110 ? { ...point, throttlePct: 100 } : point));
    const baseline = aggregate(points);
    expect(baseline.quality.throttledMinutes).toBe(5);
    expect(baseline.quality.flags).toEqual(['throttled']);

    const below = clean().map((point, index) => (index < 10 ? { ...point, throttlePct: 99.9 } : point));
    expect(aggregate(below).quality.throttledMinutes).toBe(0);
  });

  it('does not count a throttled timepoint that is left out as an outlier', () => {
    const points = clean().map((point, index) =>
      index === 5 ? { ...point, backgroundPct: 900, interactivePct: 0, throttlePct: 800 } : point
    );
    const baseline = aggregate(points);
    expect(baseline.quality.outliersExcluded).toBe(1);
    expect(baseline.quality.throttledMinutes).toBe(0);
  });

  it('reports no data as such, with a flat zero curve', () => {
    const baseline = aggregate([], { now: new Date(START + 14 * DAY + 60 * HOUR) });
    expect(baseline.quality.flags).toEqual(['no-data']);
    expect(baseline.quality.coveragePct).toBe(0);
    expect(baseline.quality.newestTimepoint).toBeNull();
    expect(baseline.quality.ageHours).toBeNull();
    expect(baseline.hourlyAvgPct).toEqual(flat(0));
    expect(baseline.summary).toEqual({ avgPct: 0, peakPct: 0 });
    expect(CapacityBaselineSchema.safeParse(baseline).success).toBe(true);
  });
});
